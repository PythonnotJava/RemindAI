//! MCP 远程传输（Streamable HTTP / 旧版 HTTP+SSE）。
//!
//! 为什么放 Rust：这个 WebView2 拿不到外部网络（同 `rust_stream` 与搜索服务的结论），
//! 之前 sse/http 是 TS 里用 `fetch` 直连的 —— 在真实环境里必失败，所以
//! 界面上「连接成功」其实什么也没连上，Agent 也永远拿不到远程工具。
//!
//! 复用系统 `curl.exe`（SChannel）发请求：本机 rustls 跟若干中转握手会偶发失败，
//! 而 curl 一直稳（LLM / 搜索 / 嵌入都这么干）。
//!
//! 两种传输：
//! - **http**：streamable HTTP，POST JSON-RPC，响应可能是 application/json，
//!   也可能是一段 SSE（`text/event-stream`），两种都解析。
//! - **sse**：先 GET 一条事件流，从中拿到 endpoint，再把请求 POST 过去，
//!   响应从事件流回来（需要后台读线程 + 请求/响应配对）。

use crate::foreground::Job;
use crate::outbound::curl;
use serde_json::Value;
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::process::{Child, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex};
use std::time::Duration;

const PROTOCOL_VERSION: &str = "2024-11-05";
const REQUEST_TIMEOUT: Duration = Duration::from_secs(60);

type PendingMap = Arc<Mutex<HashMap<u64, Sender<Value>>>>;

pub struct RemoteConn {
    pub transport: String,
    headers: HashMap<String, String>,
    session_id: Mutex<Option<String>>,
    /// sse 模式下的事件流 endpoint（由服务端 event: endpoint 给出）
    endpoint: Arc<Mutex<Option<String>>>,
    pending: PendingMap,
    next_id: AtomicU64,
    stop: Arc<AtomicBool>,
    stream_child: Mutex<Option<Child>>,
    /// 初始化返回的 serverInfo
    pub server_info: Mutex<Value>,
}

/// 拆 HTTP 响应：状态行 + 头 + body
fn split_response(raw: &str) -> (u16, HashMap<String, String>, String) {
    // 可能有 100-continue 之类的中间响应，取最后一个空行之后的 body
    let (head, body) = match raw.find("\r\n\r\n") {
        Some(i) => (&raw[..i], &raw[i + 4..]),
        None => match raw.find("\n\n") {
            Some(i) => (&raw[..i], &raw[i + 2..]),
            None => (raw, ""),
        },
    };
    let mut lines = head.lines();
    let status = lines
        .next()
        .and_then(|l| l.split_whitespace().nth(1))
        .and_then(|s| s.parse::<u16>().ok())
        .unwrap_or(0);
    let mut headers = HashMap::new();
    for l in lines {
        if let Some((k, v)) = l.split_once(':') {
            headers.insert(k.trim().to_lowercase(), v.trim().to_string());
        }
    }
    (status, headers, body.to_string())
}

/// 从可能为 SSE 的 body 里取出 JSON-RPC 响应
fn extract_json(body: &str) -> Option<Value> {
    let trimmed = body.trim();
    if trimmed.is_empty() {
        return None;
    }
    // 纯 JSON
    if let Ok(v) = serde_json::from_str::<Value>(trimmed) {
        return Some(v);
    }
    // SSE：逐行找 data:
    for line in body.lines() {
        let line = line.trim();
        if let Some(data) = line.strip_prefix("data:") {
            let data = data.trim();
            if data.is_empty() || data == "[DONE]" {
                continue;
            }
            if let Ok(v) = serde_json::from_str::<Value>(data) {
                return Some(v);
            }
        }
    }
    None
}

impl RemoteConn {
    pub fn new(transport: &str, mut headers: HashMap<String, String>) -> Self {
        headers.retain(|k, v| crate::outbound::custom_header(k, v));
        Self {
            transport: transport.to_string(),
            headers,
            session_id: Mutex::new(None),
            endpoint: Arc::new(Mutex::new(None)),
            pending: Arc::new(Mutex::new(HashMap::new())),
            next_id: AtomicU64::new(1),
            stop: Arc::new(AtomicBool::new(false)),
            stream_child: Mutex::new(None),
            server_info: Mutex::new(Value::Null),
        }
    }

    fn header_args(&self, session: Option<&str>) -> Vec<String> {
        let mut out = vec!["-H".into(), "Content-Type: application/json".into()];
        for (k, v) in &self.headers {
            out.push("-H".into());
            out.push(format!("{k}: {v}"));
        }
        if let Some(s) = session {
            out.push("-H".into());
            out.push(format!("Mcp-Session-Id: {s}"));
        }
        out
    }

    /// POST 一段 JSON，返回 (status, headers, body)
    fn post(&self, job: &Job, url: &str, body: &str) -> Result<(u16, HashMap<String, String>, String), String> {
        let session = self.session_id.lock().unwrap().clone();
        let mut cmd = curl();
        cmd.args(["-sS", "-i", "--max-time", "60", "-X", "POST"]);
        cmd.args(self.header_args(session.as_deref()));
        cmd.args([
            "-H",
            "Accept: application/json, text/event-stream",
            "--data-binary",
            "@-",
            url,
        ]);
        cmd.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
        let out = post_output(cmd, body.as_bytes(), job)?;
        let raw = String::from_utf8_lossy(&out.stdout).to_string();
        let (status, headers, body) = split_response(&raw);
        if status == 0 {
            let err = String::from_utf8_lossy(&out.stderr);
            return Err(format!("连接失败：{}", err.chars().take(300).collect::<String>()));
        }
        Ok((status, headers, body))
    }

    /// 后台读 SSE 事件流：拿 endpoint、分发响应
    fn start_stream(&self, url: &str) -> Result<(), String> {
        let mut cmd = curl();
        cmd.args(["-sS", "-N", "--max-time", "0", "-X", "GET"]);
        for (k, v) in &self.headers {
            cmd.args(["-H", &format!("{k}: {v}")]);
        }
        cmd.args(["-H", "Accept: text/event-stream", url]);
        cmd.stdout(Stdio::piped()).stderr(Stdio::null());
        let mut child = cmd.spawn().map_err(|e| format!("启动事件流失败：{e}"))?;
        let stdout = child.stdout.take().ok_or("无法读取事件流")?;
        *self.stream_child.lock().unwrap() = Some(child);

        let pending = self.pending.clone();
        let endpoint = self.endpoint.clone();
        let stop = self.stop.clone();
        // 线程里要用，必须持有一个自己的副本（&str 借不出函数体）
        let stream_url = url.to_string();
        std::thread::spawn(move || {
            let reader = BufReader::new(stdout);
            let mut event = String::new();
            for line in reader.lines() {
                if stop.load(Ordering::SeqCst) {
                    break;
                }
                let Ok(line) = line else { break };
                if line.is_empty() {
                    event.clear();
                    continue;
                }
                if let Some(rest) = line.strip_prefix("event:") {
                    event = rest.trim().to_string();
                    continue;
                }
                let Some(data) = line.strip_prefix("data:") else {
                    continue;
                };
                let data = data.trim();
                if data.is_empty() {
                    continue;
                }
                if event == "endpoint" {
                    // 服务端给的是相对路径，需要拼上原 host
                    let full = if data.starts_with("http") {
                        data.to_string()
                    } else if let Ok(base) = url::host_prefix(&stream_url) {
                        format!("{base}{data}")
                    } else {
                        data.to_string()
                    };
                    *endpoint.lock().unwrap() = Some(full);
                    continue;
                }
                if let Ok(v) = serde_json::from_str::<Value>(data) {
                    if let Some(id) = v.get("id").and_then(|i| i.as_u64()) {
                        if let Some(tx) = pending.lock().unwrap().remove(&id) {
                            let _ = tx.send(v);
                        }
                    }
                }
            }
        });
        Ok(())
    }

    fn request(
        &self,
        url: &str,
        method: &str,
        params: Value,
        timeout: Duration,
    ) -> Result<Value, String> {
        self.request_for(url, &Job::default(), method, params, timeout)
    }

    fn request_for(
        &self,
        url: &str,
        job: &Job,
        method: &str,
        params: Value,
        timeout: Duration,
    ) -> Result<Value, String> {
        job.check()?;
        let id = self.next_id.fetch_add(1, Ordering::SeqCst);
        let payload = serde_json::json!({
            "jsonrpc": "2.0", "id": id, "method": method, "params": params
        })
        .to_string();

        if self.transport == "sse" {
            let endpoint = self
                .endpoint
                .lock()
                .unwrap()
                .clone()
                .ok_or("事件流还没给出 endpoint")?;
            let (tx, rx): (Sender<Value>, Receiver<Value>) = mpsc::channel();
            self.pending.lock().unwrap().insert(id, tx);
            let (status, _, body) = self.post(job, &endpoint, &payload).inspect_err(|_| {
                self.pending.lock().unwrap().remove(&id);
            })?;
            if status >= 400 {
                self.pending.lock().unwrap().remove(&id);
                return Err(format!("MCP 服务返回 HTTP {status}：{}", body.chars().take(200).collect::<String>()));
            }
            // 有些实现直接在 POST 响应里回结果
            if let Some(v) = extract_json(&body) {
                if v.get("id").and_then(|i| i.as_u64()) == Some(id) {
                    self.pending.lock().unwrap().remove(&id);
                    return unwrap_result(v);
                }
            }
            return match job.recv(&rx, timeout) {
                Ok(v) => unwrap_result(v),
                Err(RecvTimeoutError::Timeout) => {
                    self.pending.lock().unwrap().remove(&id);
                    job.check()?;
                    Err(format!("MCP 请求 {method} 超时"))
                }
                Err(RecvTimeoutError::Disconnected) => Err("MCP 事件流已断开".into()),
            };
        }

        // streamable HTTP
        let session = self.session_id.lock().unwrap().clone();
        let mut cmd = curl();
        cmd.args(["-sS", "-i", "--max-time", &timeout.as_secs().to_string(), "-X", "POST"]);
        cmd.args(self.header_args(session.as_deref()));
        cmd.args([
            "-H",
            "Accept: application/json, text/event-stream",
            "--data-binary",
            "@-",
            url,
        ]);
        cmd.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
        let out = post_output(cmd, payload.as_bytes(), job)?;
        let raw = String::from_utf8_lossy(&out.stdout).to_string();
        let (status, headers, body) = split_response(&raw);
        if let Some(sid) = headers.get("mcp-session-id") {
            *self.session_id.lock().unwrap() = Some(sid.clone());
        }
        if status >= 400 {
            return Err(format!(
                "MCP 服务返回 HTTP {status}：{}",
                body.chars().take(300).collect::<String>()
            ));
        }
        // 通知类请求（无 id）可能是 202 空响应
        if body.trim().is_empty() {
            return Ok(Value::Null);
        }
        let v = extract_json(&body).ok_or_else(|| {
            format!("无法解析 MCP 响应：{}", body.chars().take(200).collect::<String>())
        })?;
        // 批量响应（数组）取 id 匹配的那条
        let v = if let Some(arr) = v.as_array() {
            arr.iter()
                .find(|x| x.get("id").and_then(|i| i.as_u64()) == Some(id))
                .cloned()
                .unwrap_or(Value::Null)
        } else {
            v
        };
        unwrap_result(v)
    }

    fn notify(&self, url: &str, method: &str) -> Result<(), String> {
        let payload = serde_json::json!({ "jsonrpc": "2.0", "method": method }).to_string();
        let target = if self.transport == "sse" {
            self.endpoint
                .lock()
                .unwrap()
                .clone()
                .ok_or("事件流还没给出 endpoint")?
        } else {
            url.to_string()
        };
        let (status, _, _) = self.post(&Job::default(), &target, &payload)?;
        if status >= 400 {
            return Err(format!("通知 {method} 失败：HTTP {status}"));
        }
        Ok(())
    }

    pub fn connect(mut self, url: &str) -> Result<(Self, Value, Vec<Value>), String> {
        if self.transport == "sse" {
            self.start_stream(url)?;
            // 等 endpoint 出现（最多 15 秒）
            for _ in 0..150 {
                if self.endpoint.lock().unwrap().is_some() {
                    break;
                }
                std::thread::sleep(Duration::from_millis(100));
            }
            if self.endpoint.lock().unwrap().is_none() {
                return Err("事件流没有返回 endpoint（可能不是 SSE 传输）".into());
            }
        }

        let init = self.request(
            url,
            "initialize",
            serde_json::json!({
                "protocolVersion": PROTOCOL_VERSION,
                "capabilities": {},
                "clientInfo": { "name": "RemindAI", "version": env!("CARGO_PKG_VERSION") }
            }),
            REQUEST_TIMEOUT,
        )?;
        *self.server_info.lock().unwrap() = init.clone();
        let _ = self.notify(url, "notifications/initialized");

        let list = self.request(url, "tools/list", serde_json::json!({}), REQUEST_TIMEOUT)?;
        let tools = list
            .get("tools")
            .and_then(|t| t.as_array())
            .cloned()
            .unwrap_or_default();
        Ok((self, init, tools))
    }

    /// 重新拉工具列表
    pub fn list_tools(&self, url: &str) -> Result<Vec<Value>, String> {
        let list = self.request(url, "tools/list", serde_json::json!({}), REQUEST_TIMEOUT)?;
        Ok(list
            .get("tools")
            .and_then(|t| t.as_array())
            .cloned()
            .unwrap_or_default())
    }

    #[cfg(test)]
    pub fn call(&self, url: &str, tool: &str, args: Value) -> Result<Value, String> {
        self.call_for(&Job::default(), url, tool, args)
    }

    pub fn call_for(&self, job: &Job, url: &str, tool: &str, args: Value) -> Result<Value, String> {
        self.request_for(
            url,
            job,
            "tools/call",
            serde_json::json!({ "name": tool, "arguments": args }),
            REQUEST_TIMEOUT,
        )
    }

    pub fn shutdown(&self) {
        self.stop.store(true, Ordering::SeqCst);
        if let Some(mut c) = self.stream_child.lock().unwrap().take() {
            let _ = c.kill();
            let _ = c.wait();
        }
    }
}

impl Drop for RemoteConn {
    fn drop(&mut self) {
        self.shutdown();
    }
}

// Only this POST's curl is disposable. The persistent SSE reader belongs to
// the whole server and must survive an individual conversation's Stop.
fn post_output(mut cmd: std::process::Command, body: &[u8], job: &Job) -> Result<std::process::Output, String> {
    use std::io::Read;
    job.check()?;
    let mut child = cmd.spawn().map_err(|e| format!("启动 curl 失败：{e}"))?;
    let mut stdin = child.stdin.take().unwrap();
    let mut stdout = child.stdout.take().unwrap();
    let mut stderr = child.stderr.take().unwrap();
    std::thread::scope(|scope| {
        let send = scope.spawn(move || stdin.write_all(body));
        let read = scope.spawn(move || {
            let mut bytes = Vec::new();
            stdout.read_to_end(&mut bytes).map(|_| bytes)
        });
        let errors = scope.spawn(move || {
            let mut bytes = Vec::new();
            stderr.read_to_end(&mut bytes).map(|_| bytes)
        });
        let status = loop {
            match child.try_wait() {
                Ok(Some(status)) => break status,
                Ok(None) if !job.cancelled() => std::thread::sleep(Duration::from_millis(30)),
                result => {
                    let _ = child.kill();
                    let _ = child.wait();
                    job.check()?;
                    return Err(format!("等待 curl 失败：{result:?}"));
                }
            }
        };
        send.join().unwrap().map_err(|e| e.to_string())?;
        Ok(std::process::Output {
            status,
            stdout: read.join().unwrap().map_err(|e| e.to_string())?,
            stderr: errors.join().unwrap().map_err(|e| e.to_string())?,
        })
    })
}

fn unwrap_result(v: Value) -> Result<Value, String> {
    if let Some(err) = v.get("error") {
        let msg = err
            .get("message")
            .and_then(|m| m.as_str())
            .unwrap_or("未知 MCP 错误");
        return Err(format!("MCP 返回错误：{msg}"));
    }
    Ok(v.get("result").cloned().unwrap_or(Value::Null))
}

mod url {
    /// 从 URL 里取 `scheme://host[:port]`，用于把相对的 endpoint 补全
    pub fn host_prefix(u: &str) -> Result<String, ()> {
        let scheme_end = u.find("://").ok_or(())?;
        let scheme = &u[..scheme_end];
        let rest = &u[scheme_end + 3..];
        let host_end = rest.find('/').unwrap_or(rest.len());
        Ok(format!("{scheme}://{}", &rest[..host_end]))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mcp_headers_preserve_auth_but_cannot_override_identity() {
        for transport in ["http", "sse"] {
            let conn = RemoteConn::new(transport, HashMap::from([
                ("UsEr-AgEnT".into(), "another client".into()),
                ("Authorization".into(), "Bearer example".into()),
            ]));
            let args = conn.header_args(None);
            assert!(args.iter().any(|arg| arg == "Authorization: Bearer example"));
            assert!(!args.iter().any(|arg| arg.to_ascii_lowercase().starts_with("user-agent:")));
        }
    }

    #[test]
    fn 解析_http_响应头与体() {
        let raw = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nMcp-Session-Id: abc\r\n\r\n{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"ok\":true}}";
        let (status, headers, body) = split_response(raw);
        assert_eq!(status, 200);
        assert_eq!(headers.get("mcp-session-id").map(|s| s.as_str()), Some("abc"));
        assert!(body.contains("\"ok\":true"));
    }

    #[test]
    fn 从_sse_体里取_json() {
        let body = "event: message\ndata: {\"jsonrpc\":\"2.0\",\"id\":3,\"result\":{\"tools\":[]}}\n\n";
        let v = extract_json(body).expect("应能解析");
        assert_eq!(v.get("id").and_then(|i| i.as_u64()), Some(3));
    }

    #[test]
    fn 纯_json_也能解析() {
        let v = extract_json("{\"id\":1,\"result\":null}").unwrap();
        assert_eq!(v.get("id").and_then(|i| i.as_u64()), Some(1));
    }

    #[test]
    fn endpoint_相对路径能补全() {
        let base = url::host_prefix("https://example.com/api/mcp").unwrap();
        assert_eq!(base, "https://example.com");
        let base2 = url::host_prefix("http://127.0.0.1:8765/sse").unwrap();
        assert_eq!(base2, "http://127.0.0.1:8765");
    }

    /// 真连本地 stub（需要先跑 stub_mcp.py，并设置 MCP_STUB=1）
    #[test]
    fn 连接本地_stub_并调用工具() {
        if std::env::var("MCP_STUB").is_err() {
            return;
        }
        let conn = RemoteConn::new("http", HashMap::new());
        let (conn, info, tools) = conn
            .connect("http://127.0.0.1:8799/mcp")
            .expect("应能连上本地 stub");
        assert_eq!(
            info.get("serverInfo")
                .and_then(|v| v.get("name"))
                .and_then(|v| v.as_str()),
            Some("remindai-stub")
        );
        let names: Vec<String> = tools
            .iter()
            .filter_map(|t| t.get("name").and_then(|n| n.as_str()).map(|s| s.to_string()))
            .collect();
        assert!(names.contains(&"add".to_string()), "工具列表：{names:?}");

        let out = conn
            .call("http://127.0.0.1:8799/mcp", "add", serde_json::json!({"a": 2, "b": 40}))
            .expect("调用应成功");
        let text = out
            .get("content")
            .and_then(|c| c.as_array())
            .and_then(|a| a.first())
            .and_then(|i| i.get("text"))
            .and_then(|t| t.as_str())
            .unwrap_or("");
        assert_eq!(text, "42.0");
        conn.shutdown();
    }

    /// 旧版 SSE 传输（GET 事件流 + POST 消息）。需要跑 stub_mcp_sse.py
    #[test]
    fn 连接_sse_stub_并调用工具() {
        if std::env::var("MCP_STUB").is_err() {
            return;
        }
        let conn = RemoteConn::new("sse", HashMap::new());
        let (conn, info, tools) = conn
            .connect("http://127.0.0.1:8798/sse")
            .expect("应能连上 SSE stub");
        assert_eq!(
            info.get("serverInfo")
                .and_then(|v| v.get("name"))
                .and_then(|v| v.as_str()),
            Some("remindai-stub-sse")
        );
        assert_eq!(tools.len(), 1, "SSE 工具数：{tools:?}");
        let out = conn
            .call(
                "http://127.0.0.1:8798/sse",
                "sse_echo",
                serde_json::json!({"text": "hi"}),
            )
            .expect("调用应成功");
        let text = out
            .get("content")
            .and_then(|c| c.as_array())
            .and_then(|a| a.first())
            .and_then(|i| i.get("text"))
            .and_then(|t| t.as_str())
            .unwrap_or("");
        assert_eq!(text, "sse:hi");
        conn.shutdown();
    }

    #[test]
    fn 错误响应转成_err() {
        let e = unwrap_result(serde_json::json!({"error":{"message":"boom"}})).unwrap_err();
        assert!(e.contains("boom"));
    }
}
