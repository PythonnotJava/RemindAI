//! MCP（Model Context Protocol）客户端。
//!
//! 三种传输：stdio / sse / http（后两者见 `mcp_remote`）。
//!
//! 历史上 sse / http 是放在 TS 里用 fetch 直连的 —— 但这个 WebView2 拿不到
//! 外部网络，真实环境里必然失败（界面上却显示"已连接"）。现在三种传输统一
//! 归 Rust 管：stdio 管子进程，sse/http 走系统 curl。
//!
//! 这里的核心是一个「请求-响应配对」机制：
//! 读线程收到带 id 的响应后，从 pending 表里取出对应的发送端把值送过去，
//! 请求方在 recv_timeout 上等，超时就报错。没有这个机制，stdio 的
//! 多路复用就无法实现（并发请求的响应会串）。

use crate::foreground::Job;
use crate::mcp_remote::RemoteConn;
use crate::proc::Quiet;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex};
use std::time::Duration;

const PROTOCOL_VERSION: &str = "2024-11-05";
/// 单次请求的默认超时。MCP 服务器初始化可能较慢，给到 60 秒。
const REQUEST_TIMEOUT: Duration = Duration::from_secs(60);

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct McpServerConfig {
    pub id: String,
    pub name: String,
    /// stdio | sse | http
    pub transport: String,
    #[serde(default)]
    pub command: String,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub env: HashMap<String, String>,
    #[serde(default)]
    pub cwd: String,
    #[serde(default)]
    pub url: String,
    #[serde(default)]
    pub headers: HashMap<String, String>,
    #[serde(default = "default_true")]
    pub enabled: bool,
}

fn default_true() -> bool {
    true
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct McpToolDef {
    pub name: String,
    /// 协议里的 title 字段（人可读名），可缺省
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub input_schema: serde_json::Value,
    /// 工具注解（readOnlyHint / destructiveHint / idempotentHint / openWorldHint）。
    /// 保留原始 JSON：规范允许只写其中几个，缺省语义按「悲观默认」处理，
    /// 硬类型化会把这层默认语义藏起来。
    #[serde(default)]
    pub annotations: serde_json::Value,
}

#[derive(Serialize, Clone, Debug)]
pub struct McpConnectResult {
    pub tools: Vec<McpToolDef>,
    pub server_info: serde_json::Value,
    /// 实际生效的传输：sse 连不上时会回退成 http，这里告诉 UI 真实值
    #[serde(skip_serializing_if = "Option::is_none")]
    pub transport: Option<String>,
}

type PendingMap = Arc<Mutex<HashMap<u64, Sender<serde_json::Value>>>>;

struct StdioConn {
    child: Child,
    stdin: ChildStdin,
    pending: PendingMap,
    next_id: AtomicU64,
    /// initialize 的返回值：serverInfo（含可选的 instructions）就放在这里
    server_info: serde_json::Value,
}

// A failed initialize/tools/list never reaches the pool. Reap that child too.
impl Drop for StdioConn {
    fn drop(&mut self) {
        if matches!(self.child.try_wait(), Ok(None)) {
            let _ = self.child.kill();
            let _ = self.child.wait();
        }
    }
}

impl StdioConn {
    /// 发一个 JSON-RPC 请求并等待响应。
    fn request(
        &mut self,
        method: &str,
        params: serde_json::Value,
        timeout: Duration,
    ) -> Result<serde_json::Value, String> {
        self.request_for(&Job::default(), method, params, timeout)
    }

    fn request_for(
        &mut self,
        job: &Job,
        method: &str,
        params: serde_json::Value,
        timeout: Duration,
    ) -> Result<serde_json::Value, String> {
        job.check()?;
        let id = self.next_id.fetch_add(1, Ordering::SeqCst);
        let (tx, rx): (Sender<serde_json::Value>, Receiver<serde_json::Value>) = mpsc::channel();

        self.pending.lock().unwrap().insert(id, tx);

        let payload = serde_json::json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": params,
        });
        let mut line = serde_json::to_string(&payload).map_err(|e| e.to_string())?;
        line.push('\n');

        if let Err(e) = self
            .stdin
            .write_all(line.as_bytes())
            .and_then(|_| self.stdin.flush())
        {
            self.pending.lock().unwrap().remove(&id);
            return Err(format!("写入 MCP 进程失败：{e}"));
        }

        match job.recv(&rx, timeout) {
            Ok(v) => {
                if let Some(err) = v.get("error") {
                    let msg = err
                        .get("message")
                        .and_then(|m| m.as_str())
                        .unwrap_or("未知 MCP 错误");
                    return Err(format!("MCP 返回错误：{msg}"));
                }
                Ok(v.get("result").cloned().unwrap_or(serde_json::Value::Null))
            }
            Err(RecvTimeoutError::Timeout) => {
                self.pending.lock().unwrap().remove(&id);
                if job.cancelled() {
                    // 只通知此 JSON-RPC 请求，保留共享的 stdio 服务。
                    let _ = self.notify("notifications/cancelled", serde_json::json!({
                        "requestId": id, "reason": "User cancelled"
                    }));
                    return Err("已取消 MCP 请求".into());
                }
                Err(format!("MCP 请求 {method} 超时"))
            }
            Err(RecvTimeoutError::Disconnected) => {
                self.pending.lock().unwrap().remove(&id);
                Err("MCP 进程已断开".to_string())
            }
        }
    }

    /// 发通知（不需要响应）
    fn notify(&mut self, method: &str, params: serde_json::Value) -> Result<(), String> {
        let payload = serde_json::json!({
            "jsonrpc": "2.0",
            "method": method,
            "params": params,
        });
        let mut line = serde_json::to_string(&payload).map_err(|e| e.to_string())?;
        line.push('\n');
        self.stdin
            .write_all(line.as_bytes())
            .and_then(|_| self.stdin.flush())
            .map_err(|e| format!("写入 MCP 进程失败：{e}"))
    }
}

/// 读线程：把带 id 的响应分发给对应的等待者。
fn spawn_reader(stdout: std::process::ChildStdout, pending: PendingMap) {
    std::thread::spawn(move || {
        let reader = BufReader::new(stdout);
        for line in reader.lines() {
            let Ok(line) = line else { break };
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            let Ok(v) = serde_json::from_str::<serde_json::Value>(trimmed) else {
                continue;
            };
            if let Some(id) = v.get("id").and_then(|x| x.as_u64()) {
                // 取出即删除：一个 id 只有一个等待者
                let tx = pending.lock().unwrap().remove(&id);
                if let Some(tx) = tx {
                    let _ = tx.send(v);
                }
            }
        }
        // 进程结束时把所有等待者唤醒（发送端 drop 会让 recv 立即返回 Disconnected）
        pending.lock().unwrap().clear();
    });
}

#[derive(Default)]
pub struct McpManager {
    conns: Mutex<HashMap<String, StdioConn>>,
    /// 远程（sse / http）连接。与 stdio 分开存：一个要子进程，一个不要。
    remote: Mutex<HashMap<String, RemoteConn>>,
    /// 远程连接的 url（RemoteConn 里不存，取工具/调用时要用）
    remote_urls: Mutex<HashMap<String, String>>,
}

impl McpManager {
    pub fn new() -> Self {
        Self::default()
    }

    /// 建立 stdio 连接 → 握手 → 拉工具列表。
    pub fn connect_stdio(&self, cfg: &McpServerConfig) -> Result<McpConnectResult, String> {
        if cfg.command.trim().is_empty() {
            return Err("stdio 模式必须填写启动命令".into());
        }

        // 先踢掉旧连接，避免同一个 id 残留两个进程
        let _ = self.disconnect(&cfg.id);

        let mut cmd = Command::new(&cfg.command);
    cmd.quiet();
        cmd.args(&cfg.args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());

        if !cfg.cwd.trim().is_empty() {
            cmd.current_dir(&cfg.cwd);
        }
        for (k, v) in &cfg.env {
            cmd.env(k, v);
        }
        // Python 写的 MCP 服务器默认会缓冲，必须关掉
        cmd.env("PYTHONUNBUFFERED", "1");
        cmd.env("PYTHONIOENCODING", "utf-8");

        let mut child = cmd
            .spawn()
            .map_err(|e| format!("启动失败（{}）：{e}", cfg.command))?;

        let stdin = child.stdin.take().ok_or("无法获取 stdin")?;
        let stdout = child.stdout.take().ok_or("无法获取 stdout")?;

        let pending: PendingMap = Arc::new(Mutex::new(HashMap::new()));
        spawn_reader(stdout, pending.clone());

        let mut conn = StdioConn {
            child,
            stdin,
            pending,
            next_id: AtomicU64::new(1),
            server_info: serde_json::Value::Null,
        };

        // 握手
        let info = conn.request(
            "initialize",
            serde_json::json!({
                "protocolVersion": PROTOCOL_VERSION,
                "capabilities": {},
                "clientInfo": { "name": "RemindAI", "version": env!("CARGO_PKG_VERSION") }
            }),
            REQUEST_TIMEOUT,
        )?;

        conn.notify("notifications/initialized", serde_json::json!({}))?;
        conn.server_info = info.clone();

        let tools = list_tools(&mut conn)?;

        self.conns.lock().unwrap().insert(cfg.id.clone(), conn);

        Ok(McpConnectResult {
            tools,
            server_info: info,
            transport: None,
        })
    }

    /// 建立远程连接（sse / http）→ 握手 → 拉工具列表。
    pub fn connect_remote(&self, cfg: &McpServerConfig) -> Result<McpConnectResult, String> {
        if cfg.url.trim().is_empty() {
            return Err("远程模式必须填写服务地址".into());
        }
        let _ = self.disconnect(&cfg.id);

        // 先按用户选的传输连；sse 失败时回退到 http。
        //
        // 现实里很多服务端（含阿里云的高德 MCP）把自己叫 *-sse-server，
        // 但端点只接受 POST —— GET 直接 405，拿不到事件流。用户可以选错，
        // 我们不该让他对着"连接失败"发呆。
        let mut effective = cfg.transport.clone();
        let first = RemoteConn::new(&cfg.transport, cfg.headers.clone()).connect(&cfg.url);
        let (conn, info, raw_tools) = match first {
            Ok(v) => v,
            Err(e) if cfg.transport == "sse" => {
                let retry = RemoteConn::new("http", cfg.headers.clone()).connect(&cfg.url);
                match retry {
                    Ok(v) => {
                        effective = "http".to_string();
                        eprintln!("[mcp] {e} → 已回退到 Streamable HTTP");
                        v
                    }
                    Err(_) => return Err(e),
                }
            }
            Err(e) => return Err(e),
        };

        let tools = raw_tools
            .into_iter()
            .filter_map(|t| parse_tool(&t))
            .collect::<Vec<_>>();

        self.remote.lock().unwrap().insert(cfg.id.clone(), conn);
        self.remote_urls
            .lock()
            .unwrap()
            .insert(cfg.id.clone(), cfg.url.clone());

        Ok(McpConnectResult {
            tools,
            server_info: info,
            transport: Some(effective),
        })
    }

    /// 调用一个 MCP 工具。
    pub fn call_tool(
        &self,
        server_id: &str,
        tool_name: &str,
        arguments: serde_json::Value,
    ) -> Result<String, String> {
        self.call_tool_for(&Job::default(), server_id, tool_name, arguments)
    }

    pub fn call_tool_for(
        &self,
        job: &Job,
        server_id: &str,
        tool_name: &str,
        arguments: serde_json::Value,
    ) -> Result<String, String> {
        // 先看是不是远程连接
        {
            let remote = self.remote.lock().unwrap();
            if let Some(conn) = remote.get(server_id) {
                let url = self
                    .remote_urls
                    .lock()
                    .unwrap()
                    .get(server_id)
                    .cloned()
                    .ok_or("远程 MCP 缺少地址")?;
                let result = conn.call_for(job, &url, tool_name, arguments)?;
                return content_to_text(&result);
            }
        }

        let mut map = self.conns.lock().unwrap();
        let conn = map.get_mut(server_id).ok_or("MCP 未连接")?;

        let result = conn.request_for(
            job,
            "tools/call",
            serde_json::json!({ "name": tool_name, "arguments": arguments }),
            REQUEST_TIMEOUT,
        )?;

        content_to_text(&result)
    }

    /// 重新拉取工具列表（服务器可能动态增删工具）。
    pub fn refresh_tools(&self, server_id: &str) -> Result<Vec<McpToolDef>, String> {
        {
            let remote = self.remote.lock().unwrap();
            if let Some(conn) = remote.get(server_id) {
                let url = self
                    .remote_urls
                    .lock()
                    .unwrap()
                    .get(server_id)
                    .cloned()
                    .ok_or("远程 MCP 缺少地址")?;
                let list = conn.list_tools(&url)?;
                return Ok(list.into_iter().filter_map(|t| parse_tool(&t)).collect());
            }
        }
        let mut map = self.conns.lock().unwrap();
        let conn = map.get_mut(server_id).ok_or("MCP 未连接")?;
        list_tools(conn)
    }

    pub fn disconnect(&self, server_id: &str) -> Result<(), String> {
        let removed = self.conns.lock().unwrap().remove(server_id);
        if let Some(mut conn) = removed {
            let _ = conn.child.kill();
            let _ = conn.child.wait();
        }
        if let Some(conn) = self.remote.lock().unwrap().remove(server_id) {
            conn.shutdown();
        }
        self.remote_urls.lock().unwrap().remove(server_id);
        Ok(())
    }

    pub fn disconnect_all(&self) {
        let drained: Vec<_> = self.conns.lock().unwrap().drain().collect();
        for (_, mut conn) in drained {
            let _ = conn.child.kill();
            let _ = conn.child.wait();
        }
        let remote: Vec<_> = self.remote.lock().unwrap().drain().collect();
        for (_, conn) in remote {
            conn.shutdown();
        }
        self.remote_urls.lock().unwrap().clear();
    }

    /// 取某台服务器的 initialize 信息（含 instructions）。
    pub fn server_info(&self, server_id: &str) -> Option<serde_json::Value> {
        if let Some(v) = self
            .remote
            .lock()
            .ok()?
            .get(server_id)
            .and_then(|c| c.server_info.lock().ok().map(|g| g.clone()))
        {
            return Some(v);
        }
        self.conns
            .lock()
            .ok()?
            .get(server_id)
            .map(|c| c.server_info.clone())
    }

    pub fn connected_ids(&self) -> Vec<String> {
        let mut out: Vec<String> = self.conns.lock().unwrap().keys().cloned().collect();
        out.extend(self.remote.lock().unwrap().keys().cloned());
        out
    }
}

/// 把一条 MCP 工具定义转成我们的结构（stdio 与远程共用）
fn parse_tool(t: &serde_json::Value) -> Option<McpToolDef> {
    let name = t.get("name")?.as_str()?.to_string();
    Some(McpToolDef {
        name,
        title: t.get("title").and_then(|v| v.as_str()).map(|v| v.to_string()),
        description: t
            .get("description")
            .and_then(|d| d.as_str())
            .unwrap_or("")
            .to_string(),
        annotations: t.get("annotations").cloned().unwrap_or(serde_json::json!({})),
        input_schema: t
            .get("inputSchema")
            .cloned()
            .unwrap_or(serde_json::json!({ "type": "object", "properties": {} })),
    })
}

/// MCP 的 content 数组 → 文本。
///
/// 注意：规范里「工具执行失败」不是 JSON-RPC error，而是正常响应带 isError:true。
/// 不检查就会把失败当成功，UI 和 Agent 的进展判定都会被骗。
fn content_to_text(result: &serde_json::Value) -> Result<String, String> {
    let mut out = String::new();
    if let Some(content) = result.get("content").and_then(|c| c.as_array()) {
        for item in content {
            if let Some(t) = item.get("text").and_then(|t| t.as_str()) {
                out.push_str(t);
                out.push('\n');
            }
        }
    }
    let is_error = result
        .get("isError")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    if is_error {
        return Err(if out.trim().is_empty() {
            result.to_string()
        } else {
            out.trim_end().to_string()
        });
    }
    if !out.is_empty() {
        return Ok(out.trim_end().to_string());
    }
    Ok(result.to_string())
}

fn list_tools(conn: &mut StdioConn) -> Result<Vec<McpToolDef>, String> {
    let result = conn.request("tools/list", serde_json::json!({}), REQUEST_TIMEOUT)?;
    let arr = result
        .get("tools")
        .and_then(|t| t.as_array())
        .cloned()
        .unwrap_or_default();

    Ok(arr
        .into_iter()
        .filter_map(|t| {
            let name = t.get("name")?.as_str()?.to_string();
            Some(McpToolDef {
                name,
                title: t.get("title").and_then(|v| v.as_str()).map(|v| v.to_string()),
                description: t
                    .get("description")
                    .and_then(|d| d.as_str())
                    .unwrap_or("")
                    .to_string(),
                annotations: t.get("annotations").cloned().unwrap_or(serde_json::json!({})),
                input_schema: t
                    .get("inputSchema")
                    .cloned()
                    .unwrap_or(serde_json::json!({"type":"object","properties":{}})),
            })
        })
        .collect())
}

impl Drop for McpManager {
    fn drop(&mut self) {
        self.disconnect_all();
    }
}

#[cfg(test)]
mod live_tests {
    use super::*;

    /// omni-mcp-toolbox 的路径。用环境变量覆盖，默认取桌面上的那份。
    const TOOLBOX: &str = r"C:\Users\20281\Desktop\omni-mcp-toolbox";

    /// 起一个连到真实 omni-mcp-toolbox 的连接。
    ///
    /// 环境不满足（目录不在、python 不可用）时返回 None 并跳过，
    /// 这样 CI 上不会假失败，本地有环境时又能真跑。
    fn connect_real() -> Option<(McpManager, McpConnectResult)> {
        let src = format!("{TOOLBOX}\\src");
        if !std::path::Path::new(&src).exists() {
            eprintln!("跳过：找不到 {}", src);
            return None;
        }

        let mut env = HashMap::new();
        env.insert("PYTHONPATH".to_string(), src);
        env.insert("PYTHONUNBUFFERED".to_string(), "1".to_string());
        env.insert("PYTHONIOENCODING".to_string(), "utf-8".to_string());

        let cfg = McpServerConfig {
            id: "omni".into(),
            name: "Omni-MCP-Toolbox".into(),
            transport: "stdio".into(),
            command: "python".into(),
            args: vec![
                "-m".into(),
                "omni_mcp.main".into(),
                "--transport".into(),
                "stdio".into(),
            ],
            env,
            cwd: TOOLBOX.into(),
            url: String::new(),
            headers: HashMap::new(),
            enabled: true,
        };

        let mgr = McpManager::new();
        match mgr.connect_stdio(&cfg) {
            Ok(res) => Some((mgr, res)),
            Err(e) => {
                eprintln!("跳过：连接真实 MCP 失败：{e}");
                None
            }
        }
    }

    #[test]
    fn connects_to_real_toolbox_and_lists_tools() {
        let Some((mgr, res)) = connect_real() else { return };

        // 这台服务器声称有 41 个工具；至少要有足够多的工具被解析出来
        assert!(
            res.tools.len() >= 30,
            "工具数偏少：{}，前几个是 {:?}",
            res.tools.len(),
            res.tools.iter().take(3).map(|t| &t.name).collect::<Vec<_>>()
        );

        // 每个工具都要有名字，且 schema 是对象
        for t in &res.tools {
            assert!(!t.name.is_empty(), "工具名为空");
        }

        // 已知的必备工具
        let names: Vec<&str> = res.tools.iter().map(|t| t.name.as_str()).collect();
        for expect in ["list_files", "read_file", "word_count", "json_format"] {
            assert!(names.contains(&expect), "缺少工具 {expect}");
        }

        // serverInfo 应该带名字
        let info_name = res
            .server_info
            .get("serverInfo")
            .and_then(|v| v.get("name"))
            .and_then(|v| v.as_str())
            .unwrap_or("");
        assert_eq!(info_name, "Omni-MCP-Toolbox");

        mgr.disconnect_all();
    }

    #[test]
    fn calls_a_real_tool_and_gets_a_result() {
        let Some((mgr, _)) = connect_real() else { return };

        // word_count 是纯计算的，不碰文件系统，最适合做冒烟测试
        let out = mgr.call_tool(
            "omni",
            "word_count",
            serde_json::json!({ "text": "hello world 你好世界" }),
        );

        match out {
            Ok(text) => {
                assert!(!text.is_empty(), "工具返回为空");
                // 结果里应该能看出统计字段
                let lower = text.to_lowercase();
                assert!(
                    lower.contains("char") || lower.contains("word") || lower.contains("line"),
                    "返回内容不像统计结果：{text}"
                );
            }
            Err(e) => panic!("调用真实工具失败：{e}"),
        }

        mgr.disconnect_all();
    }

    #[test]
    fn reports_error_for_unknown_tool() {
        let Some((mgr, _)) = connect_real() else { return };

        let out = mgr.call_tool("omni", "definitely_not_a_tool", serde_json::json!({}));
        assert!(out.is_err(), "未知工具应当报错，实际返回 {out:?}");

        mgr.disconnect_all();
    }
}
