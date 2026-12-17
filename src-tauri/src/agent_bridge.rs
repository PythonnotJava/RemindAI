//! API 服务的 Agent 桥。
//!
//! 背景：V2 的 API 服务最初是**纯转发代理** —— 收到请求就转给上游模型，
//! 所以记忆、搜索、技能、MCP 这些能力全都用不上，相关开关等于摆设。
//!
//! 这个模块让 API 服务也能跑**真正的 Agent**：
//!   HTTP 客户端 → Rust → Tauri 事件 → 前端 AgentLoop → 回推 → HTTP 响应
//!
//! 和「在线访问」是同一套思路，但刻意不复用它的结构：
//! 在线访问是长连接的流式推送，API 服务是一次请求一次完整响应，
//! 两者的生命周期与错误处理不一样，硬合并反而更复杂。

use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::sync::Mutex;
use std::time::Duration;
use tauri::{AppHandle, Emitter};

/// 单次请求的上限。API 客户端通常有自己的超时，这里给足时间但不无限等。
pub const BRIDGE_TIMEOUT: Duration = Duration::from_secs(15 * 60);

#[derive(Serialize, Clone, Debug)]
pub struct AgentRequest {
    pub request_id: String,
    /// 客户端发来的完整消息列表（已统一成 OpenAI 形状）
    pub messages: serde_json::Value,
    /// 这套请求要带上哪些能力
    pub options: AgentOptions,
}

#[derive(Serialize, Clone, Debug, Default)]
pub struct AgentOptions {
    /// none | isolated | shared
    pub memory_mode: String,
    pub enable_search: bool,
    pub skill_names: Vec<String>,
    pub mcp_server_ids: Vec<String>,
}

/// 前端回推的事件
#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum AgentPush {
    Token {
        text: String,
    },
    Done {
        text: String,
        #[serde(default)]
        finish_reason: String,
    },
    Error {
        message: String,
    },
}

pub struct AgentBridge {
    app: Mutex<Option<AppHandle>>,
    channels: Mutex<HashMap<String, Sender<AgentPush>>>,
}

impl Default for AgentBridge {
    fn default() -> Self {
        Self::new()
    }
}

impl AgentBridge {
    pub fn new() -> Self {
        Self {
            app: Mutex::new(None),
            channels: Mutex::new(HashMap::new()),
        }
    }

    pub fn attach(&self, app: AppHandle) {
        *self.app.lock().unwrap() = Some(app);
    }

    pub fn detach(&self) {
        *self.app.lock().unwrap() = None;
        // 还挂着的请求一律断开，让等待方立刻返回错误而不是干等到超时
        self.channels.lock().unwrap().clear();
    }

    /// 前端回推；找不到对应请求返回 false（可能客户端已断开）
    pub fn push(&self, request_id: &str, event: AgentPush) -> bool {
        let ch = self.channels.lock().unwrap();
        match ch.get(request_id) {
            Some(tx) => tx.send(event).is_ok(),
            None => false,
        }
    }

    /// 发起一次 Agent 请求并等结果。
    /// 返回 (最终文本, finish_reason)
    pub fn run(&self, req: AgentRequest) -> Result<(String, String), String> {
        self.run_stream(req, |_| {})
    }

    /// 同上，但每收到一个 token 就回调一次。
    ///
    /// API 服务的流式响应靠它：HTTP 那头要边生成边往外发，
    /// 不能等整轮跑完再一次性返回。
    pub fn run_stream<F: FnMut(&str)>(
        &self,
        req: AgentRequest,
        mut on_token: F,
    ) -> Result<(String, String), String> {
        let (tx, rx): (Sender<AgentPush>, Receiver<AgentPush>) = mpsc::channel();
        self.channels
            .lock()
            .unwrap()
            .insert(req.request_id.clone(), tx);

        let emitted = {
            let guard = self.app.lock().unwrap();
            match guard.as_ref() {
                Some(app) => app.emit("api://chat", req.clone()).is_ok(),
                None => false,
            }
        };

        if !emitted {
            self.channels.lock().unwrap().remove(&req.request_id);
            return Err("桌面端不在运行，无法执行 Agent 请求".into());
        }

        let mut text = String::new();
        let result = loop {
            match rx.recv_timeout(BRIDGE_TIMEOUT) {
                Ok(AgentPush::Token { text: t }) => {
                    on_token(&t);
                    text.push_str(&t);
                }
                Ok(AgentPush::Done {
                    text: final_text,
                    finish_reason,
                }) => {
                    let out = if final_text.is_empty() { text } else { final_text };
                    break Ok((out, finish_reason));
                }
                Ok(AgentPush::Error { message }) => break Err(message),
                Err(RecvTimeoutError::Timeout) => break Err("Agent 请求超时".into()),
                Err(RecvTimeoutError::Disconnected) => {
                    break Err("Agent 通道已断开".into())
                }
            }
        };

        self.channels.lock().unwrap().remove(&req.request_id);
        result
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn push_without_channel_is_false() {
        let b = AgentBridge::new();
        assert!(!b.push("nope", AgentPush::Done { text: "x".into(), finish_reason: "stop".into() }));
    }

    #[test]
    fn run_without_app_errors_out() {
        let b = AgentBridge::new();
        let err = b
            .run(AgentRequest {
                request_id: "r1".into(),
                messages: serde_json::json!([]),
                options: AgentOptions::default(),
            })
            .unwrap_err();
        assert!(err.contains("桌面端"), "unexpected: {err}");
    }

    #[test]
    fn push_routes_to_channel() {
        let b = AgentBridge::new();
        let (tx, rx) = mpsc::channel();
        b.channels.lock().unwrap().insert("r1".into(), tx);
        assert!(b.push("r1", AgentPush::Token { text: "hi".into() }));
        match rx.recv_timeout(Duration::from_secs(1)) {
            Ok(AgentPush::Token { text }) => assert_eq!(text, "hi"),
            _ => panic!("expected token"),
        }
    }

    #[test]
    fn agent_push_shape_matches_frontend() {
        let p: AgentPush =
            serde_json::from_str(r#"{"kind":"done","text":"ok","finish_reason":"stop"}"#).unwrap();
        match p {
            AgentPush::Done { text, finish_reason } => {
                assert_eq!(text, "ok");
                assert_eq!(finish_reason, "stop");
            }
            _ => panic!("wrong variant"),
        }
    }

    #[test]
    fn done_finish_reason_is_optional() {
        let p: AgentPush = serde_json::from_str(r#"{"kind":"done","text":"ok"}"#).unwrap();
        match p {
            AgentPush::Done { finish_reason, .. } => assert!(finish_reason.is_empty()),
            _ => panic!("wrong variant"),
        }
    }

    #[test]
    fn detach_clears_channels() {
        let b = AgentBridge::new();
        let (tx, _rx) = mpsc::channel();
        b.channels.lock().unwrap().insert("r1".into(), tx);
        b.detach();
        assert!(b.channels.lock().unwrap().is_empty());
    }
}
