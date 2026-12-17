//! 网关协议转换：OpenAI ⇄ Anthropic。
//!
//! 只支持两种标准协议，不做「兼容各家方言」—— 两家之外的东西一律按标准拒掉，
//! 这样行为可预测，出问题也容易定位是哪一层的形状不对。
//!
//! 两个方向 × 两种响应形态，四个组合都要能跑：
//!
//! | 客户端 | 上游 | 请求 | 响应 |
//! |---|---|---|---|
//! | OpenAI | OpenAI | 原样 | 原样透传 / 转 SSE |
//! | OpenAI | Anthropic | OpenAI → Anthropic | Anthropic → OpenAI 事件 |
//! | Anthropic | Anthropic | 原样 | 原样 |
//! | Anthropic | OpenAI | Anthropic → OpenAI | OpenAI → Anthropic 事件 |
//!
//! 设计要点：内部用**一个归一化事件流**（文本增量 + 结束），
//! 上游解码成它、下游再编码成客户端协议。这样 4 个组合只需要
//! 2 个解码器 + 2 个编码器，而不是 4 条各写一遍的转换链。

use serde_json::{json, Value};
use std::io::{BufRead, Read};
use std::sync::mpsc::{self, Receiver};

/// 支持的两种协议
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Proto {
    OpenAi,
    Anthropic,
}

impl Proto {
    pub fn parse(s: &str) -> Proto {
        match s.trim().to_ascii_lowercase().as_str() {
            "anthropic" | "claude" => Proto::Anthropic,
            _ => Proto::OpenAi,
        }
    }
}

/// 归一化事件。
///
/// 工具调用也要归一化 —— 否则「流式 + 工具」这条最常见的组合没法和上游对上：
/// OpenAI 用 `tool_calls[].function.arguments` 分片累加，
/// Anthropic 用 `tool_use` 块 + `input_json_delta` 分片累加，
/// 形状差得很远，只有拆成 start/args/stop 三步才能互相翻译。
#[derive(Debug, PartialEq)]
pub enum Delta {
    Text(String),
    /// 开始一个工具调用：上游的下标、调用 id、函数名
    ToolStart {
        index: usize,
        id: String,
        name: String,
    },
    /// 工具参数的分片（JSON 片段，要按顺序拼起来才是完整 JSON）
    ToolArgs { index: usize, partial: String },
    /// 工具参数结束
    ToolStop { index: usize },
    Done { finish: String },
}

/// 非流式响应里的一条工具调用
#[derive(Debug, Clone, PartialEq)]
pub struct ToolCall {
    pub id: String,
    pub name: String,
    /// 完整参数字符串（JSON）
    pub arguments: String,
}

/// 非流式响应的归一化形状
#[derive(Debug, Clone, PartialEq, Default)]
pub struct NormResponse {
    pub text: String,
    pub tool_calls: Vec<ToolCall>,
    /// 上游协议的结束原因（调用方再用 map_finish 转）
    pub finish: String,
}

// ───────────────────────── 请求：客户端形状 → 上游形状 ─────────────────────────

/// 上游需要的认证头
pub struct Auth {
    pub header: &'static str,
    pub value: String,
}

/// 把客户端请求体整成「发送给上游的载荷」
///
/// 注意 max_tokens：Anthropic 必填，缺了会被拒；OpenAI 的 max_tokens 是可选，
/// 所以两个方向都要给一个默认值，而不是照搬。
pub fn build_upstream_payload(
    client: Proto,
    body: &Value,
    up_model: &str,
    stream: bool,
) -> Value {
    let max_tokens = body
        .get("max_tokens")
        .and_then(|v| v.as_u64())
        .or_else(|| body.get("max_completion_tokens").and_then(|v| v.as_u64()))
        .unwrap_or(4096);

    match client {
        // 客户端就是 OpenAI 形状：清洗掉只属于我们这一层的字段
        Proto::OpenAi => {
            let mut p = body.clone();
            if let Some(obj) = p.as_object_mut() {
                obj.insert("model".into(), json!(up_model));
                obj.insert("max_tokens".into(), json!(max_tokens));
                if stream {
                    obj.insert("stream".into(), json!(true));
                } else {
                    obj.remove("stream");
                }
                // RemindAI 自己的扩展字段不能透给上游
                obj.remove("remindai_memory_mode");
                obj.remove("remindai_skills");
                obj.remove("remindai_mcp");
            }
            p
        }
        // 客户端是 Anthropic 形状，要改写成 OpenAI 形状
        Proto::Anthropic => {
            let mut msgs: Vec<Value> = Vec::new();

            // Anthropic 的 system 是顶层字段，OpenAI 里必须变成一条 system 消息
            if let Some(sys) = body.get("system") {
                let text = flatten_blocks(sys);
                if !text.trim().is_empty() {
                    msgs.push(json!({"role": "system", "content": text}));
                }
            }

            if let Some(arr) = body.get("messages").and_then(|m| m.as_array()) {
                for m in arr {
                    let role = m.get("role").and_then(|r| r.as_str()).unwrap_or("user");
                    msgs.push(json!({
                        "role": role,
                        // Anthropic 的 content 可能是块数组，拍平成文本
                        "content": flatten_blocks(m.get("content").unwrap_or(&Value::Null)),
                    }));
                }
            }

            let mut p = json!({
                "model": up_model,
                "messages": msgs,
                "max_tokens": max_tokens,
            });
            if let Some(t) = body.get("temperature") {
                p["temperature"] = t.clone();
            }
            if let Some(t) = body.get("top_p") {
                p["top_p"] = t.clone();
            }
            if let Some(s) = body.get("stop_sequences") {
                p["stop"] = s.clone();
            }
            if let Some(tools) = body.get("tools") {
                p["tools"] = anthropic_tools_to_openai(tools);
            }
            if stream {
                p["stream"] = json!(true);
            }
            p
        }
    }
}

/// Anthropic 的 tool 形状 → OpenAI 的 tool 形状
pub fn anthropic_tools_to_openai(tools: &Value) -> Value {
    let arr = match tools.as_array() {
        Some(a) => a,
        None => return Value::Array(vec![]),
    };
    Value::Array(
        arr.iter()
            .map(|t| {
                json!({
                    "type": "function",
                    "function": {
                        "name": t.get("name").cloned().unwrap_or(json!("tool")),
                        "description": t.get("description").cloned().unwrap_or(json!("")),
                        "parameters": t
                            .get("input_schema")
                            .cloned()
                            .unwrap_or(json!({"type": "object", "properties": {}})),
                    }
                })
            })
            .collect(),
    )
}

/// 把 content 拍平成纯文本。
///
/// Anthropic 允许 `content: "hi"` 也允许 `[{type:"text",text:"hi"}]`；
/// OpenAI 现在也有 array 形状。统一成字符串，两种上游都能吃。
pub fn flatten_blocks(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Array(items) => items
            .iter()
            .map(|b| match b {
                Value::String(s) => s.clone(),
                _ => b
                    .get("text")
                    .and_then(|t| t.as_str())
                    .unwrap_or("")
                    .to_string(),
            })
            .filter(|s| !s.is_empty())
            .collect::<Vec<_>>()
            .join("\n"),
        Value::Null => String::new(),
        other => other.to_string(),
    }
}

// ───────────────────────── 响应：非流式 ─────────────────────────

/// 从上游的非流式响应里取出文本
pub fn extract_text(upstream: Proto, json: &Value) -> String {
    match upstream {
        Proto::Anthropic => json
            .get("content")
            .and_then(|c| c.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|b| b.get("text").and_then(|t| t.as_str()))
                    .collect::<Vec<_>>()
                    .join("")
            })
            .unwrap_or_default(),
        Proto::OpenAi => json
            .get("choices")
            .and_then(|c| c.as_array())
            .and_then(|a| a.first())
            .map(|c| {
                let msg = c.get("message");
                msg.and_then(|m| m.get("content"))
                    .map(flatten_blocks)
                    .unwrap_or_default()
            })
            .unwrap_or_default(),
    }
}

/// 解析上游的非流式响应（文本 + 工具调用 + 结束原因）
pub fn parse_response(upstream: Proto, json: &Value) -> NormResponse {
    match upstream {
        Proto::Anthropic => {
            let mut text = String::new();
            let mut calls: Vec<ToolCall> = Vec::new();

            if let Some(arr) = json.get("content").and_then(|c| c.as_array()) {
                for block in arr {
                    match block.get("type").and_then(|t| t.as_str()) {
                        Some("text") => {
                            if let Some(t) = block.get("text").and_then(|t| t.as_str()) {
                                text.push_str(t);
                            }
                        }
                        Some("tool_use") => calls.push(ToolCall {
                            id: block
                                .get("id")
                                .and_then(|v| v.as_str())
                                .unwrap_or("toolu_0")
                                .to_string(),
                            name: block
                                .get("name")
                                .and_then(|v| v.as_str())
                                .unwrap_or("tool")
                                .to_string(),
                            // Anthropic 给的是对象，客户端要的是 JSON 字符串
                            arguments: block
                                .get("input")
                                .map(|i| i.to_string())
                                .unwrap_or_else(|| "{}".into()),
                        }),
                        _ => {}
                    }
                }
            }

            NormResponse {
                text,
                tool_calls: calls,
                finish: canonical_finish(
                    json.get("stop_reason")
                        .and_then(|s| s.as_str())
                        .unwrap_or("end_turn"),
                )
                .to_string(),
            }
        }
        Proto::OpenAi => {
            let choice = json
                .get("choices")
                .and_then(|c| c.as_array())
                .and_then(|a| a.first());

            let text = choice
                .and_then(|c| c.get("message"))
                .and_then(|m| m.get("content"))
                .map(flatten_blocks)
                .unwrap_or_default();

            let mut calls: Vec<ToolCall> = Vec::new();
            if let Some(arr) = choice
                .and_then(|c| c.get("message"))
                .and_then(|m| m.get("tool_calls"))
                .and_then(|t| t.as_array())
            {
                for c in arr {
                    let f = c.get("function");
                    calls.push(ToolCall {
                        id: c
                            .get("id")
                            .and_then(|v| v.as_str())
                            .unwrap_or("call_0")
                            .to_string(),
                        name: f
                            .and_then(|f| f.get("name"))
                            .and_then(|v| v.as_str())
                            .unwrap_or("tool")
                            .to_string(),
                        arguments: f
                            .and_then(|f| f.get("arguments"))
                            .map(|a| match a {
                                Value::String(s) => s.clone(),
                                other => other.to_string(),
                            })
                            .unwrap_or_else(|| "{}".into()),
                    });
                }
            }

            NormResponse {
                text,
                tool_calls: calls,
                finish: canonical_finish(
                    choice
                        .and_then(|c| c.get("finish_reason"))
                        .and_then(|f| f.as_str())
                        .unwrap_or("stop"),
                )
                .to_string(),
            }
        }
    }
}

/// 归一化结果 → OpenAI 非流式 message
pub fn to_openai_message(norm: &NormResponse, finish: &str) -> Value {
    let mut msg = json!({
        "role": "assistant",
        "content": if norm.text.is_empty() { Value::Null } else { json!(norm.text) },
    });
    if !norm.tool_calls.is_empty() {
        msg["tool_calls"] = Value::Array(
            norm.tool_calls
                .iter()
                .map(|c| {
                    json!({
                        "id": c.id,
                        "type": "function",
                        "function": { "name": c.name, "arguments": c.arguments }
                    })
                })
                .collect(),
        );
    }
    json!({ "message": msg, "finish_reason": finish })
}

/// 归一化结果 → Anthropic 非流式 content 数组
pub fn to_anthropic_content(norm: &NormResponse) -> Value {
    let mut blocks: Vec<Value> = Vec::new();
    if !norm.text.is_empty() {
        blocks.push(json!({"type": "text", "text": norm.text}));
    }
    for c in &norm.tool_calls {
        // Anthropic 的 input 是对象；上游给的是字符串，能解析就解析
        let input: Value = serde_json::from_str(&c.arguments).unwrap_or_else(|_| json!({}));
        blocks.push(json!({
            "type": "tool_use",
            "id": c.id,
            "name": c.name,
            "input": input
        }));
    }
    Value::Array(blocks)
}

/// 把两家的结束原因收敛成一套规范值：stop / length / tool_use。
///
/// 不这么做的话，「OpenAI 的 stop 经一次 map 变成 end_turn」这种二次映射
/// 会把同样的值翻译两遍，客户端就拿到不属于自己协议的词。
pub fn canonical_finish(raw: &str) -> &'static str {
    match raw.to_ascii_lowercase().as_str() {
        "length" | "max_tokens" => "length",
        "tool_calls" | "tool_use" | "function_call" => "tool_use",
        _ => "stop",
    }
}

/// 规范值 → 客户端协议用词
pub fn finish_for(client: Proto, canon: &str) -> &'static str {
    match client {
        Proto::OpenAi => match canon {
            "length" => "length",
            "tool_use" => "tool_calls",
            _ => "stop",
        },
        Proto::Anthropic => match canon {
            "length" => "max_tokens",
            "tool_use" => "tool_use",
            _ => "end_turn",
        },
    }
}

/// 上游的结束原因 → 客户端协议的结束原因
pub fn map_finish(upstream: Proto, finish: &str) -> &'static str {
    let f = finish.to_ascii_lowercase();
    match upstream {
        Proto::OpenAi => match f.as_str() {
            "length" => "max_tokens",
            "tool_calls" | "function_call" => "tool_use",
            _ => "end_turn",
        },
        Proto::Anthropic => match f.as_str() {
            "max_tokens" => "length",
            "tool_use" => "tool_calls",
            _ => "stop",
        },
    }
}

// ───────────────────────── SSE：上游 → Delta ─────────────────────────

/// 从一行 SSE `data:` 里解出增量。
///
/// 只处理文本增量：工具调用在流式里形状差异很大，硬转容易出错，
/// 这里明确不支持（客户端拿到的文本是完整的，工具调用走非流式）。
pub fn decode_line(upstream: Proto, data: &str) -> Option<Delta> {
    // 终止标记本身不带结束原因：这里必须给空串。
    // 之前给了 "stop"，结果会把前面帧里的 "tool_calls" 覆盖掉 ——
    // 客户端看到 finish_reason=stop，就不会去执行工具。
    if data.trim() == "[DONE]" {
        return Some(Delta::Done {
            finish: String::new(),
        });
    }
    let v: Value = serde_json::from_str(data).ok()?;

    match upstream {
        Proto::OpenAi => {
            let choice = v.get("choices")?.as_array()?.first()?;

            // 先看结束原因：带了非空 finish_reason 就是这一轮的收尾帧
            if let Some(fr) = choice.get("finish_reason").and_then(|f| f.as_str()) {
                if !fr.is_empty() {
                    return Some(Delta::Done {
                        finish: fr.to_string(),
                    });
                }
            }

            let delta = choice.get("delta");

            // 工具调用：首帧带 id/name，之后只带 arguments 分片
            if let Some(tcs) = delta
                .and_then(|d| d.get("tool_calls"))
                .and_then(|t| t.as_array())
            {
                if let Some(tc) = tcs.first() {
                    let index = tc.get("index").and_then(|i| i.as_u64()).unwrap_or(0) as usize;
                    let id = tc.get("id").and_then(|i| i.as_str());
                    let name = tc
                        .get("function")
                        .and_then(|f| f.get("name"))
                        .and_then(|n| n.as_str());

                    if id.is_some() || name.is_some() {
                        return Some(Delta::ToolStart {
                            index,
                            id: id.unwrap_or("").to_string(),
                            name: name.unwrap_or("").to_string(),
                        });
                    }

                    if let Some(args) = tc
                        .get("function")
                        .and_then(|f| f.get("arguments"))
                        .and_then(|a| a.as_str())
                    {
                        if !args.is_empty() {
                            return Some(Delta::ToolArgs {
                                index,
                                partial: args.to_string(),
                            });
                        }
                    }
                }
            }

            let text = delta
                .and_then(|d| d.get("content"))
                .map(flatten_blocks)?;
            if text.is_empty() {
                None
            } else {
                Some(Delta::Text(text))
            }
        }
        Proto::Anthropic => {
            let kind = v.get("type").and_then(|t| t.as_str())?;
            let index = v.get("index").and_then(|i| i.as_u64()).unwrap_or(0) as usize;

            match kind {
                "content_block_start" => {
                    let block = v.get("content_block")?;
                    if block.get("type").and_then(|t| t.as_str()) == Some("tool_use") {
                        return Some(Delta::ToolStart {
                            index,
                            id: block
                                .get("id")
                                .and_then(|i| i.as_str())
                                .unwrap_or("")
                                .to_string(),
                            name: block
                                .get("name")
                                .and_then(|n| n.as_str())
                                .unwrap_or("")
                                .to_string(),
                        });
                    }
                    None
                }
                "content_block_delta" => {
                    let delta = v.get("delta")?;
                    match delta.get("type").and_then(|t| t.as_str()) {
                        Some("input_json_delta") => {
                            let partial = delta
                                .get("partial_json")
                                .and_then(|p| p.as_str())
                                .unwrap_or("");
                            if partial.is_empty() {
                                None
                            } else {
                                Some(Delta::ToolArgs {
                                    index,
                                    partial: partial.to_string(),
                                })
                            }
                        }
                        _ => {
                            let text = delta.get("text").and_then(|t| t.as_str()).unwrap_or("");
                            if text.is_empty() {
                                None
                            } else {
                                Some(Delta::Text(text.to_string()))
                            }
                        }
                    }
                }
                "content_block_stop" => Some(Delta::ToolStop { index }),
                "message_delta" => {
                    let stop = v
                        .get("delta")
                        .and_then(|d| d.get("stop_reason"))
                        .and_then(|s| s.as_str())
                        .unwrap_or("end_turn");
                    Some(Delta::Done {
                        finish: stop.to_string(),
                    })
                }
                // 同理：message_stop 只是终止标记，真正的 stop_reason
                // 在 message_delta 里已经给过了
                "message_stop" => Some(Delta::Done {
                    finish: String::new(),
                }),
                _ => None,
            }
        }
    }
}

// ───────────────────────── SSE：Delta → 客户端帧 ─────────────────────────

/// 把归一化事件编码成客户端的 SSE 帧（每帧以 `\n\n` 结尾，可直接写进响应体）
pub struct Encoder {
    pub client: Proto,
    model: String,
    id: String,
    created: u64,
    started: bool,
    /// 当前开着的文本块（Anthropic 需要显式 start/stop 成对出现）
    text_block: Option<usize>,
    /// 上游的 tool index → 客户端侧的工具序号
    tool_blocks: std::collections::HashMap<usize, usize>,
    /// 还没关闭的 Anthropic 块下标
    open: Vec<usize>,
    next_block: usize,
    /// 给 OpenAI 客户端用的 tool_calls 序号（从 0 递增）
    next_tool: usize,
}

impl Encoder {
    pub fn new(client: Proto, model: &str) -> Self {
        Self {
            client,
            model: model.to_string(),
            id: match client {
                Proto::OpenAi => format!("chatcmpl-{}", short_id()),
                Proto::Anthropic => format!("msg_{}", short_id()),
            },
            created: now_secs(),
            started: false,
            text_block: None,
            tool_blocks: std::collections::HashMap::new(),
            open: Vec::new(),
            next_block: 0,
            next_tool: 0,
        }
    }

    pub fn start(&mut self) -> String {
        self.started = true;
        match self.client {
            Proto::OpenAi => String::new(),
            Proto::Anthropic => sse(
                Some("message_start"),
                &json!({
                    "type": "message_start",
                    "message": {
                        "id": self.id,
                        "type": "message",
                        "role": "assistant",
                        "model": self.model,
                        "content": [],
                        "stop_reason": Value::Null,
                        "stop_sequence": Value::Null,
                        "usage": {"input_tokens": 0, "output_tokens": 0}
                    }
                }),
            ),
        }
    }

    pub fn text(&mut self, text: &str) -> String {
        match self.client {
            Proto::OpenAi => self.openai_chunk(json!({ "content": text })),
            Proto::Anthropic => {
                let mut out = String::new();
                // 文本块第一次出现时要显式开块，否则客户端拿不到 index=0
                if self.text_block.is_none() {
                    let idx = self.next_block;
                    self.next_block += 1;
                    self.text_block = Some(idx);
                    self.open.push(idx);
                    out.push_str(&sse(
                        Some("content_block_start"),
                        &json!({
                            "type": "content_block_start",
                            "index": idx,
                            "content_block": {"type": "text", "text": ""}
                        }),
                    ));
                }
                let idx = self.text_block.unwrap();
                out.push_str(&sse(
                    Some("content_block_delta"),
                    &json!({
                        "type": "content_block_delta",
                        "index": idx,
                        "delta": { "type": "text_delta", "text": text }
                    }),
                ));
                out
            }
        }
    }

    /// 工具调用开始
    pub fn tool_start(&mut self, up_index: usize, id: &str, name: &str) -> String {
        match self.client {
            Proto::OpenAi => {
                let n = self.next_tool;
                self.next_tool += 1;
                self.tool_blocks.insert(up_index, n);
                self.openai_chunk(json!({
                    "tool_calls": [{
                        "index": n,
                        "id": if id.is_empty() { format!("call_{n}") } else { id.to_string() },
                        "type": "function",
                        "function": { "name": name, "arguments": "" }
                    }]
                }))
            }
            Proto::Anthropic => {
                let mut out = String::new();
                // 工具块前必须先关掉文本块，块的顺序不能交错
                out.push_str(&self.close_text_block());
                let idx = self.next_block;
                self.next_block += 1;
                self.open.push(idx);
                self.tool_blocks.insert(up_index, idx);
                out.push_str(&sse(
                    Some("content_block_start"),
                    &json!({
                        "type": "content_block_start",
                        "index": idx,
                        "content_block": {
                            "type": "tool_use",
                            "id": if id.is_empty() { format!("toolu_{idx}") } else { id.to_string() },
                            "name": name,
                            "input": {}
                        }
                    }),
                ));
                out
            }
        }
    }

    /// 工具参数分片
    pub fn tool_args(&mut self, up_index: usize, partial: &str) -> String {
        match self.client {
            Proto::OpenAi => {
                let n = *self.tool_blocks.get(&up_index).unwrap_or(&0);
                self.openai_chunk(json!({
                    "tool_calls": [{ "index": n, "function": { "arguments": partial } }]
                }))
            }
            Proto::Anthropic => {
                let idx = *self.tool_blocks.get(&up_index).unwrap_or(&0);
                sse(
                    Some("content_block_delta"),
                    &json!({
                        "type": "content_block_delta",
                        "index": idx,
                        "delta": { "type": "input_json_delta", "partial_json": partial }
                    }),
                )
            }
        }
    }

    /// 单个工具结束
    pub fn tool_stop(&mut self, up_index: usize) -> String {
        match self.client {
            Proto::OpenAi => String::new(), // OpenAI 没有逐工具的收尾帧
            Proto::Anthropic => {
                if let Some(idx) = self.tool_blocks.get(&up_index).copied() {
                    self.open.retain(|b| *b != idx);
                    return sse(
                        Some("content_block_stop"),
                        &json!({"type": "content_block_stop", "index": idx}),
                    );
                }
                String::new()
            }
        }
    }

    pub fn end(&mut self, finish: &str) -> String {
        match self.client {
            Proto::OpenAi => {
                let chunk = sse(
                    None,
                    &json!({
                        "id": self.id,
                        "object": "chat.completion.chunk",
                        "created": self.created,
                        "model": self.model,
                        "choices": [{
                            "index": 0,
                            "delta": {},
                            "finish_reason": finish
                        }]
                    }),
                );
                format!("{chunk}data: [DONE]\n\n")
            }
            Proto::Anthropic => {
                let mut out = self.close_text_block();
                // 上游可能没发 content_block_stop，这里兜底把还开着的块关掉
                let leftovers: Vec<usize> = self.open.clone();
                for idx in leftovers {
                    out.push_str(&sse(
                        Some("content_block_stop"),
                        &json!({"type": "content_block_stop", "index": idx}),
                    ));
                }
                self.open.clear();
                out.push_str(&sse(
                    Some("message_delta"),
                    &json!({
                        "type": "message_delta",
                        "delta": { "stop_reason": finish, "stop_sequence": Value::Null },
                        "usage": {"output_tokens": 0}
                    }),
                ));
                out.push_str(&sse(Some("message_stop"), &json!({"type": "message_stop"})));
                out
            }
        }
    }

    pub fn error(&self, message: &str) -> String {
        match self.client {
            Proto::OpenAi => {
                let e = sse(None, &json!({"error": {"message": message, "type": "upstream_error"}}));
                format!("{e}data: [DONE]\n\n")
            }
            Proto::Anthropic => sse(
                Some("error"),
                &json!({"type": "error", "error": {"type": "api_error", "message": message}}),
            ),
        }
    }

    pub fn started(&self) -> bool {
        self.started
    }

    fn openai_chunk(&self, delta: Value) -> String {
        sse(
            None,
            &json!({
                "id": self.id,
                "object": "chat.completion.chunk",
                "created": self.created,
                "model": self.model,
                "choices": [{ "index": 0, "delta": delta, "finish_reason": Value::Null }]
            }),
        )
    }

    fn close_text_block(&mut self) -> String {
        if let Some(idx) = self.text_block.take() {
            self.open.retain(|b| *b != idx);
            return sse(
                Some("content_block_stop"),
                &json!({"type": "content_block_stop", "index": idx}),
            );
        }
        String::new()
    }
}

fn sse(event: Option<&str>, data: &Value) -> String {
    let payload = serde_json::to_string(data).unwrap_or_else(|_| "{}".into());
    match event {
        Some(e) => format!("event: {e}\ndata: {payload}\n\n"),
        None => format!("data: {payload}\n\n"),
    }
}

// ───────────────────────── 流式管道 ─────────────────────────

/// 把「生产者线程写字节」变成「tiny_http 可以边读边发」的 Read。
///
/// tiny_http 的响应体只接受 `Read`，而我们的数据是异步产生的（上游 SSE、
/// 或前端 Agent 逐个 token 推过来）。用一个 channel 把两边接起来：
/// 生产者 send，这里 recv 到就交给 tiny_http 写出去，天然的背压。
pub struct PipeReader {
    rx: Receiver<Vec<u8>>,
    buf: Vec<u8>,
    pos: usize,
}

impl PipeReader {
    pub fn new(rx: Receiver<Vec<u8>>) -> Self {
        Self {
            rx,
            buf: Vec::new(),
            pos: 0,
        }
    }
}

impl Read for PipeReader {
    fn read(&mut self, out: &mut [u8]) -> std::io::Result<usize> {
        loop {
            // 缓冲区里还有没吐完的，先吐
            if self.pos < self.buf.len() {
                let n = (self.buf.len() - self.pos).min(out.len());
                out[..n].copy_from_slice(&self.buf[self.pos..self.pos + n]);
                self.pos += n;
                return Ok(n);
            }

            match self.rx.recv() {
                Ok(chunk) => {
                    self.buf = chunk;
                    self.pos = 0;
                    // 空帧不是结束：某些事件（比如 OpenAI 的工具收尾）本来
                    // 就没有内容，当成 EOF 会把流提前掐断。回头继续等下一条。
                    if self.buf.is_empty() {
                        continue;
                    }
                }
                // 只有生产者丢掉 sender 才是真正的结束
                Err(_) => return Ok(0),
            }
        }
    }
}

/// 逐行读上游 SSE，把每个 `data:` 交给回调。
///
/// SSE 规范允许一行里重复 data、允许注释行；这里只用最常见的
/// 「一行 data 一条 JSON」，遇到不认识的形状直接跳过而不是报错 ——
/// 上游多送字段时不该把整个流打断。
pub fn pump_sse<R: BufRead>(mut reader: R, upstream: Proto, mut on_frame: impl FnMut(&str)) {
    let mut line = String::new();
    loop {
        line.clear();
        match reader.read_line(&mut line) {
            Ok(0) => break,
            Ok(_) => {}
            Err(_) => break,
        }
        let t = line.trim_end();
        if let Some(data) = t.strip_prefix("data:") {
            let data = data.trim_start();
            if data.is_empty() {
                continue;
            }
            on_frame(data);
        }
    }
}

fn short_id() -> String {
    use std::sync::atomic::{AtomicU64, Ordering};
    static N: AtomicU64 = AtomicU64::new(1);
    let n = N.fetch_add(1, Ordering::Relaxed);
    format!("{:x}{:x}", now_secs(), n)
}

fn now_secs() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

// ───────────────────────── 测试 ─────────────────────────

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn anthropic_request_becomes_openai_shape() {
        let body = json!({
            "model": "claude-3",
            "system": "你是助手",
            "max_tokens": 100,
            "messages": [
                {"role": "user", "content": [{"type": "text", "text": "你好"}]}
            ],
            "temperature": 0.3
        });
        let p = build_upstream_payload(Proto::Anthropic, &body, "gpt-4o", false);
        assert_eq!(p["model"], "gpt-4o");
        assert_eq!(p["max_tokens"], 100);
        assert_eq!(p["temperature"], 0.3);
        // system 要从顶层落成一条消息
        assert_eq!(p["messages"][0]["role"], "system");
        assert_eq!(p["messages"][0]["content"], "你是助手");
        assert_eq!(p["messages"][1]["content"], "你好");
        // 没要求流式就不该带 stream
        assert!(p.get("stream").is_none());
    }

    #[test]
    fn openai_request_keeps_messages_and_drops_extensions() {
        let body = json!({
            "model": "x",
            "messages": [{"role": "user", "content": "hi"}],
            "remindai_memory_mode": "shared",
            "stream": false
        });
        let p = build_upstream_payload(Proto::OpenAi, &body, "up-model", false);
        assert_eq!(p["model"], "up-model");
        assert!(p.get("remindai_memory_mode").is_none());
        assert!(p.get("stream").is_none());
    }

    #[test]
    fn max_tokens_is_always_present() {
        // Anthropic 上游缺 max_tokens 会被拒，所以要兜底
        let p = build_upstream_payload(Proto::Anthropic, &json!({"messages": []}), "m", false);
        assert_eq!(p["max_tokens"], 4096);
    }

    #[test]
    fn anthropic_tools_become_openai_functions() {
        let tools = json!([{
            "name": "get_weather",
            "description": "查天气",
            "input_schema": {"type": "object", "properties": {"city": {"type": "string"}}}
        }]);
        let out = anthropic_tools_to_openai(&tools);
        assert_eq!(out[0]["type"], "function");
        assert_eq!(out[0]["function"]["name"], "get_weather");
        assert_eq!(out[0]["function"]["parameters"]["properties"]["city"]["type"], "string");
    }

    #[test]
    fn openai_stream_delta_decodes() {
        let line = r#"{"choices":[{"delta":{"content":"你"}}]}"#;
        assert_eq!(decode_line(Proto::OpenAi, line), Some(Delta::Text("你".into())));
    }

    #[test]
    fn openai_finish_reason_decodes() {
        let line = r#"{"choices":[{"delta":{},"finish_reason":"length"}]}"#;
        match decode_line(Proto::OpenAi, line) {
            Some(Delta::Done { finish }) => assert_eq!(finish, "length"),
            other => panic!("unexpected {other:?}"),
        }
    }

    #[test]
    fn anthropic_stream_delta_decodes() {
        let line = r#"{"type":"content_block_delta","delta":{"type":"text_delta","text":"好"}}"#;
        assert_eq!(decode_line(Proto::Anthropic, line), Some(Delta::Text("好".into())));
    }

    #[test]
    fn anthropic_message_delta_decodes_finish() {
        let line = r#"{"type":"message_delta","delta":{"stop_reason":"max_tokens"}}"#;
        match decode_line(Proto::Anthropic, line) {
            Some(Delta::Done { finish }) => assert_eq!(finish, "max_tokens"),
            other => panic!("unexpected {other:?}"),
        }
    }

    #[test]
    fn unknown_upstream_event_is_skipped_not_fatal() {
        // 上游多送字段/多送事件时不该打断整个流
        assert_eq!(decode_line(Proto::OpenAi, r#"{"choices":[]}"#), None);
        assert_eq!(decode_line(Proto::Anthropic, r#"{"type":"ping"}"#), None);
        assert_eq!(decode_line(Proto::OpenAi, "not json"), None);
    }

    #[test]
    fn openai_encoder_emits_openai_frames() {
        let mut e = Encoder::new(Proto::OpenAi, "gpt-4o");
        assert_eq!(e.start(), ""); // OpenAI 没有 start 帧
        let chunk = e.text("你");
        assert!(chunk.starts_with("data: {"));
        assert!(chunk.contains("\"content\":\"你\""));
        assert!(chunk.ends_with("\n\n"));
        let end = e.end("stop");
        assert!(end.contains("\"finish_reason\":\"stop\""));
        assert!(end.trim_end().ends_with("data: [DONE]"));
    }

    #[test]
    fn anthropic_encoder_emits_anthropic_events() {
        let mut e = Encoder::new(Proto::Anthropic, "claude-3");
        let start = e.start();
        assert!(start.contains("event: message_start"));
        let chunk = e.text("你");
        assert!(chunk.contains("event: content_block_delta"));
        assert!(chunk.contains("\"text\":\"你\""));
        let end = e.end("end_turn");
        assert!(end.contains("event: message_stop"));
    }

    #[test]
    fn encoder_error_uses_client_protocol() {
        let e = Encoder::new(Proto::OpenAi, "m");
        assert!(e.error("boom").contains("\"error\""));
        let a = Encoder::new(Proto::Anthropic, "m");
        assert!(a.error("boom").contains("event: error"));
    }

    #[test]
    fn finish_reason_maps_between_protocols() {
        assert_eq!(map_finish(Proto::OpenAi, "length"), "max_tokens");
        assert_eq!(map_finish(Proto::OpenAi, "stop"), "end_turn");
        assert_eq!(map_finish(Proto::Anthropic, "max_tokens"), "length");
        assert_eq!(map_finish(Proto::Anthropic, "end_turn"), "stop");
    }

    #[test]
    fn text_extraction_handles_both_shapes() {
        let o = json!({"choices": [{"message": {"content": "hi"}}]});
        assert_eq!(extract_text(Proto::OpenAi, &o), "hi");
        let a = json!({"content": [{"type": "text", "text": "hi"}, {"type": "text", "text": "!"}]});
        assert_eq!(extract_text(Proto::Anthropic, &a), "hi!");
    }

    #[test]
    fn pump_sse_walks_lines() {
        let input = "event: x\ndata: {\"a\":1}\n\ndata: [DONE]\n\n";
        let mut got = Vec::new();
        pump_sse(std::io::Cursor::new(input.as_bytes()), Proto::OpenAi, |d| {
            got.push(d.to_string())
        });
        assert_eq!(got, vec!["{\"a\":1}".to_string(), "[DONE]".to_string()]);
    }

    #[test]
    fn pipe_reader_concatenates_chunks() {
        let (tx, rx) = mpsc::channel();
        tx.send(b"hello ".to_vec()).unwrap();
        tx.send(b"world".to_vec()).unwrap();
        drop(tx);
        let mut r = PipeReader::new(rx);
        let mut out = String::new();
        r.read_to_string(&mut out).unwrap();
        assert_eq!(out, "hello world");
    }

    // ───────── 工具调用：解码 ─────────

    #[test]
    fn openai_tool_start_decodes() {
        let line = r#"{"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"get_weather","arguments":""}}]}}]}"#;
        match decode_line(Proto::OpenAi, line) {
            Some(Delta::ToolStart { index, id, name }) => {
                assert_eq!(index, 0);
                assert_eq!(id, "call_1");
                assert_eq!(name, "get_weather");
            }
            other => panic!("unexpected {other:?}"),
        }
    }

    #[test]
    fn openai_tool_args_decode() {
        let line = r#"{"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{\"city\":\"北京\"}"}}]}}]}"#;
        match decode_line(Proto::OpenAi, line) {
            Some(Delta::ToolArgs { partial, .. }) => assert!(partial.contains("北京")),
            other => panic!("unexpected {other:?}"),
        }
    }

    #[test]
    fn anthropic_tool_use_block_decodes() {
        let start = r#"{"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"toolu_1","name":"get_weather","input":{}}}"#;
        match decode_line(Proto::Anthropic, start) {
            Some(Delta::ToolStart { id, name, .. }) => {
                assert_eq!(id, "toolu_1");
                assert_eq!(name, "get_weather");
            }
            other => panic!("unexpected {other:?}"),
        }

        let args = r#"{"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\"city\":\"北京\"}"}}"#;
        match decode_line(Proto::Anthropic, args) {
            Some(Delta::ToolArgs { partial, .. }) => assert!(partial.contains("北京")),
            other => panic!("unexpected {other:?}"),
        }

        let stop = r#"{"type":"content_block_stop","index":0}"#;
        assert_eq!(decode_line(Proto::Anthropic, stop), Some(Delta::ToolStop { index: 0 }));
    }

    // ───────── 工具调用：编码 ─────────

    #[test]
    fn openai_encoder_emits_tool_frames() {
        let mut e = Encoder::new(Proto::OpenAi, "m");
        let start = e.tool_start(0, "call_1", "get_weather");
        assert!(start.contains("\"tool_calls\""));
        assert!(start.contains("\"name\":\"get_weather\""));

        let args = e.tool_args(0, "{\"city\":\"北京\"}");
        assert!(args.contains("\"arguments\""));

        // OpenAI 没有逐工具的收尾帧
        assert_eq!(e.tool_stop(0), "");
    }

    #[test]
    fn anthropic_encoder_emits_tool_use_blocks() {
        let mut e = Encoder::new(Proto::Anthropic, "m");
        let _ = e.start();

        // 先有文本，再有工具：文本块必须先关掉
        let t = e.text("思考中");
        assert!(t.contains("content_block_start"));
        assert!(t.contains("\"type\":\"text\""));

        let start = e.tool_start(0, "toolu_1", "get_weather");
        assert!(start.contains("content_block_stop"), "文本块应先关闭：{start}");
        assert!(start.contains("\"type\":\"tool_use\""));

        let args = e.tool_args(0, "{\"city\":\"北京\"}");
        assert!(args.contains("input_json_delta"));

        let stop = e.tool_stop(0);
        assert!(stop.contains("content_block_stop"));

        let end = e.end("tool_use");
        assert!(end.contains("\"stop_reason\":\"tool_use\""));
        assert!(end.contains("message_stop"));
    }

    #[test]
    fn anthropic_encoder_closes_leftover_blocks_on_end() {
        // 上游没发 content_block_stop 时也不能让客户端卡在开着的块里
        let mut e = Encoder::new(Proto::Anthropic, "m");
        let _ = e.start();
        let _ = e.tool_start(0, "toolu_1", "f");
        let end = e.end("tool_use");
        assert!(end.contains("content_block_stop"));
    }

    // ───────── 非流式：解析与序列化 ─────────

    #[test]
    fn openai_response_with_tool_calls_parses() {
        let json = serde_json::json!({
            "choices": [{
                "message": {
                    "role": "assistant",
                    "content": null,
                    "tool_calls": [{
                        "id": "call_1",
                        "type": "function",
                        "function": {"name": "get_weather", "arguments": "{\"city\":\"北京\"}"}
                    }]
                },
                "finish_reason": "tool_calls"
            }]
        });
        let norm = parse_response(Proto::OpenAi, &json);
        assert_eq!(norm.finish, "tool_use");
        assert_eq!(norm.tool_calls.len(), 1);
        assert_eq!(norm.tool_calls[0].name, "get_weather");
        assert!(norm.tool_calls[0].arguments.contains("北京"));
    }

    #[test]
    fn anthropic_response_with_tool_use_parses() {
        let json = serde_json::json!({
            "content": [
                {"type": "text", "text": "我查一下"},
                {"type": "tool_use", "id": "toolu_1", "name": "get_weather", "input": {"city": "北京"}}
            ],
            "stop_reason": "tool_use"
        });
        let norm = parse_response(Proto::Anthropic, &json);
        assert_eq!(norm.text, "我查一下");
        assert_eq!(norm.finish, "tool_use");
        assert_eq!(norm.tool_calls[0].id, "toolu_1");
        assert!(norm.tool_calls[0].arguments.contains("北京"));
    }

    #[test]
    fn norm_serializes_to_openai_message() {
        let norm = NormResponse {
            text: "hi".into(),
            tool_calls: vec![ToolCall {
                id: "call_1".into(),
                name: "f".into(),
                arguments: "{}".into(),
            }],
            finish: "tool_use".into(),
        };
        let msg = to_openai_message(&norm, "tool_calls");
        assert_eq!(msg["message"]["tool_calls"][0]["function"]["name"], "f");
        assert_eq!(msg["finish_reason"], "tool_calls");
    }

    #[test]
    fn norm_serializes_to_anthropic_content() {
        let norm = NormResponse {
            text: "".into(),
            tool_calls: vec![ToolCall {
                id: "toolu_1".into(),
                name: "f".into(),
                arguments: "{\"a\":1}".into(),
            }],
            finish: "tool_use".into(),
        };
        let content = to_anthropic_content(&norm);
        assert_eq!(content[0]["type"], "tool_use");
        // 字符串参数要还原成对象
        assert_eq!(content[0]["input"]["a"], 1);
    }

    #[test]
    fn finish_mapping_is_stable_in_both_directions() {
        // 规范化之后，同样语义在两家应该各自用词正确
        assert_eq!(canonical_finish("stop"), "stop");
        assert_eq!(canonical_finish("end_turn"), "stop");
        assert_eq!(canonical_finish("max_tokens"), "length");
        assert_eq!(canonical_finish("tool_calls"), "tool_use");

        assert_eq!(finish_for(Proto::OpenAi, "stop"), "stop");
        assert_eq!(finish_for(Proto::OpenAi, "length"), "length");
        assert_eq!(finish_for(Proto::OpenAi, "tool_use"), "tool_calls");

        assert_eq!(finish_for(Proto::Anthropic, "stop"), "end_turn");
        assert_eq!(finish_for(Proto::Anthropic, "length"), "max_tokens");
        assert_eq!(finish_for(Proto::Anthropic, "tool_use"), "tool_use");
    }

    // ───────── 真实上游抓下来的帧（DeepSeek 兼容 OpenAI）─────────
    //
    // 这几帧是从真实 provider 抓的（不要说"应该长这样"）：
    //   1. 首帧同时带 id / name / 空 arguments
    //   2. 后续帧只带 arguments 分片，且分片会把一个 JSON 字符串切成 "\"" "city" "\"" ...
    //   3. 收尾帧 finish_reason=tool_calls，之后跟 [DONE]
    // 任何一个环节错位，客户端都拼不出工具名或参数。

    #[test]
    fn real_upstream_first_frame_is_tool_start() {
        let line = r#"{"choices":[{"delta":{"tool_calls":[{"function":{"arguments":"","name":"get_weather"},"id":"call_00_ET_MVuevoZFy4a9Lkzzb8PF6901","index":0,"type":"function"}]},"finish_reason":null,"index":0,"logprobs":null}]}"#;
        match decode_line(Proto::OpenAi, line) {
            Some(Delta::ToolStart { index, id, name }) => {
                assert_eq!(index, 0);
                assert_eq!(name, "get_weather");
                assert!(id.starts_with("call_00_"));
            }
            other => panic!("首帧必须解成 ToolStart，实际 {other:?}"),
        }
    }

    #[test]
    fn real_upstream_arg_fragments_concatenate() {
        // 真实分片： { " city " : " 北京 " }  被切成 5 段
        let lines = [
            r#"{"choices":[{"delta":{"tool_calls":[{"function":{"arguments":"{\""},"index":0}]}}]}"#,
            r#"{"choices":[{"delta":{"tool_calls":[{"function":{"arguments":"city"},"index":0}]}}]}"#,
            r#"{"choices":[{"delta":{"tool_calls":[{"function":{"arguments":"\""},"index":0}]}}]}"#,
            r#"{"choices":[{"delta":{"tool_calls":[{"function":{"arguments":": \""},"index":0}]}}]}"#,
            r#"{"choices":[{"delta":{"tool_calls":[{"function":{"arguments":"北京"},"index":0}]}}]}"#,
        ];
        let mut buf = String::new();
        for l in lines {
            match decode_line(Proto::OpenAi, l) {
                Some(Delta::ToolArgs { partial, .. }) => buf.push_str(&partial),
                other => panic!("分片必须解成 ToolArgs，实际 {other:?}"),
            }
        }
        assert_eq!(buf, "{\"city\": \"北京");
    }

    #[test]
    fn real_upstream_finish_then_done_keeps_tool_calls() {
        // 收尾帧给出 tool_calls，随后的 [DONE] 不能把它覆盖成 stop
        let finish = r#"{"choices":[{"delta":{"role":"assistant"},"finish_reason":"tool_calls","index":0}]}"#;
        match decode_line(Proto::OpenAi, finish) {
            Some(Delta::Done { finish }) => assert_eq!(finish, "tool_calls"),
            other => panic!("{other:?}"),
        }
        match decode_line(Proto::OpenAi, "[DONE]") {
            Some(Delta::Done { finish }) => assert_eq!(finish, "", "终止帧不该带结束原因"),
            other => panic!("{other:?}"),
        }
    }
}
