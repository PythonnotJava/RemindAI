//! LLM 流式请求的中转。
//!
//! 为什么需要它：这台机器上 WebView2 拿不到任何外部网络（连 example.com 都
//! 报 Failed to fetch，关掉 CSP 也一样），而同一进程里 Rust 的 ureq 一切正常。
//! 于是所有对外 HTTP 都改由 Rust 发，前端只负责解析。
//!
//! 事件协议（统一走 `llm://stream`）：
//!   { id, line }      —— 一行 SSE 文本（已去掉行尾换行）
//!   { id, error }     —— 失败，含 HTTP 状态与响应片段
//!   { id, done: true} —— 正常结束
//!
//! 用「行」而不是「字节块」：SSE 是逐行语义，而 ureq 的 reader 已经是
//! 字节流。在这里切成完整的 UTF-8 行，前端就不用再处理半包多字节字符。

use std::collections::HashMap;
use std::io::{BufRead, BufReader};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

use tauri::Emitter;

use crate::{err, ok, ApiResult};

pub(crate) fn has_running() -> bool {
    streams().lock().map(|m| !m.is_empty()).unwrap_or(true)
}

/// 每条流一个取消标志
fn streams() -> &'static Mutex<HashMap<String, Arc<AtomicBool>>> {
    static S: OnceLock<Mutex<HashMap<String, Arc<AtomicBool>>>> = OnceLock::new();
    S.get_or_init(|| Mutex::new(HashMap::new()))
}

#[derive(Clone, serde::Serialize)]
struct StreamPayload {
    id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    line: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    done: Option<bool>,
}

fn emit(app: &tauri::AppHandle, p: StreamPayload) {
    let _ = app.emit("llm://stream", p);
}

/// 发起一次流式请求。立刻返回，内容通过事件推送。
#[tauri::command]
pub fn llm_stream(
    app: tauri::AppHandle,
    id: String,
    url: String,
    headers: serde_json::Value,
    body: String,
) -> ApiResult<bool> {
    if !url.starts_with("http://") && !url.starts_with("https://") {
        return err("只支持 http/https".to_string());
    }
    if id.trim().is_empty() {
        return err("缺少流 id".to_string());
    }

    let cancel = Arc::new(AtomicBool::new(false));
    if let Ok(mut m) = streams().lock() {
        // 同 id 再次发起视为替换
        m.insert(id.clone(), cancel.clone());
    }

    let hdrs: Vec<(String, String)> = match headers.as_object() {
        Some(o) => o
            .iter()
            .filter_map(|(k, v)| v.as_str().map(|s| (k.clone(), s.to_string())))
            .collect(),
        None => Vec::new(),
    };

    let app2 = app.clone();
    std::thread::spawn(move || {
        let mut req = crate::outbound::agent().post(&url)
            // ureq 2.x 只有一个 timeout，作用于每次读写。
            // 之前是 30s —— 模型思考时静默超过 30 秒就被判成断线，
            // 报 os error 10060。放宽到 5 分钟，真要中断靠 cancel 标志。
            .timeout(std::time::Duration::from_secs(300));

        for (k, v) in &hdrs {
            if crate::outbound::custom_header(k, v) {
                req = req.set(k, v);
            }
        }

        // 先只等到响应头，然后逐行读 body
        let resp = match req.send_string(&body) {
            Ok(r) => r,
            Err(ureq::Error::Status(code, r)) => {
                let text = r.into_string().unwrap_or_default();
                emit(
                    &app2,
                    StreamPayload {
                        id: id.clone(),
                        line: None,
                        error: Some(format!(
                            "HTTP {code}: {}",
                            text.chars().take(500).collect::<String>()
                        )),
                        done: None,
                    },
                );
                if let Ok(mut m) = streams().lock() {
                    m.remove(&id);
                }
                return;
            }
            Err(e) => {
                emit(
                    &app2,
                    StreamPayload {
                        id: id.clone(),
                        line: None,
                        error: Some(format!("请求失败：{e}")),
                        done: None,
                    },
                );
                if let Ok(mut m) = streams().lock() {
                    m.remove(&id);
                }
                return;
            }
        };

        let reader = BufReader::new(resp.into_reader());
        for line in reader.lines() {
            if cancel.load(Ordering::SeqCst) {
                break;
            }
            match line {
                Ok(l) => emit(
                    &app2,
                    StreamPayload {
                        id: id.clone(),
                        line: Some(l),
                        error: None,
                        done: None,
                    },
                ),
                Err(e) => {
                    let msg = e.to_string();
                    // 超时和真正断线要分开说 —— 前者通常重试就好
                    let friendly = if msg.contains("10060")
                        || msg.contains("timed out")
                        || msg.contains("timeout")
                    {
                        format!(
                            "连接超时（{msg}）。可能是网络不稳或上游响应太慢，重试通常能恢复。"
                        )
                    } else {
                        format!("读取响应失败：{msg}")
                    };
                    emit(
                        &app2,
                        StreamPayload {
                            id: id.clone(),
                            line: None,
                            error: Some(friendly),
                            done: None,
                        },
                    );
                    break;
                }
            }
        }

        emit(
            &app2,
            StreamPayload {
                id: id.clone(),
                line: None,
                error: None,
                done: Some(true),
            },
        );
        if let Ok(mut m) = streams().lock() {
            m.remove(&id);
        }
    });

    ok(true)
}

/// 取消一条流。返回是否找到。
#[tauri::command]
pub fn llm_stream_abort(id: String) -> ApiResult<bool> {
    let found = match streams().lock() {
        Ok(m) => m.get(&id).map(|f| {
            f.store(true, Ordering::SeqCst);
        }),
        Err(_) => None,
    };
    ok(found.is_some())
}
