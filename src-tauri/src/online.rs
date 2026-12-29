//! 在线访问：让浏览器远程使用这个 Agent。
//!
//! V1 是 WebSocket + 内嵌 SPA，浏览器上能完整对话。
//!
//! V2 的关键设计：**Agent 逻辑只在前端一份**。
//! 所以 Rust 的在线服务不做 LLM 调用，而是：
//!   浏览器 → WS → Rust → Tauri 事件 → 前端跑 AgentLoop → online_push 命令 → Rust → WS → 浏览器
//!
//! 为什么不把 Agent 循环在 Rust 里再实现一遍：那会变成两套需要同步维护的逻辑，
//! 而且浏览器端就永远享受不到工具、记忆、技能的完整能力。
//! 走事件桥虽然多一跳，但浏览器拿到的是**和桌面端完全一样**的 Agent。

use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, AtomicU16, Ordering};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::{AppHandle, Emitter};
use tungstenite::{accept, Message};

pub const DEFAULT_PORT: u16 = 2002;

/// 单次请求的等待上限：Agent 跑长任务可能几分钟
const REQUEST_TIMEOUT: Duration = Duration::from_secs(20 * 60);

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct OnlineConfig {
    pub enabled: bool,
    pub port: u16,
    pub token: String,
    /// 访问白名单。空 = 不限制（仅靠令牌）。
    #[serde(default)]
    pub allowlist: Vec<OnlineVisitor>,
    /// 本机（127.0.0.1 / ::1）访问是否免令牌。
    ///
    /// 默认关。开着意味着这台机器上**任何网页**都能连 ws://127.0.0.1:端口
    /// 驱动这个 Agent —— WebSocket 不受同源策略限制，一个恶意页面就能做到。
    #[serde(default)]
    pub local_no_token: bool,
}

/// 白名单条目：一个被允许访问的访客。
///
/// 按 IP 识别，而不是按令牌 —— 令牌是共享的，
/// 想单独禁掉某个人只能靠 IP。
#[derive(Serialize, Deserialize, Clone, Debug, Default)]
pub struct OnlineVisitor {
    pub ip: String,
    #[serde(default)]
    pub nickname: String,
    /// 是否允许这台访客使用 MCP 工具
    #[serde(default)]
    pub allow_mcp: bool,
    /// 是否允许使用技能
    #[serde(default)]
    pub allow_skills: bool,
    /// 允许使用的模型卡；空 = 跟随默认
    #[serde(default)]
    pub model_ids: Vec<String>,
    /// 这个 IP 专属的访问令牌。
    ///
    /// 之前只有一枚全局令牌：所有人都一样，泄了就全泄，也没法单独吊销某个人。
    /// 现在一个 IP 一枚，删掉/轮换某条就是吊销那一个人。
    #[serde(default)]
    pub token: String,
    /// 单独拉闸：只停这个人，不影响别人
    #[serde(default)]
    pub paused: bool,
    /// 只读沙盒：默认开。访客只能读，不能写/删沙盒里的文件
    #[serde(default = "default_true")]
    pub read_only: bool,
}

fn default_true() -> bool {
    true
}

/// 访客在本次会话里被允许做的事。
#[derive(Serialize, Clone, Debug)]
pub struct VisitorPolicy {
    pub ip: String,
    pub allow_mcp: bool,
    pub allow_skills: bool,
    pub read_only: bool,
}

impl Default for VisitorPolicy {
    fn default() -> Self {
        Self {
            ip: String::new(),
            allow_mcp: false,
            allow_skills: false,
            read_only: true,
        }
    }
}

/// 用「IP + 令牌」认出访客。
///
/// 规则：
///   1. 白名单里有这个 IP → 必须带**它自己的**令牌；被单独拉闸就拒
///   2. 白名单为空（不限 IP）→ 用全局令牌；策略按最严格的默认值
///   3. 白名单非空但没这个 IP → 拒
///
/// 返回策略：调用方据此决定给访客多大权限。
fn is_loopback_ip(ip: &str) -> bool {
    ip == "::1" || ip == "0:0:0:0:0:0:0:1" || ip.starts_with("127.")
}

fn resolve_visitor(
    allowlist: &[OnlineVisitor],
    global_token: &str,
    ip: &str,
    token: &str,
    local_no_token: bool,
) -> Result<VisitorPolicy, String> {
    if let Some(v) = allowlist.iter().find(|v| v.ip.trim() == ip) {
        if v.paused {
            return Err("这台设备已被暂停访问".into());
        }
        if v.token.trim().is_empty() {
            return Err("这个 IP 还没有分配令牌，请在桌面端「在线服务」里生成".into());
        }
        if token != v.token.trim() {
            return Err("invalid token".into());
        }
        return Ok(VisitorPolicy {
            ip: v.ip.clone(),
            allow_mcp: v.allow_mcp,
            allow_skills: v.allow_skills,
            read_only: v.read_only,
        });
    }

    // 本机免令牌：只在显式打开、且确实来自回环地址时生效。
    // 白名单里若有这台机的条目，仍然按条目里的权限走（拉闸也照样生效）。
    if local_no_token && is_loopback_ip(ip) {
        return Ok(VisitorPolicy {
            ip: ip.to_string(),
            ..Default::default()
        });
    }

    if allowlist.is_empty() {
        if token != global_token {
            return Err("invalid token".into());
        }
        return Ok(VisitorPolicy {
            ip: ip.to_string(),
            ..Default::default()
        });
    }

    Err("这个 IP 不在允许列表内".into())
}

/// 当前在线的人
#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct OnlineUser {
    pub id: String,
    pub ip: String,
    pub nickname: String,
    /// 连接时刻（毫秒时间戳）
    pub connected_at: u64,
    /// 已经提过多少条消息
    pub messages: u64,
    /// 是否正在跑 Agent
    pub busy: bool,
}

impl Default for OnlineConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            port: DEFAULT_PORT,
            token: String::new(),
            allowlist: Vec::new(),
            local_no_token: false,
        }
    }
}

#[derive(Serialize, Clone, Debug)]
pub struct OnlineStatus {
    pub running: bool,
    pub port: u16,
    /// 是否已「拉闸」——停止接受新连接
    pub paused: bool,
    /// 当前在线人数
    pub users: usize,
}

/// 前端通过 `online_push` 回推的事件
#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum OnlinePush {
    Token { text: String },
    Reasoning { text: String },
    ToolStart {
        call_id: String,
        name: String,
        args: serde_json::Value,
    },
    ToolResult {
        call_id: String,
        name: String,
        ok: bool,
        result: String,
    },
    Done {
        text: String,
        #[serde(default)]
        reason: String,
    },
    Error { message: String },
}

/// 前端收到的事件载荷
#[derive(Serialize, Clone, Debug)]
pub struct OnlineChatRequest {
    pub request_id: String,
    pub text: String,
    /// 浏览器上传的附件（文件名 + 文本内容）
    pub attachments: Vec<OnlineAttachment>,
    /// 这个访客的专属沙盒目录（绝对路径）。
    ///
    /// **绝不能用宿主的工作区**：之前访客直接跑在用户自己的项目目录上，
    /// 一个远程浏览器就能读改真实文件，即使是本机测试也不该这样。
    pub sandbox: String,
    /// 这个访客被允许的能力
    pub policy: VisitorPolicy,
    /// 浏览器选中的模型（模型卡的 modelId）；空 = 用默认卡
    pub model: String,
    /// 访客自带模型的情况下，这里给出它的端点与密钥
    pub self_model: Option<VisitorModel>,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct OnlineAttachment {
    pub name: String,
    pub content: String,
}

pub struct OnlineServer {
    running: Arc<AtomicBool>,
    bound_port: Arc<AtomicU16>,
    shutdown: Arc<AtomicBool>,
    http_port: Arc<AtomicU16>,
    /// requestId → 前端回推通道
    channels: Arc<Mutex<HashMap<String, Sender<OnlinePush>>>>,
    /// 用来向前端发事件的 AppHandle
    app: Arc<Mutex<Option<AppHandle>>>,
    /// 在线用户表
    users: Arc<Mutex<Vec<OnlineUser>>>,
    /// 被踢掉的连接 id —— WS 循环每轮检查
    kicked: Arc<Mutex<std::collections::HashSet<String>>>,
    /// IP 白名单，空 = 不限制
    allowlist: Arc<Mutex<Vec<OnlineVisitor>>>,
    /// 拉闸开关
    paused: Arc<AtomicBool>,
}

/// 各个连接共享的运行时状态。
/// 打包成一个结构体，避免每个函数带七八个 Arc 参数。
/// `/api/*` 用的只读上下文。
///
/// 这几个端点服务于浏览器页面：列模型、预览沙盒里的文件。
/// 它们不需要 WS 通道，但同样要按令牌认人、按 IP 限定沙盒。
/// 访客自己带进来的模型卡。
///
/// **不落盘。** 早先版本把它存成 `<数据根>/online-visitors/...json`，
/// 于是访客的 API Key 以明文躺在宿主的磁盘上 —— 别人凭什么要我相信我
/// 不备份、不翻看？现在只随这条请求内存传递，用完即弃；
/// 页面把它存在访客自己的 localStorage 里。
#[derive(Serialize, Deserialize, Clone, Debug, Default)]
pub struct VisitorModel {
    pub id: String,
    #[serde(default)]
    pub name: String,
    /// 真正发给上游的模型名
    pub model_id: String,
    pub base_url: String,
    pub api_key: String,
    #[serde(default)]
    pub protocol: String,
}

/// 旧版本存过访客模型卡，这里只用于清理残留。
fn legacy_visitor_models_file(root: &std::path::Path, ip: &str) -> std::path::PathBuf {
    let safe: String = ip
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '.' || c == '-' { c } else { '_' })
        .collect();
    root.join("online-visitor-models").join(format!("{safe}.json"))
}

/// 清掉这个访客在宿主上留下的一切：沙盒目录 + 旧版模型卡文件。
///
/// 页面上有「清除我的数据」按钮，访客自己就能要求删除，
/// 不用来求管理员。
fn purge_visitor_data(sandbox_root: &std::path::Path, ip: &str) -> Result<(), String> {
    let safe: String = ip
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '.' || c == '-' { c } else { '_' })
        .collect();
    let dir = sandbox_root.join(&safe);
    if dir.is_dir() {
        std::fs::remove_dir_all(&dir).map_err(|e| format!("删除沙盒失败：{e}"))?;
    }
    let legacy = legacy_visitor_models_file(sandbox_root, ip);
    if legacy.is_file() {
        let _ = std::fs::remove_file(&legacy);
    }
    Ok(())
}

/// 检查访客给的 base_url 会不会变成「用宿主的网络去探内网」。
///
/// 访客填一个 `http://192.168.1.1:80` 或 `http://127.0.0.1:6379`，
/// 请求是由**桌面端**发出的 —— 等于让远程的人借你的机器扫内网。
/// 这里只放行公网 https 主机：不接受 IP 字面量里的私网段、
/// 不接受 localhost、不接受没有点的主机名。
fn safe_public_url(raw: &str) -> Result<(), String> {
    let url = raw.trim();
    let lower = url.to_lowercase();
    if lower.starts_with("https://") {
        // 好
    } else if lower.starts_with("http://") {
        // 允许 http，但下面一样要过主机检查（自建网关常常没证书）
    } else {
        return Err("地址必须以 http:// 或 https:// 开头".into());
    }

    let after = &url[url.find("//").map(|i| i + 2).unwrap_or(0)..];
    let host_port = after.split('/').next().unwrap_or("");
    let host = host_port.split(':').next().unwrap_or("").to_lowercase();

    if host.is_empty() {
        return Err("地址里没有主机名".into());
    }
    if host == "localhost" || host.ends_with(".localhost") || host == "0.0.0.0" {
        return Err("不允许指向本机".into());
    }

    // IP 字面量：拒绝回环、私网、链路本地
    let parts: Vec<&str> = host.split('.').collect();
    if parts.len() == 4 && parts.iter().all(|p| p.parse::<u8>().is_ok()) {
        let o: Vec<u8> = parts.iter().map(|p| p.parse().unwrap()).collect();
        let private = o[0] == 127
            || o[0] == 10
            || (o[0] == 172 && (16..=31).contains(&o[1]))
            || (o[0] == 192 && o[1] == 168)
            || (o[0] == 169 && o[1] == 254)
            || (o[0] == 198 && (o[1] == 18 || o[1] == 19));
        if private {
            return Err("不允许指向内网地址：这会借我的网络去访问你的内网".into());
        }
    } else {
        // 主机名必须像域名，避免 `intranet` 这种内网别名
        if !host.contains('.') {
            return Err("请填写完整域名（如 https://api.example.com）".into());
        }
    }
    Ok(())
}

#[derive(Clone)]
struct ApiCtx {
    allowlist: Arc<Mutex<Vec<OnlineVisitor>>>,
    global_token: String,
    local_no_token: bool,
    sandbox_root: std::path::PathBuf,
    cards_path: Option<std::path::PathBuf>,
}

#[derive(Clone)]
struct Shared {
    channels: Arc<Mutex<HashMap<String, Sender<OnlinePush>>>>,
    app: Arc<Mutex<Option<AppHandle>>>,
    users: Arc<Mutex<Vec<OnlineUser>>>,
    kicked: Arc<Mutex<std::collections::HashSet<String>>>,
    allowlist: Arc<Mutex<Vec<OnlineVisitor>>>,
    paused: Arc<AtomicBool>,
}

impl Default for OnlineServer {
    fn default() -> Self {
        Self::new()
    }
}

impl OnlineServer {
    pub fn new() -> Self {
        Self {
            running: Arc::new(AtomicBool::new(false)),
            bound_port: Arc::new(AtomicU16::new(0)),
            shutdown: Arc::new(AtomicBool::new(false)),
            http_port: Arc::new(AtomicU16::new(0)),
            channels: Arc::new(Mutex::new(HashMap::new())),
            app: Arc::new(Mutex::new(None)),
            users: Arc::new(Mutex::new(Vec::new())),
            kicked: Arc::new(Mutex::new(std::collections::HashSet::new())),
            allowlist: Arc::new(Mutex::new(Vec::new())),
            paused: Arc::new(AtomicBool::new(false)),
        }
    }

    pub fn status(&self) -> OnlineStatus {
        OnlineStatus {
            running: self.running.load(Ordering::SeqCst),
            port: self.bound_port.load(Ordering::SeqCst),
            paused: self.paused.load(Ordering::SeqCst),
            users: self.users.lock().map(|u| u.len()).unwrap_or(0),
        }
    }

    pub fn users(&self) -> Vec<OnlineUser> {
        self.users.lock().map(|u| u.clone()).unwrap_or_default()
    }

    pub fn set_paused(&self, paused: bool) {
        self.paused.store(paused, Ordering::SeqCst);
    }

    pub fn kick(&self, id: &str) -> bool {
        if let Ok(mut u) = self.users.lock() {
            u.retain(|x| x.id != id);
        }
        match self.kicked.lock() {
            Ok(mut k) => {
                k.insert(id.to_string());
                true
            }
            Err(_) => false,
        }
    }

    /// 判断某个 IP 是否被允许。白名单为空 = 全部放行。
    pub fn ip_allowed(&self, ip: &str) -> bool {
        let a = match self.allowlist.lock() {
            Ok(a) => a,
            Err(_) => return true,
        };
        if a.is_empty() {
            return true;
        }
        a.iter().any(|v| v.ip.trim() == ip)
    }

    pub fn set_allowlist(&self, list: Vec<OnlineVisitor>) {
        if let Ok(mut a) = self.allowlist.lock() {
            *a = list;
        }
    }

    /// 前端回推一个事件；找不到对应的请求就忽略（可能已经断开）
    pub fn push(&self, request_id: &str, event: OnlinePush) -> bool {
        let ch = self.channels.lock().unwrap();
        if let Some(tx) = ch.get(request_id) {
            let _ = tx.send(event);
            true
        } else {
            false
        }
    }

    pub fn stop(&mut self) {
        self.shutdown.store(true, Ordering::SeqCst);
        self.running.store(false, Ordering::SeqCst);
        self.bound_port.store(0, Ordering::SeqCst);
        let port = self.http_port.swap(0, Ordering::SeqCst);
        if port != 0 {
            let _ = TcpStream::connect(("127.0.0.1", port));
        }
    }

    /// 启动服务。pp 为 None 时只提供 HTTP 静态资源（测试用），WS 对话会因为拿不到前端而报错。
    pub fn start(
        &mut self,
        cfg: OnlineConfig,
        app: Option<AppHandle>,
        sandbox_root: std::path::PathBuf,
        cards_path: Option<std::path::PathBuf>,
    ) -> Result<OnlineStatus, String> {
        // 白名单模式下每个 IP 有自己的令牌，全局令牌可以不填；
        // 只有「不限 IP」的兜底模式才必须有全局令牌。
        if cfg.token.trim().is_empty() && cfg.allowlist.is_empty() {
            return Err("必须设置访问令牌才能启动在线服务".into());
        }
        if let Err(e) = std::fs::create_dir_all(&sandbox_root) {
            return Err(format!("创建访客沙盒目录失败：{e}"));
        }
        if cfg.port < 1024 {
            return Err("端口必须 ≥ 1024".into());
        }

        self.stop();
        std::thread::sleep(Duration::from_millis(120));

        let addr = format!("0.0.0.0:{}", cfg.port);
        let listener = TcpListener::bind(&addr).map_err(|e| format!("监听 {addr} 失败：{e}"))?;

        let bound = listener.local_addr().map(|a| a.port()).unwrap_or(cfg.port);
        self.bound_port.store(bound, Ordering::SeqCst);
        self.http_port.store(bound, Ordering::SeqCst);
        self.shutdown.store(false, Ordering::SeqCst);
        self.running.store(true, Ordering::SeqCst);

        *self.app.lock().unwrap() = app;

        let running = self.running.clone();
        let shutdown = self.shutdown.clone();
        let channels = self.channels.clone();
        let app_slot = self.app.clone();
        let users = self.users.clone();
        let kicked = self.kicked.clone();
        let allowlist = self.allowlist.clone();
        let paused = self.paused.clone();
        let token = cfg.token.clone();
        let sandbox_root = std::sync::Arc::new(sandbox_root);
        let api_ctx = ApiCtx {
            allowlist: self.allowlist.clone(),
            global_token: cfg.token.clone(),
            local_no_token: cfg.local_no_token,
            sandbox_root: sandbox_root.as_ref().clone(),
            cards_path: cards_path.clone(),
        };

        // 启动时把配置里的白名单灌进去。
        //
        // 只在配置里确实有内容时才覆盖：白名单也可能刚刚由
        // `online_set_allowlist` 推到内存里（用户改了卡片但还没重新保存配置），
        // 用空列表盖掉会让所有人的令牌突然失效。
        if !cfg.allowlist.is_empty() {
            if let Ok(mut a) = self.allowlist.lock() {
                *a = cfg.allowlist.clone();
            }
        }

        std::thread::spawn(move || {
            for stream in listener.incoming() {
                if shutdown.load(Ordering::SeqCst) || !running.load(Ordering::SeqCst) {
                    break;
                }
                let Ok(stream) = stream else { continue };
                let channels = channels.clone();
                let app_slot = app_slot.clone();
                let token = token.clone();
                let users = users.clone();
                let kicked = kicked.clone();
                let allowlist = allowlist.clone();
                let paused = paused.clone();
                let sandbox_root = sandbox_root.clone();
                let api_ctx = api_ctx.clone();
                std::thread::spawn(move || {
                    let peer_ip = stream
                    .peer_addr()
                    .map(|a| a.ip().to_string())
                    .unwrap_or_default();
                let this_paused = paused.load(Ordering::SeqCst);
                let shared = Shared {
                    channels: channels.clone(),
                    app: app_slot.clone(),
                    users: users.clone(),
                    kicked: kicked.clone(),
                    allowlist: allowlist.clone(),
                    paused: paused.clone(),
                };
                let _ = handle_conn(
                    stream,
                    &token,
                    shared,
                    this_paused,
                    peer_ip,
                    sandbox_root.as_path(),
                    &api_ctx,
                );
                });
            }
        });

        Ok(self.status())
    }
}

/// 已读字节 + 底层流。tungstenite 要自己读握手，所以得把读过的手还给 `。
struct PrefixedStream {
    prefix: Vec<u8>,
    pos: usize,
    inner: TcpStream,
}

impl Read for PrefixedStream {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        if self.pos < self.prefix.len() {
            let n = (self.prefix.len() - self.pos).min(buf.len());
            buf[..n].copy_from_slice(&self.prefix[self.pos..self.pos + n]);
            self.pos += n;
            return Ok(n);
        }
        self.inner.read(buf)
    }
}

impl Write for PrefixedStream {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        self.inner.write(buf)
    }
    fn flush(&mut self) -> std::io::Result<()> {
        self.inner.flush()
    }
}

fn handle_conn(
    mut stream: TcpStream,
    token: &str,
    shared: Shared,
    paused: bool,
    peer_ip: String,
    sandbox_root: &std::path::Path,
    api_ctx: &ApiCtx,
) -> std::io::Result<()> {
    // 拉闸：停止接受新连接，但不影响已经在线的人
    if paused {
        let body = "服务暂时停止接受新连接";
        let resp = format!(
            "HTTP/1.1 503 Service Unavailable\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            body.as_bytes().len(),
            body
        );
        let _ = stream.write_all(resp.as_bytes());
        let _ = stream.flush();
        return Ok(());
    }

        // 读超时用于发现死连接。之前是 30 秒 —— 用户去读个文件、切个标签页
    // 回来就发现「已断开」。现在放宽到 2 分钟，页面侧还会每 20 秒发心跳。
    stream.set_read_timeout(Some(Duration::from_secs(120)))?;

    let mut buf = vec![0u8; 16 * 1024];
    let n = stream.read(&mut buf)?;
    if n == 0 {
        return Ok(());
    }
    buf.truncate(n);
    let head = String::from_utf8_lossy(&buf).to_string();

    let first_line = head.lines().next().unwrap_or("");
    let path = first_line.split_whitespace().nth(1).unwrap_or("/");
    let is_ws = head.to_ascii_lowercase().contains("upgrade: websocket");

    if is_ws {
        let prefixed = PrefixedStream {
            prefix: buf,
            pos: 0,
            inner: stream,
        };
        return handle_ws(prefixed, path, token, shared, peer_ip, sandbox_root, api_ctx);
    }

    // 页面要用的数据端点：列模型、预览沙盒文件
    if path.starts_with("/api/") {
        return serve_api(&mut stream, path, api_ctx, &peer_ip);
    }

    serve_http(&mut stream, path)
}

/// 解析 `a=1&b=2` 形式的查询串（只做 URL 解码，不引第三方库）
fn query_param(query: &str, key: &str) -> Option<String> {
    for pair in query.split('&') {
        let mut it = pair.splitn(2, '=');
        let k = it.next().unwrap_or("");
        if k != key {
            continue;
        }
        let raw = it.next().unwrap_or("");
        let mut out = String::new();
        let bytes = raw.as_bytes();
        let mut i = 0;
        while i < bytes.len() {
            match bytes[i] {
                b'%' if i + 2 < bytes.len() => {
                    let hex = &raw[i + 1..i + 3];
                    match u8::from_str_radix(hex, 16) {
                        Ok(v) => {
                            out.push(v as char);
                            i += 3;
                        }
                        Err(_) => {
                            out.push('%');
                            i += 1;
                        }
                    }
                }
                b'+' => {
                    out.push(' ');
                    i += 1;
                }
                b => {
                    out.push(b as char);
                    i += 1;
                }
            }
        }
        // 上面的逐字节处理会把 UTF-8 拆坏，改用原始字节重组
        let decoded = percent_decode(raw);
        let _ = out;
        return Some(decoded);
    }
    None
}

/// URL 百分号解码（按字节还原，UTF-8 安全）
fn percent_decode(raw: &str) -> String {
    let bytes = raw.as_bytes();
    let mut out: Vec<u8> = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'%' if i + 2 < bytes.len() => {
                match u8::from_str_radix(&raw[i + 1..i + 3], 16) {
                    Ok(v) => {
                        out.push(v);
                        i += 3;
                    }
                    Err(_) => {
                        out.push(b'%');
                        i += 1;
                    }
                }
            }
            b'+' => {
                out.push(b' ');
                i += 1;
            }
            b => {
                out.push(b);
                i += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).to_string()
}

/// 从各家的「模型列表」响应里抠出 id 与显示名。
///
/// 三种形状都要认：OpenAI 的 `{data:[{id}]}`、Anthropic 的 `{data:[{id,display_name}]}`、
/// 以及某些中转站直接返回数组。解析放这里而不是页面里，方便测。
fn parse_model_ids(body: &str) -> Vec<(String, String)> {
    let v: serde_json::Value = match serde_json::from_str(body) {
        Ok(v) => v,
        Err(_) => return Vec::new(),
    };

    let arr = if let Some(a) = v.as_array() {
        a.clone()
    } else if let Some(a) = v.get("data").and_then(|x| x.as_array()) {
        a.clone()
    } else if let Some(a) = v.get("models").and_then(|x| x.as_array()) {
        a.clone()
    } else {
        return Vec::new();
    };

    let mut out: Vec<(String, String)> = Vec::new();
    for item in arr {
        // 有的返回字符串数组
        if let Some(s) = item.as_str() {
            if !s.trim().is_empty() && !out.iter().any(|(id, _)| id == s) {
                out.push((s.to_string(), s.to_string()));
            }
            continue;
        }
        let id = item
            .get("id")
            .and_then(|x| x.as_str())
            .or_else(|| item.get("name").and_then(|x| x.as_str()))
            .or_else(|| item.get("model").and_then(|x| x.as_str()));
        let Some(id) = id else { continue };
        // Anthropic 的 name 形如 "models/xxx"，去掉前缀
        let id = id.trim_start_matches("models/").to_string();
        if id.is_empty() || out.iter().any(|(x, _)| x == &id) {
            continue;
        }
        let name = item
            .get("display_name")
            .or_else(|| item.get("displayName"))
            .and_then(|x| x.as_str())
            .unwrap_or(&id)
            .to_string();
        out.push((id, name));
    }
    out
}

fn http_json(stream: &mut TcpStream, code: u32, body: &serde_json::Value) {
    let text = serde_json::to_string(body).unwrap_or_else(|_| "{}".into());
    let reason = match code {
        200 => "OK",
        401 => "Unauthorized",
        403 => "Forbidden",
        404 => "Not Found",
        _ => "Error",
    };
    let resp = format!(
        "HTTP/1.1 {code} {reason}\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: {}\r\nCache-Control: no-cache\r\nConnection: close\r\n\r\n{}",
        text.len(),
        text
    );
    let _ = stream.write_all(resp.as_bytes());
    let _ = stream.flush();
}

/// 处理 `/api/models` 与 `/api/file`。
fn serve_api(
    stream: &mut TcpStream,
    path: &str,
    ctx: &ApiCtx,
    peer_ip: &str,
) -> std::io::Result<()> {
    let (route, query) = match path.split_once('?') {
        Some((r, q)) => (r, q),
        None => (path, ""),
    };

    // 令牌既接受 ?token= 也接受 Authorization 头（这里只解析查询串，
    // 页面是 fetch 发起的，用查询串最省事）
    let token = query_param(query, "token").unwrap_or_default();
    let list = ctx.allowlist.lock().map(|x| x.clone()).unwrap_or_default();

    let policy = match resolve_visitor(
        &list,
        &ctx.global_token,
        peer_ip,
        &token,
        ctx.local_no_token,
    ) {
        Ok(p) => p,
        Err(msg) => {
            http_json(stream, 401, &serde_json::json!({"error": msg}));
            return Ok(());
        }
    };

    match route {
        "/api/models" => {
            let cards = ctx
                .cards_path
                .as_ref()
                .map(|p| crate::api_server::load_cards(p))
                .unwrap_or_default();

            // 访客被指定的模型；空 = 全部可见
            let entry = list.iter().find(|v| v.ip.trim() == peer_ip);
            let allowed = entry.map(|v| v.model_ids.clone()).unwrap_or_default();

            let items: Vec<serde_json::Value> = cards
                .iter()
                .filter(|c| allowed.is_empty() || allowed.iter().any(|m| m == &c.model_id))
                .map(|c| {
                    serde_json::json!({
                        "id": c.model_id,
                        "name": c.name,
                        "source": "host",
                    })
                })
                .collect();

            // 自带模型只在访客页面的下拉里出现（存在他的浏览器里），
            // 宿主不再保存、也不再回吐 —— 那意味着磁盘上会留下别人的密钥。


            http_json(
                stream,
                200,
                &serde_json::json!({
                    "models": items,
                    "read_only": policy.read_only,
                    "allow_skills": policy.allow_skills,
                    "ip": policy.ip,
                }),
            );
            Ok(())
        }

        "/api/probe_models" => {
            // 访客填了自己的端点，检测也要跑在桌面端（浏览器受同源限制拉不到）
            let url = query_param(query, "url").unwrap_or_default();
            let key = query_param(query, "key").unwrap_or_default();
            let protocol = {
                let p = query_param(query, "protocol").unwrap_or_default();
                if p.is_empty() {
                    "openai".to_string()
                } else {
                    p
                }
            };

            // 同样的 SSRF 底线：不能让访客借这台机器探内网
            if let Err(e) = safe_public_url(&url) {
                http_json(stream, 200, &serde_json::json!({"error": e}));
                return Ok(());
            }

            match crate::fetch_models_body(&url, &key, &protocol) {
                Ok(body) => {
                    let models: Vec<serde_json::Value> = parse_model_ids(&body)
                        .into_iter()
                        .map(|(id, name)| serde_json::json!({"id": id, "name": name}))
                        .collect();
                    if models.is_empty() {
                        http_json(
                            stream,
                            200,
                            &serde_json::json!({
                                "error": "端点返回里没有解析到模型",
                                "raw": body.chars().take(300).collect::<String>(),
                            }),
                        );
                    } else {
                        http_json(stream, 200, &serde_json::json!({"models": models}));
                    }
                }
                Err(e) => http_json(stream, 200, &serde_json::json!({"error": e})),
            }
            Ok(())
        }

        "/api/file" => {
            let rel = query_param(query, "path").unwrap_or_default();
            if rel.trim().is_empty() {
                http_json(stream, 400, &serde_json::json!({"error": "缺少 path"}));
                return Ok(());
            }

            // 只允许这个访客自己的沙盒
            let safe_ip: String = peer_ip
                .chars()
                .map(|c| if c.is_ascii_alphanumeric() || c == '.' || c == '-' { c } else { '_' })
                .collect();
            let root = ctx.sandbox_root.join(&safe_ip);

            let full = match crate::fs_ops::resolve(&root, &rel) {
                Ok(p) => p,
                Err(e) => {
                    http_json(stream, 403, &serde_json::json!({"error": e.to_string()}));
                    return Ok(());
                }
            };

            if !full.is_file() {
                http_json(stream, 404, &serde_json::json!({"error": "文件不存在"}));
                return Ok(());
            }

            let name = full
                .file_name()
                .map(|n| n.to_string_lossy().to_string())
                .unwrap_or_default();
            let ext = full
                .extension()
                .map(|e| e.to_string_lossy().to_lowercase())
                .unwrap_or_default();
            let size = std::fs::metadata(&full).map(|m| m.len()).unwrap_or(0);

            // 图片：给 base64，页面直接当 data URL 显示，还能右键另存
            if matches!(ext.as_str(), "png" | "jpg" | "jpeg" | "gif" | "webp" | "bmp") {
                if size > 12 * 1024 * 1024 {
                    http_json(stream, 200, &serde_json::json!({
                        "kind": "toolarge", "name": name, "size": size,
                        "message": "图片超过 12MB，请在桌面端打开"
                    }));
                    return Ok(());
                }
                let mime = match ext.as_str() {
                    "png" => "image/png",
                    "gif" => "image/gif",
                    "webp" => "image/webp",
                    "bmp" => "image/bmp",
                    _ => "image/jpeg",
                };
                match std::fs::read(&full) {
                    Ok(bytes) => {
                        use base64::{engine::general_purpose, Engine as _};
                        let b64 = general_purpose::STANDARD.encode(&bytes);
                        http_json(stream, 200, &serde_json::json!({
                            "kind": "image", "name": name, "size": size,
                            "mime": mime, "data": b64
                        }));
                    }
                    Err(e) => {
                        http_json(stream, 500, &serde_json::json!({"error": e.to_string()}));
                    }
                }
                return Ok(());
            }

            // 文本 / Office / PDF：复用知识库那套抽取（docx→zip+xml，xlsx→calamine）
            let path_str = full.to_string_lossy().to_string();
            match crate::office::extract_text(&path_str, None) {
                Ok(text) => {
                    let truncated = text.len() > 400_000;
                    let body = if truncated {
                        text.chars().take(400_000).collect::<String>()
                    } else {
                        text
                    };
                    http_json(stream, 200, &serde_json::json!({
                        "kind": "text", "name": name, "size": size,
                        "text": body, "truncated": truncated,
                        "office": matches!(ext.as_str(),
                            "docx"|"doc"|"xlsx"|"xls"|"xlsm"|"pdf"|"odt"|"rtf"|"csv")
                    }));
                }
                Err(_) => {
                    http_json(stream, 200, &serde_json::json!({
                        "kind": "binary", "name": name, "size": size,
                        "message": "这个格式暂不能在线预览"
                    }));
                }
            }
            Ok(())
        }

        _ => {
            http_json(stream, 404, &serde_json::json!({"error": "未知接口"}));
            Ok(())
        }
    }
}

fn serve_http(stream: &mut TcpStream, path: &str) -> std::io::Result<()> {
    let (content_type, body) = match path.split('?').next().unwrap_or("/") {
        "/" | "/index.html" => ("text/html; charset=utf-8", SPA_HTML),
        "/app.js" => ("application/javascript; charset=utf-8", SPA_JS),
        "/style.css" => ("text/css; charset=utf-8", SPA_CSS),
        _ => ("text/plain; charset=utf-8", "404 Not Found"),
    };

    let status = if body == "404 Not Found" {
        "404 Not Found"
    } else {
        "200 OK"
    };

    let resp = format!(
        "HTTP/1.1 {status}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nCache-Control: no-cache\r\nConnection: close\r\n\r\n",
        body.len()
    );
    stream.write_all(resp.as_bytes())?;
    stream.write_all(body.as_bytes())?;
    stream.flush()?;
    Ok(())
}

fn handle_ws(
    stream: PrefixedStream,
    path: &str,
    token: &str,
    shared: Shared,
    peer_ip: String,
    sandbox_root: &std::path::Path,
    api_ctx: &ApiCtx,
) -> std::io::Result<()> {
    if !path.starts_with("/ws") {
        return Ok(());
    }

    let mut ws = match accept(stream) {
        Ok(s) => s,
        Err(_) => return Ok(()),
    };

    let channels = shared.channels.clone();
    let app_slot = shared.app.clone();

    // 每个连接一个 id；后续踢人靠它定位
    let conn_id = format!("u{}_{}", now_millis(), peer_ip.replace('.', "_"));

    let mut authed = false;
    // 认证通过后拿到这个访客的策略（沙盒 / 只读 / MCP / 技能）
    let mut policy = VisitorPolicy::default();
    let local_no_token = api_ctx.local_no_token;
    let mut req_seq: u64 = 0;
    let mut registered = false;

    loop {
        // 被踢：立刻断开，不再处理任何消息
        {
            let kicked = shared
                .kicked
                .lock()
                .map(|k| k.contains(&conn_id))
                .unwrap_or(false);
            if kicked {
                send_json(
                    &mut ws,
                    &serde_json::json!({"type":"kicked","message":"你已被管理员移出"}),
                );
                let _ = ws.flush();
                break;
            }
        }

        let msg = match ws.read() {
            Ok(Message::Text(t)) => t,
            Ok(Message::Close(_)) => break,
            Ok(_) => continue,
            Err(_) => break,
        };

        let parsed: serde_json::Value = match serde_json::from_str(msg.as_str()) {
            Ok(v) => v,
            Err(_) => {
                send_json(&mut ws, &serde_json::json!({"type":"error","message":"invalid json"}));
                continue;
            }
        };

        let kind = parsed.get("type").and_then(|v| v.as_str()).unwrap_or("");

        if !authed {
            if kind != "auth" {
                send_json(
                    &mut ws,
                    &serde_json::json!({"type":"auth_required","message":"send {type:\"auth\",token:...} first"}),
                );
                continue;
            }
            let got = parsed.get("token").and_then(|v| v.as_str()).unwrap_or("");
            let list = shared
                .allowlist
                .lock()
                .map(|x| x.clone())
                .unwrap_or_default();
            match resolve_visitor(&list, token, &peer_ip, got, local_no_token) {
                Ok(p) => {
                    policy = p;
                }
                Err(msg) => {
                    send_json(&mut ws, &serde_json::json!({"type":"error","auth_failed":true,"message":msg}));
                    break;
                }
            }
            authed = true;
            // 认证通过才开始计入「在线」，避免未认证连接污染列表
            if !registered {
                registered = true;
                let nickname = parsed
                    .get("nickname")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                if let Ok(mut u) = shared.users.lock() {
                    u.push(OnlineUser {
                        id: conn_id.clone(),
                        ip: peer_ip.clone(),
                        nickname,
                        connected_at: now_millis() as u64,
                        messages: 0,
                        busy: false,
                    });
                }
            }
            send_json(&mut ws, &serde_json::json!({"type":"ready","message":"connected"}));
            continue;
        }

        // 访客要求删掉自己在宿主上的留痕
        if kind == "purge" {
            match purge_visitor_data(sandbox_root, &peer_ip) {
                Ok(()) => send_json(&mut ws, &serde_json::json!({"type":"purged"})),
                Err(e) => send_json(&mut ws, &serde_json::json!({"type":"error","message":e})),
            }
            continue;
        }

        // 访客提交自己带来的模型卡
        if kind == "set_models" {
            let incoming: Vec<VisitorModel> = parsed
                .get("models")
                .and_then(|v| serde_json::from_value(v.clone()).ok())
                .unwrap_or_default();

            let mut clean: Vec<VisitorModel> = Vec::new();
            let mut bad = String::new();
            for m in incoming {
                if m.model_id.trim().is_empty()
                    || m.base_url.trim().is_empty()
                    || m.api_key.trim().is_empty()
                {
                    bad = "模型名、地址、密钥都不能为空".into();
                    break;
                }
                // 防止「借我的网络探内网」：请求是桌面端发出的
                if let Err(e) = safe_public_url(&m.base_url) {
                    bad = format!("{}：{e}", m.base_url);
                    break;
                }
                clean.push(VisitorModel {
                    id: if m.id.trim().is_empty() {
                        format!("self-{}", clean.len() + 1)
                    } else {
                        m.id
                    },
                    name: if m.name.trim().is_empty() {
                        m.model_id.clone()
                    } else {
                        m.name
                    },
                    model_id: m.model_id.trim().to_string(),
                    base_url: m.base_url.trim().to_string(),
                    api_key: m.api_key.trim().to_string(),
                    protocol: if m.protocol.trim().is_empty() {
                        "openai".into()
                    } else {
                        m.protocol
                    },
                });
            }

            if !bad.is_empty() {
                send_json(&mut ws, &serde_json::json!({"type":"error","message":bad}));
                continue;
            }

            // 不再落盘：自带模型只存在访客浏览器里。
            // 这里保留回执是为了让老页面的交互不至于卡住。
            send_json(
                &mut ws,
                &serde_json::json!({"type":"models_saved","count":clean.len(),"stored":false}),
            );
            continue;
        }

        if kind != "chat" {
            continue;
        }

        let text = parsed.get("text").and_then(|v| v.as_str()).unwrap_or("");
        if text.trim().is_empty() {
            continue;
        }

        let attachments: Vec<OnlineAttachment> = parsed
            .get("attachments")
            .and_then(|v| serde_json::from_value(v.clone()).ok())
            .unwrap_or_default();

        // 选中的模型：空则用默认卡；给了就必须在该访客被允许的范围内。
        // 这里校验而不是只靠页面下拉框 —— 页面是访客的，改一下就能发任意 model。
        let model = parsed
            .get("model")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let allowed_models = {
            let a = shared.allowlist.lock().map(|x| x.clone()).unwrap_or_default();
            a.iter()
                .find(|v| v.ip.trim() == peer_ip)
                .map(|v| v.model_ids.clone())
                .unwrap_or_default()
        };
        if !model.is_empty()
            && !allowed_models.is_empty()
            && !allowed_models.iter().any(|m| m == &model)
        {
            send_json(
                &mut ws,
                &serde_json::json!({"type":"error","message":"这个模型不允许你使用"}),
            );
            continue;
        }

        // 每个访客一个独立沙盒目录：IP 直接当目录名会有 ':' 之类的字符，
        // 这里只保留字母数字，其余替换成 '_'
        let safe_ip: String = peer_ip
            .chars()
            .map(|c| if c.is_ascii_alphanumeric() || c == '.' || c == '-' { c } else { '_' })
            .collect();
        let sandbox = sandbox_root.join(format!("{safe_ip}"));
        if let Err(e) = std::fs::create_dir_all(&sandbox) {
            send_json(
                &mut ws,
                &serde_json::json!({"type":"error","message":format!("沙盒目录创建失败：{e}")}),
            );
            continue;
        }

        // 访客自带的模型：由页面随请求一起送上来（**宿主持久化**），
        // 这里只做地址安全校验，内存里用完即弃，不落盘。
        let self_model = match parsed.get("self_model") {
            Some(v) if !v.is_null() => match serde_json::from_value::<VisitorModel>(v.clone()) {
                Ok(m) => {
                    if m.base_url.trim().is_empty() || m.model_id.trim().is_empty() {
                        send_json(
                            &mut ws,
                            &serde_json::json!({"type":"error","message":"自带模型缺少地址或模型名"}),
                        );
                        continue;
                    }
                    // 请求是桌面端发出的：不能让访客借此探内网
                    if let Err(e) = safe_public_url(&m.base_url) {
                        send_json(&mut ws, &serde_json::json!({"type":"error","message":e}));
                        continue;
                    }
                    Some(VisitorModel {
                        id: if m.id.trim().is_empty() { "self".into() } else { m.id },
                        name: if m.name.trim().is_empty() { m.model_id.clone() } else { m.name },
                        model_id: m.model_id.trim().to_string(),
                        base_url: m.base_url.trim().to_string(),
                        api_key: m.api_key.trim().to_string(),
                        protocol: if m.protocol.trim().is_empty() { "openai".into() } else { m.protocol },
                    })
                }
                Err(_) => {
                    send_json(
                        &mut ws,
                        &serde_json::json!({"type":"error","message":"自带模型格式不对"}),
                    );
                    continue;
                }
            },
            _ => None,
        };

        req_seq += 1;
        let request_id = format!("r{req_seq}_{}", now_millis());

        // 建立回推通道并登记
        let (tx, rx): (Sender<OnlinePush>, Receiver<OnlinePush>) = mpsc::channel();
        channels.lock().unwrap().insert(request_id.clone(), tx);

        // 通知前端开跑
        let emitted = {
            let guard = app_slot.lock().unwrap();
            match guard.as_ref() {
                Some(app) => app
                    .emit(
                        "online://chat",
                        OnlineChatRequest {
                            request_id: request_id.clone(),
                            text: text.to_string(),
                            attachments,
                            sandbox: sandbox.to_string_lossy().to_string(),
                            policy: policy.clone(),
                            model,
                            self_model,
                        },
                    )
                    .is_ok(),
                None => false,
            }
        };

        if !emitted {
            channels.lock().unwrap().remove(&request_id);
            send_json(
                &mut ws,
                &serde_json::json!({"type":"error","message":"desktop app is not ready"}),
            );
            continue;
        }

        // 把前端回推的事件转发给浏览器
        let mut closed = false;
        loop {
            match rx.recv_timeout(REQUEST_TIMEOUT) {
                Ok(OnlinePush::Token { text }) => {
                    send_json(&mut ws, &serde_json::json!({"type":"token","text":text}));
                }
                Ok(OnlinePush::Reasoning { text }) => {
                    send_json(&mut ws, &serde_json::json!({"type":"reasoning","text":text}));
                }
                Ok(OnlinePush::ToolStart { call_id, name, args }) => {
                    send_json(
                        &mut ws,
                        &serde_json::json!({
                            "type":"tool_start",
                            "callId":call_id,
                            "name":name,
                            "args":args
                        }),
                    );
                }
                Ok(OnlinePush::ToolResult { call_id, name, ok, result }) => {
                    send_json(
                        &mut ws,
                        &serde_json::json!({
                            "type":"tool_result",
                            "callId":call_id,
                            "name":name,
                            "ok":ok,
                            "result":result
                        }),
                    );
                }
                Ok(OnlinePush::Done { text, reason }) => {
                    send_json(
                        &mut ws,
                        &serde_json::json!({"type":"done","text":text,"reason":reason}),
                    );
                    break;
                }
                Ok(OnlinePush::Error { message }) => {
                    send_json(&mut ws, &serde_json::json!({"type":"error","message":message}));
                    break;
                }
                Err(RecvTimeoutError::Timeout) => {
                    send_json(
                        &mut ws,
                        &serde_json::json!({"type":"error","message":"request timed out"}),
                    );
                    break;
                }
                Err(RecvTimeoutError::Disconnected) => {
                    closed = true;
                    break;
                }
            }
        }

        channels.lock().unwrap().remove(&request_id);
        if closed {
            break;
        }
    }

    // 断开（正常关闭、被踢、网络断）都走这里，统一注销
    if let Ok(mut u) = shared.users.lock() {
        u.retain(|x| x.id != conn_id);
    }
    if let Ok(mut k) = shared.kicked.lock() {
        k.remove(&conn_id);
    }

    let _ = ws.close(None);
    Ok(())
}

fn send_json(ws: &mut tungstenite::WebSocket<PrefixedStream>, v: &serde_json::Value) {
    let _ = ws.send(Message::Text(v.to_string().into()));
}

fn now_millis() -> u128 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0)
}

// ───────────────────────────── 内嵌 SPA ─────────────────────────────

const SPA_HTML: &str = r##"<!doctype html>
<html lang="zh-CN" data-theme="dark">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>RemindAI</title>
<link rel="stylesheet" href="/style.css">
</head>
<body>
<div id="app">

  <aside id="sidebar">
    <div class="side-head">
      <strong>RemindAI</strong>
      <button id="newChat" class="ghost" title="新对话">＋</button>
    </div>
    <div id="convList" class="conv-list"></div>
    <div class="side-foot">
      <select id="modelSel" title="选择模型"></select>
      <div class="side-tools">
        <button id="themeBtn" class="ghost" title="切换主题">🌙</button>
        <button id="selfBtn" class="ghost" title="使用我自己的模型">🔑</button>
        <button id="purgeBtn" class="ghost" title="删除我在服务器上的文件与本地记录">🗑</button>
        <span id="status" class="badge">未连接</span>
      </div>
    </div>
  </aside>

  <main id="main">
    <div id="log" class="log"></div>
    <footer>
      <div id="files" class="files"></div>
      <div class="row">
        <textarea id="input" rows="2" placeholder="输入消息，Ctrl+Enter 发送"></textarea>
        <div class="col">
          <button id="attach" class="ghost" title="上传文件">📎</button>
          <button id="send">发送</button>
        </div>
      </div>
      <input type="file" id="picker" multiple hidden>
    </footer>
  </main>

  <aside id="preview" class="preview hidden">
    <div class="prev-head">
      <span id="prevName">预览</span>
      <span class="grow"></span>
      <button id="prevDl" class="ghost" title="下载到本地">⤓</button>
      <button id="prevOpen" class="ghost" title="新窗口打开">↗</button>
      <button id="prevClose" class="ghost" title="关闭">×</button>
    </div>
    <div id="prevBody" class="prev-body"></div>
  </aside>

</div>
<div id="selfModal" class="modal-mask hidden">
  <div class="modal">
    <h3>使用我自己的模型</h3>
    <p class="modal-hint">
      填你自己的模型接口，推理费用由你的密钥承担；文件工具仍然跑在沙盒里。
      只接受公网 http(s) 地址 —— 内网地址会被拒绝，避免借这台机器访问内网。
      你的密钥只存在这个浏览器的本地存储里，不会写到服务器磁盘上。
    </p>
    <label>显示名<input id="smName" placeholder="我的 GPT"></label>
    <label>接口地址<input id="smUrl" placeholder="https://api.example.com/v1"></label>
    <label>API Key<input id="smKey" type="password" placeholder="sk-..."></label>
    <label>协议
      <select id="smProto">
        <option value="openai">OpenAI 兼容</option>
        <option value="anthropic">Anthropic</option>
      </select>
    </label>

    <!-- 检测：先用地址+密钥拉一次模型列表，再从下拉里挑，省得手打错 -->
    <div class="sm-probe">
      <button id="smProbe" class="ghost">检测可用模型</button>
      <span id="smProbeHint" class="prev-note"></span>
    </div>
    <label id="smPickWrap" style="display:none">检测到的模型
      <select id="smPick"></select>
    </label>

    <label>模型名<input id="smModel" placeholder="点上面的检测自动填入，或手动填写"></label>
    <div id="smList" class="sm-list"></div>
    <div class="modal-actions">
      <button id="smAdd" class="ghost">添加</button>
      <button id="smClose" class="ghost">关闭</button>
    </div>
  </div>
</div>
<script src="/app.js"></script>
</body>
</html>"##;

const SPA_CSS: &str = r##"
/* 主题：深色为默认，data-theme=light 走另一套变量 */
:root[data-theme="dark"] {
  --bg:#16161c; --elev:#1d1d26; --elev2:#252532; --border:#2e2e3d;
  --text:#e4e4ee; --dim:#9a9aae; --faint:#6a6a80; --accent:#8b7cf6;
  --ok:#3fb950; --err:#f85149; --warn:#d29922;
  --code-bg:#12121a; --user-bg:#2a2a3a;
}
:root[data-theme="light"] {
  --bg:#fafaf9; --elev:#ffffff; --elev2:#f2f2f0; --border:#e2e2de;
  --text:#1c1c22; --dim:#5c5c6a; --faint:#8a8a98; --accent:#6d5ce0;
  --ok:#1a7f37; --err:#cf222e; --warn:#9a6700;
  --code-bg:#f5f5f3; --user-bg:#eceafd;
}
* { box-sizing:border-box; }
html,body,#app { height:100%; margin:0; }
body { background:var(--bg); color:var(--text);
       font-family:-apple-system,'Segoe UI','Noto Sans SC',system-ui,sans-serif; font-size:14px; }
#app { display:flex; height:100%; }

/* ── 左侧会话栏 ── */
#sidebar { width:220px; flex:0 0 220px; display:flex; flex-direction:column;
           background:var(--elev); border-right:1px solid var(--border); }
.side-head { display:flex; align-items:center; gap:8px; padding:12px 12px 8px; }
.side-head strong { flex:1; font-size:14px; }
.conv-list { flex:1; overflow-y:auto; padding:0 8px 8px; }
.conv { display:flex; align-items:center; gap:6px; padding:7px 9px; border-radius:6px;
        cursor:pointer; font-size:13px; color:var(--dim); }
.conv:hover { background:var(--elev2); color:var(--text); }
.conv.on { background:var(--elev2); color:var(--text); font-weight:600; }
.conv .title { flex:1; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.conv .del { opacity:0; border:none; background:transparent; color:var(--faint);
             padding:0 2px; cursor:pointer; }
.conv:hover .del { opacity:1; }
.side-foot { border-top:1px solid var(--border); padding:8px; display:flex;
             flex-direction:column; gap:6px; }
.side-tools { display:flex; align-items:center; gap:6px; }
#modelSel { width:100%; background:var(--bg); color:var(--text); border:1px solid var(--border);
            border-radius:6px; padding:5px 6px; font-size:12px; outline:none; }

/* ── 中间对话区 ── */
#main { flex:1; display:flex; flex-direction:column; min-width:0; }
.log { flex:1; overflow-y:auto; padding:18px 22px; }
.msg { margin-bottom:16px; }
.msg .who { font-size:11px; text-transform:uppercase; letter-spacing:.06em;
            color:var(--faint); margin-bottom:5px; }
.msg .body { line-height:1.7; word-break:break-word; }
.msg.user .body { background:var(--user-bg); border:1px solid var(--border);
                  border-radius:10px; padding:9px 13px; white-space:pre-wrap; }
.msg.sys .body { color:var(--dim); font-size:13px; }
.msg.err .body { color:var(--err); }
.msg .body p { margin:0 0 9px; }
.msg .body p:last-child { margin-bottom:0; }
.msg .body h1,.msg .body h2,.msg .body h3 { margin:14px 0 8px; font-size:15px; }
.msg .body ul,.msg .body ol { margin:6px 0 10px; padding-left:22px; }
.msg .body li { margin:3px 0; }
.msg .body a { color:var(--accent); }
.msg .body code.inline { background:var(--code-bg); border:1px solid var(--border);
  border-radius:4px; padding:1px 5px; font-family:ui-monospace,monospace; font-size:12.5px; }

/* 代码块 */
.code { margin:10px 0; border:1px solid var(--border); border-radius:8px;
        overflow:hidden; background:var(--code-bg); }
.code-head { display:flex; align-items:center; gap:8px; padding:5px 10px;
             background:var(--elev2); font-size:11.5px; color:var(--dim); }
.code-head .lang { flex:1; font-family:ui-monospace,monospace; }
.code-copy { border:none; background:transparent; color:var(--dim); cursor:pointer;
             font-size:11.5px; padding:0 4px; }
.code-copy:hover { color:var(--text); }
.code pre { margin:0; padding:10px 12px; overflow:auto; }
.code pre code { font-family:ui-monospace,monospace; font-size:12.5px; line-height:1.6; }

/* 表格 */
.tbl { margin:10px 0; border:1px solid var(--border); border-radius:8px;
       overflow:hidden; background:var(--elev); }
.tbl-head { display:flex; justify-content:flex-end; padding:4px 8px;
            background:var(--elev2); }
.tbl-copy { border:none; background:transparent; color:var(--dim);
            font-size:11.5px; cursor:pointer; padding:0 4px; }
.tbl-copy:hover { color:var(--text); }
.msg .body .tbl table, .tbl table { border-collapse:collapse; width:100%; font-size:12.5px; }
.tbl th, .tbl td { border:1px solid var(--border); padding:5px 9px; text-align:left;
                   vertical-align:top; }
.tbl th { background:var(--elev2); font-weight:600; }

/* 图片 */
.msg .body img { max-width:100%; border-radius:8px; border:1px solid var(--border);
                 margin:8px 0; display:block; }
.img-wrap { position:relative; display:inline-block; max-width:100%; }
.img-wrap .save { position:absolute; right:8px; top:8px; opacity:0;
                  background:rgba(0,0,0,.6); color:#fff; border:none; border-radius:5px;
                  padding:3px 8px; font-size:11.5px; cursor:pointer; }
.img-wrap:hover .save { opacity:1; }

/* 生成文件 */
.files-out { display:flex; flex-wrap:wrap; gap:6px; margin-top:8px; }
.file-chip { display:flex; align-items:center; gap:6px; font-size:12px;
             background:var(--elev2); border:1px solid var(--border);
             border-radius:12px; padding:3px 10px; cursor:pointer; color:var(--dim); }
.file-chip:hover { color:var(--text); border-color:var(--accent); }

/* 工具卡片 */
.tool { border:1px solid var(--border); border-radius:8px; margin:8px 0;
        background:var(--elev); overflow:hidden; font-size:13px; }
.tool .head { display:flex; gap:8px; align-items:center; padding:6px 10px;
              background:var(--elev2); cursor:pointer; }
.tool .head .name { font-family:ui-monospace,monospace; color:var(--accent); }
.tool .head .dot { width:7px; height:7px; border-radius:50%; background:var(--warn); }
.tool .head .dot.ok { background:var(--ok); }
.tool .head .dot.err { background:var(--err); }
.tool .body { display:none; padding:8px 10px; border-top:1px solid var(--border);
              font-family:ui-monospace,monospace; font-size:12px; color:var(--dim);
              white-space:pre-wrap; max-height:240px; overflow:auto; }
.tool.open .body { display:block; }

/* 输入区 */
footer { border-top:1px solid var(--border); background:var(--elev); padding:10px 18px; }
.row { display:flex; gap:8px; }
.col { display:flex; flex-direction:column; gap:6px; }
textarea { flex:1; resize:none; background:var(--bg); color:var(--text);
           border:1px solid var(--border); border-radius:8px; padding:9px 11px;
           font-family:inherit; font-size:inherit; outline:none; }
textarea:focus { border-color:var(--accent); }
button { padding:8px 14px; border-radius:6px; border:1px solid var(--accent);
         background:var(--accent); color:#fff; cursor:pointer; font-size:13px; }
button:disabled { opacity:.5; cursor:not-allowed; }
button.ghost { background:transparent; border-color:var(--border); color:var(--dim); }
button.ghost:hover { color:var(--text); }
.badge { font-size:11px; padding:2px 8px; border-radius:10px;
         background:var(--elev2); border:1px solid var(--border); color:var(--dim); }
.badge.ok { color:var(--ok); border-color:var(--ok); }
.badge.err { color:var(--err); border-color:var(--err); }
.files { display:flex; flex-wrap:wrap; gap:6px; margin-bottom:8px; }
.files:empty { display:none; }
.file { display:flex; align-items:center; gap:6px; font-size:12px;
        background:var(--elev2); border:1px solid var(--border);
        border-radius:12px; padding:2px 10px; }
.file button { padding:0 4px; background:transparent; border:none; color:var(--faint); }

/* ── 右侧预览 ── */
.preview { width:380px; flex:0 0 380px; display:flex; flex-direction:column;
           border-left:1px solid var(--border); background:var(--elev); }
.preview.hidden { display:none; }
.prev-head { display:flex; align-items:center; gap:8px; padding:10px 12px;
             border-bottom:1px solid var(--border); font-size:13px; }
.prev-head .grow { flex:1; }
.prev-body { flex:1; overflow:auto; padding:12px; }
.prev-body pre { margin:0; white-space:pre-wrap; word-break:break-word;
                 font-family:ui-monospace,monospace; font-size:12.5px; line-height:1.6; }
.prev-body img { max-width:100%; border-radius:8px; }
.prev-body table { border-collapse:collapse; width:100%; font-size:12.5px; }
.prev-body td,.prev-body th { border:1px solid var(--border); padding:4px 7px;
                              text-align:left; vertical-align:top; }
.prev-note { color:var(--faint); font-size:12px; }

/* 弹层：填自己的模型 */
.modal-mask { position:fixed; inset:0; background:rgba(0,0,0,.45); display:flex;
              align-items:center; justify-content:center; z-index:50; }
.modal-mask.hidden { display:none; }
.modal { background:var(--elev); border:1px solid var(--border); border-radius:10px;
         padding:18px 20px; width:420px; max-width:92vw; max-height:86vh; overflow:auto; }
.modal h3 { margin:0 0 6px; font-size:15px; }
.modal-hint { color:var(--dim); font-size:12px; line-height:1.6; margin:0 0 12px; }
.modal label { display:block; font-size:12px; color:var(--dim); margin-bottom:9px; }
.modal label input,.modal label select { display:block; width:100%; margin-top:4px;
  background:var(--bg); color:var(--text); border:1px solid var(--border);
  border-radius:6px; padding:7px 9px; font-size:13px; outline:none; }
.modal-actions { display:flex; gap:8px; justify-content:flex-end; margin-top:12px; }
.sm-list { margin-top:6px; display:flex; flex-direction:column; gap:6px; }
.sm-item { display:flex; align-items:center; gap:8px; font-size:12px;
           border:1px solid var(--border); border-radius:6px; padding:5px 9px;
           background:var(--elev2); }
.sm-item .grow { flex:1; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }

.sm-probe { display:flex; align-items:center; gap:8px; margin:0 0 10px; }
.sm-probe button { padding:5px 12px; font-size:12.5px; }
"##;

const SPA_JS: &str = r##"
(function () {
  'use strict';

  var LS_TOKEN = 'remindai_token';
  var LS_CONVS = 'remindai_convs';
  var LS_THEME = 'remindai_theme';

  var el = {
    log: document.getElementById('log'),
    input: document.getElementById('input'),
    send: document.getElementById('send'),
    attach: document.getElementById('attach'),
    picker: document.getElementById('picker'),
    files: document.getElementById('files'),
    status: document.getElementById('status'),
    convList: document.getElementById('convList'),
    newChat: document.getElementById('newChat'),
    modelSel: document.getElementById('modelSel'),
    themeBtn: document.getElementById('themeBtn'),
    preview: document.getElementById('preview'),
    prevName: document.getElementById('prevName'),
    prevBody: document.getElementById('prevBody'),
    prevClose: document.getElementById('prevClose'),
    prevOpen: document.getElementById('prevOpen')
  };

  var ws = null;
  var retry = 0;
  var reconnectTimer = null;
  var heartbeat = null;
  var closingByUs = false;

  // 允许用 #token=xxx 直接进入（管理员把链接发给人，省得手动粘贴）。
  // 用 hash 不用查询串：hash 不会发到服务器、不进服务端日志，
  // 读完就从地址栏抹掉，只留在本地。
  (function adoptHashToken() {
    var m = /(?:^|[#&])token=([^&]+)/.exec(location.hash || '');
    if (m) {
      var t = decodeURIComponent(m[1]);
      if (t) localStorage.setItem(LS_TOKEN, t);
      history.replaceState(null, '', location.pathname);
    }
  })();

  var token = localStorage.getItem(LS_TOKEN) || '';
  var busy = false;
  var attachments = [];
  var streamMsg = null;
  var flushTimer = null;
  var convs = [];
  var cur = null;
  var models = [];
  var policy = { read_only: true, allow_skills: false };

  // ───────────── 持久化 ─────────────
  function loadConvs() {
    try {
      convs = JSON.parse(localStorage.getItem(LS_CONVS) || '[]') || [];
    } catch (e) { convs = []; }
    if (!convs.length) convs = [newConv()];
    cur = convs[0];
  }
  function saveConvs() {
    try {
      // 只留最近的 50 个会话，避免 localStorage 爆掉
      if (convs.length > 50) convs = convs.slice(0, 50);
      localStorage.setItem(LS_CONVS, JSON.stringify(convs));
    } catch (e) { /* 配额满了就算了，不要因此崩掉页面 */ }
  }
  function newConv() {
    return { id: 'c' + Date.now() + Math.floor(Math.random() * 1000),
             title: '新对话', messages: [], model: '' };
  }
  function touchTitle(c) {
    if (c.title !== '新对话') return;
    var first = (c.messages || []).filter(function (m) { return m.role === 'user'; })[0];
    if (first && first.text) {
      c.title = first.text.replace(/\s+/g, ' ').slice(0, 24);
    }
  }

  // ───────────── 主题 ─────────────
  function applyTheme(t) {
    document.documentElement.setAttribute('data-theme', t);
    el.themeBtn.textContent = t === 'light' ? '☀️' : '🌙';
    localStorage.setItem(LS_THEME, t);
  }

  // ───────────── 渲染 ─────────────
  function escapeHtml(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;')
                    .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  function fileUrl(path) {
    return '/api/file?token=' + encodeURIComponent(token) + '&path=' + encodeURIComponent(path);
  }

  function inlineFmt(s) {
    var out = escapeHtml(s);
    // 行内代码先处理，避免里面的 ** 被当成加粗
    out = out.replace(/`([^`]+)`/g, '<code class="inline">$1</code>');
    out = out.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    out = out.replace(/\[([^\]]+)\]\(([^)]+)\)/g, '<a href="$2" target="_blank" rel="noreferrer">$1</a>');
    return out;
  }

  // 轻量 Markdown：代码块 / 标题 / 列表 / 图片 / 行内格式。
  // 不用第三方库：这个页面是内嵌在 Rust 二进制里的，多一个依赖就多一份体积。
  function renderMd(text) {
    var src = String(text || '');
    var html = '';
    var i = 0;
    while (i < src.length) {
      var fence = src.indexOf('```', i);
      if (fence < 0) {
        html += renderProse(src.slice(i));
        break;
      }
      html += renderProse(src.slice(i, fence));
      var afterFence = src.indexOf('\n', fence);
      var lang = afterFence > 0 ? src.slice(fence + 3, afterFence).trim() : '';
      var bodyStart = afterFence > 0 ? afterFence + 1 : fence + 3;
      var close = src.indexOf('```', bodyStart);
      var code = close > 0 ? src.slice(bodyStart, close) : src.slice(bodyStart);
      html += '<div class="code"><div class="code-head"><span class="lang">' +
              escapeHtml(lang || 'code') +
              '</span><button class="code-copy">复制</button></div><pre><code>' +
              escapeHtml(code) + '</code></pre></div>';
      i = close > 0 ? close + 3 : src.length;
    }
    return html;
  }

  function renderProse(chunk) {
    chunk = chunk.replace(/^\n+/, '').replace(/\n+$/, '');
    if (!chunk) return '';
    var lines = chunk.split('\n');
    var out = '';
    var list = null; // 'ul' | 'ol'
    var para = [];

    function flushPara() {
      if (para.length) {
        out += '<p>' + inlineFmt(para.join('\n')).replace(/\n/g, '<br>') + '</p>';
        para = [];
      }
    }
    function flushList() {
      if (list) { out += '</' + list + '>'; list = null; }
    }

    for (var n = 0; n < lines.length; n++) {
      var line = lines[n];

      // 表格：连续以 | 开头的行，第二行是 |---| 分隔
      if (/^\s*\|.*\|\s*$/.test(line) && n + 1 < lines.length &&
          /^\s*\|[\s:|-]+\|\s*$/.test(lines[n + 1])) {
        flushPara(); flushList();
        var rows = [];
        var k = n;
        while (k < lines.length && /^\s*\|.*\|\s*$/.test(lines[k])) {
          rows.push(lines[k]);
          k++;
        }
        out += tableHtml(rows);
        n = k - 1;
        continue;
      }

      var h = /^(#{1,3})\s+(.*)$/.exec(line);
      var ul = /^[-*]\s+(.*)$/.exec(line);
      var ol = /^\d+\.\s+(.*)$/.exec(line);
      var img = /^!\[([^\]]*)\]\(([^)]+)\)\s*$/.exec(line);

      if (h) {
        flushPara(); flushList();
        var lvl = h[1].length + 1;
        out += '<h' + lvl + '>' + inlineFmt(h[2]) + '</h' + lvl + '>';
      } else if (img) {
        flushPara(); flushList();
        out += imgTag(img[2], img[1]);
      } else if (ul) {
        flushPara();
        if (list !== 'ul') { flushList(); out += '<ul>'; list = 'ul'; }
        out += '<li>' + inlineFmt(ul[1]) + '</li>';
      } else if (ol) {
        flushPara();
        if (list !== 'ol') { flushList(); out += '<ol>'; list = 'ol'; }
        out += '<li>' + inlineFmt(ol[1]) + '</li>';
      } else if (!line.trim()) {
        flushPara(); flushList();
      } else {
        flushList();
        para.push(line);
      }
    }
    flushPara(); flushList();
    return out;
  }

  // 表格渲染：模型很爱用表格，纯文本会把 | 原样吐出来，很难读。
  // 顺带带一个「复制」按钮（TSV 形式，粘到 Excel 里正好分列）。
  function tableHtml(rows) {
    if (rows.length < 2) return '';
    function cells(line) {
      var t = line.trim();
      if (t.charAt(0) === '|') t = t.slice(1);
      if (t.charAt(t.length - 1) === '|') t = t.slice(0, -1);
      return t.split('|').map(function (c) { return c.trim(); });
    }
    var head = cells(rows[0]);
    var body = rows.slice(2).map(cells);

    var tsv = rows.map(function (r) { return cells(r).join('\t'); }).join('\n');

    var html = '<div class="tbl"><div class="tbl-head"><button class="tbl-copy" data-tsv="' +
      escapeHtml(tsv) + '">复制表格</button></div><table><thead><tr>';
    head.forEach(function (c) { html += '<th>' + inlineFmt(c) + '</th>'; });
    html += '</tr></thead><tbody>';
    body.forEach(function (row) {
      html += '<tr>';
      for (var i = 0; i < head.length; i++) {
        html += '<td>' + inlineFmt(row[i] === undefined ? '' : row[i]) + '</td>';
      }
      html += '</tr>';
    });
    html += '</tbody></table></div>';
    return html;
  }

  function imgTag(src, alt) {
    var url = /^(data:|https?:)/.test(src) ? src : fileUrl(src);
    return '<span class="img-wrap"><img src="' + escapeHtml(url) + '" alt="' +
           escapeHtml(alt || '') + '"><button class="save" data-src="' +
           escapeHtml(url) + '">保存</button></span>';
  }

  function renderLog() {
    el.log.innerHTML = '';
    (cur.messages || []).forEach(function (m, idx) {
      el.log.appendChild(msgNode(m, idx));
    });
    scrollBottom();
  }

  function scrollBottom() {
    el.log.scrollTop = el.log.scrollHeight;
  }

  function msgNode(m, idx) {
    var d = document.createElement('div');
    d.className = 'msg ' + (m.role === 'user' ? 'user' : m.role === 'error' ? 'err' : '');
    var who = document.createElement('div');
    who.className = 'who';
    who.textContent = m.role === 'user' ? '你' : m.role === 'error' ? '错误' : 'RemindAI';
    var body = document.createElement('div');
    body.className = 'body';

    if (m.role === 'user') {
      body.textContent = m.text || '';
    } else if (m.role === 'error') {
      body.textContent = m.text || '';
    } else {
      if (m.reasoning) {
        var r = document.createElement('div');
        r.className = 'tool';
        r.innerHTML = '<div class="head"><span class="dot ok"></span><span class="name">思考</span>' +
                      '<span style="color:var(--faint)">点击展开</span></div>' +
                      '<div class="body">' + escapeHtml(m.reasoning) + '</div>';
        r.querySelector('.head').addEventListener('click', function () { r.classList.toggle('open'); });
        body.appendChild(r);
      }
      (m.tools || []).forEach(function (t) {
        body.appendChild(toolNode(t));
      });
      var content = document.createElement('div');
      content.innerHTML = renderMd(m.text || '');
      body.appendChild(content);
      var files = extractFiles(m.text || '');
      if (files.length) {
        var wrap = document.createElement('div');
        wrap.className = 'files-out';
        files.forEach(function (f) {
          var chip = document.createElement('span');
          chip.className = 'file-chip';
          chip.textContent = '📄 ' + f;
          chip.addEventListener('click', function () { openPreview(f); });
          wrap.appendChild(chip);
        });
        body.appendChild(wrap);
      }
    }

    d.appendChild(who);
    d.appendChild(body);
    d.dataset.idx = idx;
    return d;
  }

  function toolNode(t) {
    var wrap = document.createElement('div');
    wrap.className = 'tool';
    var head = document.createElement('div');
    head.className = 'head';
    head.innerHTML = '<span class="dot ' + (t.ok === false ? 'err' : t.result ? 'ok' : '') +
                     '"></span><span class="name">' + escapeHtml(t.name || 'tool') + '</span>' +
                     '<span style="color:var(--faint);overflow:hidden;text-overflow:ellipsis;' +
                     'white-space:nowrap">' + escapeHtml(summarize(t.args)) + '</span>';
    var body = document.createElement('div');
    body.className = 'body';
    body.textContent = JSON.stringify(t.args || {}, null, 2) +
                       (t.result ? '\n\n--- 结果 ---\n' + t.result : '');
    head.addEventListener('click', function () { wrap.classList.toggle('open'); });
    wrap.appendChild(head);
    wrap.appendChild(body);
    return wrap;
  }

  function summarize(args) {
    if (!args) return '';
    return args.path || args.command || args.pattern || args.query || args.id || '';
  }

  // 从回复文本里挑出像文件名的东西，做成可点开的预览入口
  function extractFiles(text) {
    var re = /[\w\u4e00-\u9fa5][\w\u4e00-\u9fa5./\\-]*\.(md|txt|json|csv|py|js|ts|tsx|html|css|log|yaml|yml|png|jpg|jpeg|gif|webp|docx|xlsx|pdf)/gi;
    var seen = {};
    var out = [];
    var m;
    while ((m = re.exec(text)) !== null) {
      var f = m[0].replace(/\\/g, '/');
      if (seen[f]) continue;
      seen[f] = 1;
      out.push(f);
      if (out.length >= 8) break;
    }
    return out;
  }

  // ───────────── 会话列表 ─────────────
  function renderConvs() {
    el.convList.innerHTML = '';
    convs.forEach(function (c) {
      var row = document.createElement('div');
      row.className = 'conv' + (c.id === cur.id ? ' on' : '');
      var t = document.createElement('span');
      t.className = 'title';
      t.textContent = c.title || '新对话';
      var del = document.createElement('button');
      del.className = 'del';
      del.textContent = '×';
      del.title = '删除对话';
      del.addEventListener('click', function (e) {
        e.stopPropagation();
        convs = convs.filter(function (x) { return x.id !== c.id; });
        if (!convs.length) convs = [newConv()];
        cur = convs[0];
        saveConvs(); renderConvs(); renderLog();
      });
      row.appendChild(t);
      row.appendChild(del);
      row.addEventListener('click', function () {
        cur = c; saveConvs(); renderConvs(); renderLog();
      });
      el.convList.appendChild(row);
    });
  }

  // ───────────── 模型 ─────────────
  function renderModels() {
    el.modelSel.innerHTML = '';

    // 把浏览器里的自带模型拼进来，本地模型排前面
    var all = selfModels.map(function (m) {
      return { id: m.model_id, name: m.name || m.model_id, source: 'self' };
    }).concat(models);

    if (!all.length) {
      var o = document.createElement('option');
      o.textContent = '（无可用模型）';
      o.value = '';
      el.modelSel.appendChild(o);
      return;
    }
    all.forEach(function (m) {
      var opt = document.createElement('option');
      opt.value = m.id;
      opt.textContent = (m.name || m.id) + (m.source === 'self' ? '（我的）' : '');
      el.modelSel.appendChild(opt);
    });
    var pick = cur.model && all.some(function (m) { return m.id === cur.model; })
      ? cur.model : all[0].id;
    el.modelSel.value = pick;
    cur.model = pick;
  }

  function loadModels() {
    return fetch('/api/models?token=' + encodeURIComponent(token))
      .then(function (r) { return r.json(); })
      .then(function (d) {
        models = d.models || [];
        policy = { read_only: d.read_only !== false, allow_skills: !!d.allow_skills };
        renderModels();
      })
      .catch(function () { models = []; renderModels(); });
  }

  // ───────────── 文件预览 ─────────────
  var previewCache = { name: '', text: '', imageSrc: '' };

  function openPreview(path) {
    el.preview.classList.remove('hidden');
    el.prevName.textContent = path;
    el.prevBody.innerHTML = '<div class="prev-note">加载中…</div>';
    fetch(fileUrl(path))
      .then(function (r) { return r.json(); })
      .then(function (d) {
        el.prevBody.innerHTML = '';
        if (d.error) {
          el.prevBody.innerHTML = '<div class="prev-note">' + escapeHtml(d.error) + '</div>';
          return;
        }
        if (d.kind === 'image') {
          var img = document.createElement('img');
          img.src = 'data:' + d.mime + ';base64,' + d.data;
          previewCache = { name: d.name || path, text: '', imageSrc: img.src };
          el.prevBody.appendChild(img);
          var btn = document.createElement('button');
          btn.textContent = '保存图片';
          btn.style.marginTop = '10px';
          btn.addEventListener('click', function () { saveImage(img.src, d.name); });
          el.prevBody.appendChild(btn);
        } else if (d.kind === 'text') {
          previewCache = { name: d.name || path, text: d.text || '', imageSrc: '' };
          var pre = document.createElement('pre');
          pre.textContent = d.text || '';
          el.prevBody.appendChild(pre);
          if (d.truncated) {
            var note = document.createElement('div');
            note.className = 'prev-note';
            note.textContent = '（内容较长，已截断显示）';
            el.prevBody.appendChild(note);
          }
        } else {
          el.prevBody.innerHTML = '<div class="prev-note">' +
            escapeHtml(d.message || '无法预览这个格式') + '</div>';
        }
      })
      .catch(function (e) {
        el.prevBody.innerHTML = '<div class="prev-note">加载失败：' + escapeHtml(e.message) + '</div>';
      });
  }

  function saveImage(src, name) {
    var a = document.createElement('a');
    a.href = src;
    a.download = name || 'image.png';
    document.body.appendChild(a);
    a.click();
    a.remove();
  }

  // ───────────── WebSocket ─────────────
  function setStatus(text, cls) {
    el.status.textContent = text;
    el.status.className = 'badge' + (cls ? ' ' + cls : '');
  }

  function connect() {
    closingByUs = false;
    clearTimeout(reconnectTimer);
    if (!token) {
      token = window.prompt('请输入访问令牌（在 RemindAI 的「服务」页为你的 IP 生成）') || '';
      if (!token) { setStatus('未连接', 'err'); return; }
      localStorage.setItem(LS_TOKEN, token);
    }
    var proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    var socket = ws = new WebSocket(proto + '//' + location.host + '/ws');
    ws.onopen = function () { if (ws !== socket) return; ws.send(JSON.stringify({ type: 'auth', token: token })); };
    ws.onmessage = function (ev) { if (ws === socket) onMessage(ev); };
    ws.onclose = function () {
      if (ws !== socket) return;
      clearInterval(heartbeat);
      busy = false;
      el.send.disabled = false;
      if (closingByUs) return;
      // 断线就自动重连：用户切个标签页回来不该看到「已断开」还得手动刷新
      retry = Math.min(retry + 1, 10);
      setStatus('重连中…', 'err');
      clearTimeout(reconnectTimer);
      reconnectTimer = setTimeout(connect, Math.min(3000 * retry, 15000));
    };
    ws.onerror = function () {
      if (ws !== socket) return;
      setStatus('连接出错', 'err');
    };

    // 心跳：服务端有读超时，长时间不发东西会被判为死连接
    clearInterval(heartbeat);
    heartbeat = setInterval(function () {
      if (ws && ws.readyState === 1) {
        ws.send(JSON.stringify({ type: 'ping' }));
      }
    }, 20000);
  }

  function ensureAssistant() {
    var last = cur.messages[cur.messages.length - 1];
    if (!last || last.role !== 'assistant') {
      last = { role: 'assistant', text: '', reasoning: '', tools: [] };
      cur.messages.push(last);
    }
    return last;
  }

  function scheduleFlush() {
    if (flushTimer) return;
    flushTimer = setTimeout(function () {
      flushTimer = null;
      renderLog();
    }, 120);
  }

  function onMessage(ev) {
    var m;
    try { m = JSON.parse(ev.data); } catch (e) { return; }

    if (m.type === 'ready') {
      retry = 0;
      setStatus('已连接', 'ok');
      loadModels();
      return;
    }
    if (m.type === 'auth_required') { setStatus('需要鉴权', 'err'); return; }
    if (m.type === 'models_saved') {
      loadModels();
      return;
    }
    if (m.type === 'purged') {
      return;
    }
    if (m.type === 'error') {
      setStatus('错误', 'err');
      var msg = m.message || '出错了';
      // 令牌不对（或这个 IP 没被允许）时清掉本地令牌并让用户重新输入，
      // 否则页面会一直卡在「invalid token」而无处可改。
      if (m.auth_failed === true) {
        closingByUs = true;
        localStorage.removeItem(LS_TOKEN);
        token = '';
        var again = window.prompt('访问失败：' + msg +
          '\n\n请重新输入访问令牌（在 RemindAI 的「服务」页为你的 IP 复制）');
        if (again) {
          token = again.trim();
          localStorage.setItem(LS_TOKEN, token);
          connect();
          return;
        }
      }
      cur.messages.push({ role: 'error', text: msg });
      finishTurn();
      return;
    }

    if (m.type === 'token') {
      var a = ensureAssistant();
      a.text = (a.text || '') + (m.text || '');
      scheduleFlush();
      return;
    }
    if (m.type === 'reasoning') {
      var r = ensureAssistant();
      r.reasoning = (r.reasoning || '') + (m.text || '');
      scheduleFlush();
      return;
    }
    if (m.type === 'tool_start') {
      var t = ensureAssistant();
      (t.tools = t.tools || []).push({ name: m.name, args: m.args, result: '' });
      scheduleFlush();
      return;
    }
    if (m.type === 'tool_result') {
      var t2 = ensureAssistant();
      var list = t2.tools || [];
      for (var i = list.length - 1; i >= 0; i--) {
        if (!list[i].result) {
          list[i].result = m.result || '';
          list[i].ok = m.ok !== false;
          break;
        }
      }
      scheduleFlush();
      return;
    }
    if (m.type === 'done') {
      finishTurn();
      return;
    }
  }

  function finishTurn() {
    busy = false;
    el.send.disabled = false;
    if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
    touchTitle(cur);
    saveConvs();
    renderConvs();
    renderLog();
  }

  // ───────────── 发送 ─────────────
  function send() {
    var text = el.input.value.trim();
    if (!text || busy || !ws || ws.readyState !== 1) return;
    cur.messages.push({ role: 'user', text: text });
    cur.messages.push({ role: 'assistant', text: '', reasoning: '', tools: [] });
    touchTitle(cur);
    saveConvs(); renderConvs(); renderLog();

    var chosen = el.modelSel.value || '';
    var selfCard = selfModels.filter(function (m) { return m.model_id === chosen; })[0];

    ws.send(JSON.stringify({
      type: 'chat',
      text: text,
      model: chosen,
      // 自带模型时把端点与密钥随请求送上去：宿主只在内存里用一次，不存盘
      self_model: selfCard
        ? {
            id: selfCard.id,
            name: selfCard.name,
            model_id: selfCard.model_id,
            base_url: selfCard.base_url,
            api_key: selfCard.api_key,
            protocol: selfCard.protocol
          }
        : null,
      attachments: attachments.map(function (a) { return { name: a.name, content: a.content }; })
    }));
    attachments = [];
    renderAttach();
    el.input.value = '';
    busy = true;
    el.send.disabled = true;
  }

  function renderAttach() {
    el.files.innerHTML = '';
    attachments.forEach(function (a, i) {
      var d = document.createElement('span');
      d.className = 'file';
      d.textContent = a.name;
      var x = document.createElement('button');
      x.textContent = '×';
      x.addEventListener('click', function () { attachments.splice(i, 1); renderAttach(); });
      d.appendChild(x);
      el.files.appendChild(d);
    });
  }

  // ───────────── 事件绑定 ─────────────
  el.send.addEventListener('click', send);
  el.input.addEventListener('keydown', function (e) {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); send(); }
  });
  el.attach.addEventListener('click', function () { el.picker.click(); });
  el.picker.addEventListener('change', function () {
    var list = el.picker.files || [];
    for (var i = 0; i < list.length; i++) {
      (function (f) {
        var reader = new FileReader();
        reader.onload = function () {
          attachments.push({ name: f.name, content: String(reader.result || '').slice(0, 40000) });
          renderAttach();
        };
        reader.readAsText(f);
      })(list[i]);
    }
    el.picker.value = '';
  });
  el.newChat.addEventListener('click', function () {
    cur = newConv();
    convs.unshift(cur);
    saveConvs(); renderConvs(); renderModels(); renderLog();
  });
  el.modelSel.addEventListener('change', function () {
    cur.model = el.modelSel.value;
    saveConvs();
  });
  // ── 我的模型（只存在你自己的浏览器里，宿主不保存）──
  var LS_SELFMODELS = 'remindai_selfmodels';
  var selfModels = [];
  try {
    selfModels = JSON.parse(localStorage.getItem(LS_SELFMODELS) || '[]') || [];
  } catch (e) {
    selfModels = [];
  }

  function renderSelfList() {
    el.smList = document.getElementById('smList');
    el.smList.innerHTML = '';
    if (!selfModels.length) {
      var empty = document.createElement('div');
      empty.className = 'prev-note';
      empty.textContent = '还没有添加，模型列表里会显示管理员配置的模型。';
      el.smList.appendChild(empty);
      return;
    }
    selfModels.forEach(function (m, i) {
      var row = document.createElement('div');
      row.className = 'sm-item';
      var t = document.createElement('span');
      t.className = 'grow';
      t.textContent = (m.name || m.model_id) + ' — ' + m.model_id;
      var del = document.createElement('button');
      del.className = 'ghost';
      del.textContent = '×';
      del.addEventListener('click', function () {
        selfModels.splice(i, 1);
        pushSelfModels();
      });
      row.appendChild(t);
      row.appendChild(del);
      el.smList.appendChild(row);
    });
  }

  function pushSelfModels() {
    // 只写自己的 localStorage：密钥不上传、不落宿主磁盘
    try {
      localStorage.setItem(LS_SELFMODELS, JSON.stringify(selfModels));
    } catch (e) { /* 配额满了也不该崩 */ }
    renderSelfList();
    renderModels();
  }

  // 检测可用模型：请后端代发请求（浏览器会被同源策略拦住）
  function probeModels() {
    var url = document.getElementById('smUrl').value.trim();
    var key = document.getElementById('smKey').value.trim();
    var proto = document.getElementById('smProto').value;
    var hint = document.getElementById('smProbeHint');
    var pick = document.getElementById('smPick');
    var wrap = document.getElementById('smPickWrap');

    if (!url || !key) {
      hint.textContent = '先填接口地址和 API Key';
      return;
    }

    hint.textContent = '检测中…';
    var q = '/api/probe_models?token=' + encodeURIComponent(token) +
            '&url=' + encodeURIComponent(url) +
            '&key=' + encodeURIComponent(key) +
            '&protocol=' + encodeURIComponent(proto);

    fetch(q)
      .then(function (r) { return r.json(); })
      .then(function (d) {
        if (d.error) {
          hint.textContent = d.error;
          wrap.style.display = 'none';
          return;
        }
        var list = d.models || [];
        if (!list.length) {
          hint.textContent = '没检测到模型';
          wrap.style.display = 'none';
          return;
        }
        pick.innerHTML = '';
        list.forEach(function (m) {
          var o = document.createElement('option');
          o.value = m.id;
          o.textContent = m.name && m.name !== m.id ? m.name + '（' + m.id + '）' : m.id;
          pick.appendChild(o);
        });
        wrap.style.display = 'block';
        hint.textContent = '共 ' + list.length + ' 个';
        // 只有一个就直接填上
        if (list.length === 1) {
          document.getElementById('smModel').value = list[0].id;
        }
      })
      .catch(function (e) {
        hint.textContent = '检测失败：' + e.message;
      });
  }

function addSelfModel() {
    var name = document.getElementById('smName').value.trim();
    var modelId = document.getElementById('smModel').value.trim();
    var url = document.getElementById('smUrl').value.trim();
    var key = document.getElementById('smKey').value.trim();
    var proto = document.getElementById('smProto').value;
    if (!modelId || !url || !key) {
      alert('模型名、接口地址、API Key 都必须填写');
      return;
    }
    selfModels.push({
      id: 'self-' + Date.now(),
      name: name || modelId,
      model_id: modelId,
      base_url: url,
      api_key: key,
      protocol: proto
    });
    document.getElementById('smName').value = '';
    document.getElementById('smModel').value = '';
    document.getElementById('smUrl').value = '';
    document.getElementById('smKey').value = '';
    pushSelfModels();
  }

  document.getElementById('selfBtn').addEventListener('click', function () {
    document.getElementById('selfModal').classList.remove('hidden');
    el.smList = document.getElementById('smList');
    renderSelfList();
  });
  document.getElementById('smClose').addEventListener('click', function () {
    document.getElementById('selfModal').classList.add('hidden');
  });
  document.getElementById('smAdd').addEventListener('click', addSelfModel);

  // 清除我的数据：宿主机上的沙盒文件 + 本地的对话记录与自带模型
  document.getElementById('purgeBtn').addEventListener('click', function () {
    if (!confirm('删除我在服务器上的沙盒文件，以及本浏览器里的对话记录和自带模型？')) return;
    if (ws && ws.readyState === 1) {
      ws.send(JSON.stringify({ type: 'purge' }));
    }
    try {
      localStorage.removeItem(LS_CONVS);
      localStorage.removeItem(LS_SELFMODELS);
    } catch (e) { /* 忽略 */ }
    selfModels = [];
    convs = [newConv()];
    cur = convs[0];
    renderSelfList();
    saveConvs();
    renderConvs();
    renderLog();
    loadModels();
    alert('已清除。下次发消息会重新建立空沙盒；访问令牌保留以便继续使用。');
  });
  document.getElementById('smProbe').addEventListener('click', probeModels);
  document.getElementById('smPick').addEventListener('change', function () {
    document.getElementById('smModel').value = this.value;
  });

  el.themeBtn.addEventListener('click', function () {
    var now = document.documentElement.getAttribute('data-theme');
    applyTheme(now === 'light' ? 'dark' : 'light');
  });
  el.prevClose.addEventListener('click', function () { el.preview.classList.add('hidden'); });
  document.getElementById('prevDl').addEventListener('click', function () {
    var c = previewCache;
    if (c.imageSrc) {
      saveImage(c.imageSrc, c.name);
      return;
    }
    if (!c.text) return;
    // 文本类（含 docx/xlsx 抽取出来的内容）走 Blob 下载
    var blob = new Blob([c.text], { type: 'text/plain;charset=utf-8' });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = c.name || 'file.txt';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
  });
  el.prevOpen.addEventListener('click', function () {
    var img = el.prevBody.querySelector('img');
    if (img) window.open(img.src, '_blank');
  });
  el.log.addEventListener('click', function (e) {
    var t = e.target;
    if (t && t.classList && t.classList.contains('code-copy')) {
      var block = t.closest('.code');
      var code = block && block.querySelector('code');
      if (code) {
        navigator.clipboard.writeText(code.textContent || '').then(function () {
          t.textContent = '已复制';
          setTimeout(function () { t.textContent = '复制'; }, 1200);
        });
      }
      return;
    }
    if (t && t.classList && t.classList.contains('tbl-copy')) {
      navigator.clipboard.writeText(t.getAttribute('data-tsv') || '').then(function () {
        t.textContent = '已复制';
        setTimeout(function () { t.textContent = '复制表格'; }, 1200);
      });
      return;
    }
    if (t && t.classList && t.classList.contains('save')) {
      saveImage(t.getAttribute('data-src'), 'image.png');
    }
  });

  // ───────────── 启动 ─────────────
  applyTheme(localStorage.getItem(LS_THEME) || 'dark');
  loadConvs();
  renderConvs();
  renderLog();
  connect();
})();
"##;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn spa_assets_are_non_empty() {
        assert!(SPA_HTML.contains("RemindAI"));
        assert!(SPA_JS.contains("WebSocket"));
        assert!(SPA_CSS.contains("--accent"));
    }

    #[test]
    fn spa_supports_tools_and_upload() {
        assert!(SPA_JS.contains("tool_start"), "should render tool calls");
        assert!(SPA_JS.contains("tool_result"));
        assert!(SPA_JS.contains("FileReader"), "should support file upload");
    }

    #[test]
    fn allowlist_empty_means_everyone_allowed() {
        let srv = OnlineServer::new();
        srv.set_allowlist(Vec::new());
        // 空名单不拦截
        assert!(srv.ip_allowed("192.168.1.9"));
        assert!(srv.ip_allowed("10.0.0.1"));
    }

    #[test]
    fn allowlist_filters_unknown_ip() {
        let srv = OnlineServer::new();
        srv.set_allowlist(vec![OnlineVisitor {
            ip: "192.168.1.7".into(),
            nickname: "同事".into(),
            ..Default::default()
        }]);
        assert!(srv.ip_allowed("192.168.1.7"));
        assert!(!srv.ip_allowed("192.168.1.8"));
    }

    #[test]
    fn kick_clears_user_and_marks_id() {
        let srv = OnlineServer::new();
        {
            let mut u = srv.users.lock().unwrap();
            u.push(OnlineUser {
                id: "c1".into(),
                ip: "1.1.1.1".into(),
                nickname: String::new(),
                connected_at: 0,
                messages: 0,
                busy: false,
            });
        }
        assert_eq!(srv.users().len(), 1);
        assert!(srv.kick("c1"));
        assert_eq!(srv.users().len(), 0);
        assert!(srv.kicked.lock().unwrap().contains("c1"));
    }

    #[test]
    fn pause_is_reflected_in_status() {
        let srv = OnlineServer::new();
        assert!(!srv.status().paused);
        srv.set_paused(true);
        assert!(srv.status().paused);
        srv.set_paused(false);
        assert!(!srv.status().paused);
    }

    #[test]
    fn visitor_defaults_are_restrictive() {
        let v = OnlineVisitor::default();
        assert!(!v.allow_mcp, "默认不该给 MCP 权限");
        assert!(!v.allow_skills, "默认不该给技能权限");
        assert!(v.model_ids.is_empty());
    }

    #[test]
    fn config_default_is_disabled() {
        let c = OnlineConfig::default();
        assert!(!c.enabled);
        assert_eq!(c.port, DEFAULT_PORT);
    }

    #[test]
    fn push_without_channel_returns_false() {
        let s = OnlineServer::new();
        assert!(!s.push("nope", OnlinePush::Done { text: "x".into(), reason: "completed".into() }));
    }

    #[test]
    fn push_routes_to_registered_channel() {
        let s = OnlineServer::new();
        let (tx, rx) = mpsc::channel();
        s.channels.lock().unwrap().insert("r1".into(), tx);
        assert!(s.push("r1", OnlinePush::Token { text: "hi".into() }));
        match rx.recv_timeout(Duration::from_secs(1)) {
            Ok(OnlinePush::Token { text }) => assert_eq!(text, "hi"),
            _ => panic!("expected token"),
        }
    }

    #[test]
    fn online_push_deserializes_from_frontend_shape() {
        let json = r#"{"kind":"tool_start","call_id":"c1","name":"fs_read","args":{"path":"a"}}"#;
        let p: OnlinePush = serde_json::from_str(json).unwrap();
        match p {
            OnlinePush::ToolStart { call_id, name, .. } => {
                assert_eq!(call_id, "c1");
                assert_eq!(name, "fs_read");
            }
            _ => panic!("wrong variant"),
        }
    }

    #[test]
    fn online_push_done_defaults_reason() {
        let p: OnlinePush = serde_json::from_str(r#"{"kind":"done","text":"ok"}"#).unwrap();
        match p {
            OnlinePush::Done { reason, .. } => assert_eq!(reason, ""),
            _ => panic!("wrong variant"),
        }
    }
}

#[cfg(test)]
mod e2e_tests {
    use super::*;
    use std::io::Read;
    use std::io::Write;

    fn boot(port: u16) -> Option<OnlineServer> {
        let mut srv = OnlineServer::new();
        let cfg = OnlineConfig {
            enabled: true,
            port,
            token: "test-token".into(),
            allowlist: Vec::new(),
            local_no_token: false,
        };
        match srv.start(
            cfg,
            None,
            std::env::temp_dir().join("remindai-test-sandbox"),
            None,
        ) {
            Ok(st) => {
                assert!(st.running);
                std::thread::sleep(Duration::from_millis(200));
                Some(srv)
            }
            // 端口被占用时跳过，避免环境问题导致假失败
            Err(_) => None,
        }
    }

    fn http_get(srv: &OnlineServer, path: &str) -> String {
        let port = srv.status().port;
        let mut stream = TcpStream::connect(("127.0.0.1", port)).expect("connect");
        let req = format!("GET {path} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n");
        stream.write_all(req.as_bytes()).expect("write");
        let mut resp = String::new();
        let _ = stream.read_to_string(&mut resp);
        resp
    }

    #[test]
    fn serves_spa_over_http() {
        let Some(mut srv) = boot(21987) else { return };
        let resp = http_get(&srv, "/");
        assert!(resp.contains("200 OK"), "got: {}", &resp[..resp.len().min(160)]);
        assert!(resp.contains("RemindAI"));
        assert!(resp.contains("/app.js"));
        srv.stop();
    }

    #[test]
    fn serves_javascript_with_correct_type() {
        let Some(mut srv) = boot(21988) else { return };
        let resp = http_get(&srv, "/app.js");
        assert!(resp.contains("application/javascript"));
        assert!(resp.contains("WebSocket"));
        srv.stop();
    }

    #[test]
    fn serves_css() {
        let Some(mut srv) = boot(21990) else { return };
        let resp = http_get(&srv, "/style.css");
        assert!(resp.contains("text/css"));
        assert!(resp.contains("--accent"));
        srv.stop();
    }

    #[test]
    fn unknown_path_returns_404() {
        let Some(mut srv) = boot(21989) else { return };
        let resp = http_get(&srv, "/nope");
        assert!(resp.contains("404"));
        srv.stop();
    }

    #[test]
    fn rejects_start_without_token() {
        let mut srv = OnlineServer::new();
        let cfg = OnlineConfig {
            enabled: true,
            port: 21991,
            token: String::new(),
            allowlist: Vec::new(),
            local_no_token: false,
        };
        let err = srv
            .start(cfg, None, std::env::temp_dir().join("remindai-test-sandbox"), None)
            .unwrap_err();
        assert!(err.contains("令牌"));
    }
}

// ───────────────────── 访客鉴权：每 IP 独立令牌 ─────────────────────
//
// 之前只有一枚全局令牌，泄了等于全员泄，也没法单独吊销某人。
// 这几条钉住新规则：令牌按 IP 独立、拉闸只停一个人、白名单为空时用全局令牌兜底。
#[cfg(test)]
mod visitor_auth {
    use super::*;

    fn v(ip: &str, token: &str, paused: bool) -> OnlineVisitor {
        OnlineVisitor {
            ip: ip.into(),
            nickname: String::new(),
            allow_mcp: false,
            allow_skills: false,
            model_ids: vec![],
            token: token.into(),
            paused,
            read_only: true,
        }
    }

    #[test]
    fn each_ip_uses_its_own_token() {
        let list = vec![v("10.0.0.1", "tok-a", false), v("10.0.0.2", "tok-b", false)];

        // A 的令牌只能认成 A
        let a = resolve_visitor(&list, "global", "10.0.0.1", "tok-a", false).unwrap();
        assert_eq!(a.ip, "10.0.0.1");

        // 拿 A 的令牌冒充 B 必须失败
        assert!(resolve_visitor(&list, "global", "10.0.0.2", "tok-a", false).is_err());
    }

    #[test]
    fn paused_visitor_is_rejected_but_others_keep_working() {
        let list = vec![v("10.0.0.1", "tok-a", true), v("10.0.0.2", "tok-b", false)];

        let e = resolve_visitor(&list, "global", "10.0.0.1", "tok-a", false).unwrap_err();
        assert!(e.contains("暂停"), "{e}");

        // 拉闸是单人的，不影响别人
        assert!(resolve_visitor(&list, "global", "10.0.0.2", "tok-b", false).is_ok());
    }

    #[test]
    fn visitor_without_token_cannot_enter() {
        let list = vec![v("10.0.0.1", "", false)];
        let e = resolve_visitor(&list, "global", "10.0.0.1", "", false).unwrap_err();
        assert!(e.contains("还没有分配令牌"), "{e}");
    }

    #[test]
    fn unknown_ip_rejected_when_allowlist_is_not_empty() {
        let list = vec![v("10.0.0.1", "tok-a", false)];
        assert!(resolve_visitor(&list, "global", "10.9.9.9", "global", false).is_err());
    }

    #[test]
    fn local_no_token_only_relaxes_loopback() {
        // 开了开关：回环免令牌
        assert!(resolve_visitor(&[], "global", "127.0.0.1", "", true).is_ok());
        assert!(resolve_visitor(&[], "global", "::1", "", true).is_ok());
        // 同一个开关对局域网地址无效，仍然要令牌
        assert!(resolve_visitor(&[], "global", "192.168.1.9", "", true).is_err());
        // 开关关着，回环也必须带令牌
        assert!(resolve_visitor(&[], "global", "127.0.0.1", "", false).is_err());
    }

    #[test]
    fn local_no_token_still_respects_paused_and_allowlist() {
        let list = vec![v("127.0.0.1", "tok", true)];
        // 已被拉闸的本机条目，即使免令牌也不放行
        assert!(resolve_visitor(&list, "global", "127.0.0.1", "", true).is_err());
    }

    #[test]
    fn empty_allowlist_falls_back_to_global_token_conservatively() {
        let p = resolve_visitor(&[], "global", "10.0.0.9", "global", false).unwrap();
        // 兜底模式必须给最严的权限：只读、无 MCP、无技能
        assert!(p.read_only);
        assert!(!p.allow_mcp);
        assert!(!p.allow_skills);

        assert!(resolve_visitor(&[], "global", "10.0.0.9", "wrong", false).is_err());
    }
}

// ───────────────── /api/models 与 /api/file（页面数据端点）─────────────────
//
// 这两条端点直接关系到「访客能看到什么、能读到什么」：
// 模型列表要按访客白名单过滤，文件预览绝不能越出该访客的沙盒。
#[cfg(test)]
mod api_endpoints {
    use super::*;
    use std::io::Read;
    use std::io::Write;

    fn tmpdir(tag: &str) -> std::path::PathBuf {
        let p = std::env::temp_dir().join(format!(
            "remindai-api-{tag}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&p).unwrap();
        p
    }

    fn boot_with(
        port: u16,
        allowlist: Vec<OnlineVisitor>,
        cards_path: Option<std::path::PathBuf>,
        sandbox: std::path::PathBuf,
    ) -> Option<OnlineServer> {
        let mut srv = OnlineServer::new();
        let cfg = OnlineConfig {
            enabled: true,
            port,
            token: "global".into(),
            allowlist,
            local_no_token: false,
        };
        match srv.start(cfg, None, sandbox, cards_path) {
            Ok(st) => {
                // 等真的能连上再返回，避免抢跑导致的偶发失败
                for _ in 0..100 {
                    if TcpStream::connect(("127.0.0.1", st.port)).is_ok() {
                        break;
                    }
                    std::thread::sleep(Duration::from_millis(20));
                }
                Some(srv)
            }
            Err(_) => None,
        }
    }

    fn get(port: u16, path: &str) -> String {
        let mut stream = TcpStream::connect(("127.0.0.1", port)).expect("connect");
        let req = format!("GET {path} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n");
        stream.write_all(req.as_bytes()).expect("write");
        let mut resp = String::new();
        let _ = stream.read_to_string(&mut resp);
        resp
    }

    fn visitor(ip: &str, token: &str, models: Vec<&str>) -> OnlineVisitor {
        OnlineVisitor {
            ip: ip.into(),
            nickname: String::new(),
            allow_mcp: false,
            allow_skills: false,
            model_ids: models.into_iter().map(|s| s.to_string()).collect(),
            token: token.into(),
            paused: false,
            read_only: true,
        }
    }

    #[test]
    fn models_endpoint_requires_valid_token() {
        let sandbox = tmpdir("tok");
        let Some(mut srv) = boot_with(21988, vec![], None, sandbox) else { return };
        let port = srv.status().port;

        let bad = get(port, "/api/models?token=wrong");
        assert!(bad.contains("401"), "{}", &bad[..bad.len().min(120)]);

        let ok = get(port, "/api/models?token=global");
        assert!(ok.contains("200 OK"), "{}", &ok[..ok.len().min(120)]);

        srv.stop();
    }

    #[test]
    fn models_endpoint_filters_by_visitor_whitelist() {
        let sandbox = tmpdir("models");
        let cards = sandbox.join("model_cards.json");
        std::fs::write(
            &cards,
            serde_json::json!([
                {"id":"a","name":"模型A","modelId":"model-a","baseUrl":"http://x","apiKey":"k","protocol":"openai"},
                {"id":"b","name":"模型B","modelId":"model-b","baseUrl":"http://y","apiKey":"k","protocol":"openai"}
            ])
            .to_string(),
        )
        .unwrap();

        // 访客只被允许 model-a（本机测试里 127.0.0.1 就是 peer_ip）
        let Some(mut srv) = boot_with(
            21989,
            vec![visitor("127.0.0.1", "vt", vec!["model-a"])],
            Some(cards),
            sandbox,
        ) else {
            return;
        };
        let port = srv.status().port;

        let body = get(port, "/api/models?token=vt");
        assert!(body.contains("model-a"), "{}", body);
        assert!(!body.contains("model-b"), "只该看到白名单里的：{body}");

        srv.stop();
    }

    #[test]
    fn file_endpoint_refuses_paths_outside_sandbox() {
        let sandbox = tmpdir("escape");
        let Some(mut srv) = boot_with(21990, vec![], None, sandbox) else { return };
        let port = srv.status().port;

        // 宿主上的真实文件绝对不该被读到
        let outside = "C:/Windows/win.ini";
        let resp = get(
            port,
            &format!("/api/file?token=global&path={}", percent_decode(outside)),
        );
        assert!(
            resp.contains("403") || resp.contains("404"),
            "越界路径必须被拒：{}",
            &resp[..resp.len().min(200)]
        );
        assert!(!resp.to_lowercase().contains("for 16-bit app support"));

        srv.stop();
    }

    #[test]
    fn file_endpoint_serves_text_inside_sandbox() {
        let sandbox = tmpdir("inside");
        // 沙盒目录按 IP 命名，测试里 peer_ip 是 127.0.0.1
        let ip_dir = sandbox.join("127.0.0.1");
        std::fs::create_dir_all(&ip_dir).unwrap();
        std::fs::write(ip_dir.join("hello.md"), "# 你好\n\n这是一份测试文件").unwrap();

        let Some(mut srv) = boot_with(21991, vec![], None, sandbox) else { return };
        let port = srv.status().port;

        let body = get(port, "/api/file?token=global&path=hello.md");
        assert!(body.contains("200 OK"), "{}", &body[..body.len().min(160)]);
        assert!(body.contains("\"kind\":\"text\""), "{body}");
        assert!(body.contains("这是一份测试文件"), "{body}");

        srv.stop();
    }
}

// ───────────────── 在线页面必须具备的能力 ─────────────────
//
// 这几条盯的是「页面到底有没有把功能做进去」：会话持久化、日夜主题、
// 代码块复制、图片保存、文件预览、模型选择。
// 以前页面只有一个消息流，这些全都没有。
#[cfg(test)]
mod spa_features {
    use super::*;

    #[test]
    fn conversations_are_persisted_locally() {
        // 会话列表 + 消息都存在浏览器 localStorage，刷新不丢
        assert!(SPA_JS.contains("remindai_convs"), "会话没有本地持久化");
        assert!(SPA_JS.contains("localStorage.setItem"), "没有写入 localStorage");
        assert!(SPA_JS.contains("convList"), "缺少左侧会话列表");
    }

    #[test]
    fn supports_dark_and_light_themes() {
        assert!(SPA_CSS.contains("data-theme=\"light\""), "缺少浅色主题变量");
        assert!(SPA_CSS.contains("data-theme=\"dark\""), "缺少深色主题变量");
        assert!(SPA_JS.contains("applyTheme"), "没有主题切换逻辑");
    }

    #[test]
    fn renders_code_blocks_with_copy() {
        assert!(SPA_JS.contains("code-copy"), "代码块没有复制按钮");
        assert!(SPA_JS.contains("renderMd"), "没有 Markdown 渲染");
        assert!(SPA_CSS.contains(".code"), "代码块没有样式");
    }

    #[test]
    fn renders_images_and_can_save_them() {
        assert!(SPA_JS.contains("imgTag"), "没有图片渲染");
        assert!(SPA_JS.contains("saveImage"), "图片不能保存");
        assert!(SPA_CSS.contains(".img-wrap .save"), "保存按钮没有样式");
    }

    #[test]
    fn previews_generated_files_in_side_panel() {
        assert!(SPA_JS.contains("/api/file"), "没有文件预览请求");
        assert!(SPA_JS.contains("openPreview"), "没有打开预览的逻辑");
        assert!(SPA_JS.contains("extractFiles"), "没有识别生成文件的逻辑");
        assert!(SPA_CSS.contains(".preview"), "缺少右侧预览面板样式");
    }

    #[test]
    fn reconnects_and_keeps_alive() {
        // 之前的坑：空闲 30 秒被服务端判死，页面只显示「已断开」，发送静默失效
        assert!(SPA_JS.contains("m.auth_failed === true"));
        assert!(SPA_JS.contains("if (ws !== socket) return;"));
        assert!(SPA_JS.contains("reconnectTimer"), "没有自动重连");
        assert!(SPA_JS.contains("heartbeat"), "没有心跳");
        assert!(SPA_JS.contains("'ping'"), "心跳没有实际发送");
    }

    #[test]
    fn can_enter_with_token_in_url() {
        assert!(SPA_JS.contains("adoptHashToken"), "不支持带令牌的链接");
        // 必须走 hash：查询串会进服务端日志
        assert!(SPA_JS.contains("location.hash"), "应当只读 hash");
    }

    #[test]
    fn renders_markdown_tables_with_copy() {
        // 模型很爱用表格，以前会把 | 原样吐出来
        assert!(SPA_JS.contains("tableHtml"), "没有表格渲染");
        assert!(SPA_JS.contains("tbl-copy"), "表格不能复制");
        assert!(SPA_CSS.contains(".tbl th"), "表格没有样式");
    }

    #[test]
    fn self_models_and_history_never_leave_the_visitor_browser() {
        // 别人的密钥不该躺在我机器的磁盘上
        assert!(SPA_JS.contains("remindai_selfmodels"), "自带模型没有本地存储");
        assert!(SPA_JS.contains("self_model:"), "发送时没带自带模型凭据");
        // 会话历史同样只在浏览器
        assert!(SPA_JS.contains("remindai_convs"), "会话没有本地存储");
        // 访客能自己要求删除宿主侧留痕
        assert!(SPA_HTML.contains("purgeBtn"), "缺少清除我的数据按钮");
        assert!(SPA_JS.contains("'purge'"), "没有发送清除请求");
    }

    #[test]
    fn self_model_modal_can_probe_available_models() {
        // 用户不想手打模型名：点「检测」拉列表，再从下拉里挑
        assert!(SPA_HTML.contains("smProbe"), "缺少检测按钮");
        assert!(SPA_HTML.contains("smPick"), "缺少检测结果下拉");
        assert!(SPA_JS.contains("probeModels"), "没有检测逻辑");
        assert!(SPA_JS.contains("/api/probe_models"), "没有调用检测端点");
    }

    #[test]
    fn preview_can_download_files() {
        assert!(SPA_HTML.contains("prevDl"), "预览缺少下载按钮");
        assert!(SPA_JS.contains("previewCache"), "下载拿不到内容");
        assert!(SPA_JS.contains("Blob"), "文本文件无法下载");
    }

    #[test]
    fn visitor_can_bring_own_models() {
        assert!(SPA_HTML.contains("selfModal"), "缺少自带模型弹层");
        assert!(SPA_HTML.contains("smUrl"), "缺少接口地址输入");
        // 自带模型不再"提交给宿主"，而是存在浏览器、随请求带凭据
        assert!(SPA_JS.contains("pushSelfModels"), "没有本地保存逻辑");
        assert!(SPA_JS.contains("remindai_selfmodels"), "没有写本地存储");
    }

    #[test]
    fn lets_visitor_pick_a_model() {
        assert!(SPA_JS.contains("/api/models"), "没有拉取模型列表");
        assert!(SPA_JS.contains("modelSel"), "没有模型下拉框");
        assert!(SPA_JS.contains("model:"), "发送时没有带 model");
    }
}

// ───────────────── 访客自带模型：地址校验与存取 ─────────────────
//
// 访客的请求是**桌面端**发出去的。允许他填任意地址，等于让他借这台机器
// 扫内网（127.0.0.1:6379、192.168.1.1:80 ……）。所以只放行公网主机。
#[cfg(test)]
mod visitor_models {
    use super::*;

    #[test]
    fn accepts_public_https_hosts() {
        assert!(safe_public_url("https://api.openai.com/v1").is_ok());
        assert!(safe_public_url("https://api.deepseek.com").is_ok());
        assert!(safe_public_url("http://1.2.3.4:8080/v1").is_ok());
    }

    #[test]
    fn rejects_loopback_and_private_ranges() {
        for bad in [
            "http://127.0.0.1:6379",
            "http://localhost:11434/v1",
            "http://10.0.0.5/v1",
            "http://192.168.1.1",
            "http://172.16.5.4/v1",
            "http://169.254.1.1",
            "http://0.0.0.0:8080",
        ] {
            assert!(safe_public_url(bad).is_err(), "应当拒绝：{bad}");
        }
    }

    #[test]
    fn rejects_bare_hostnames_and_bad_schemes() {
        assert!(safe_public_url("http://intranet/v1").is_err());
        assert!(safe_public_url("ftp://api.example.com").is_err());
        assert!(safe_public_url("file:///etc/passwd").is_err());
    }

    #[test]
    fn parses_openai_shape() {
        let body = r#"{"object":"list","data":[
            {"id":"gpt-4o-mini","object":"model"},
            {"id":"deepseek-chat","object":"model"}]}"#;
        let got = parse_model_ids(body);
        assert_eq!(got.len(), 2);
        assert_eq!(got[0].0, "gpt-4o-mini");
    }

    #[test]
    fn parses_anthropic_shape_and_strips_prefix() {
        let body = r#"{"data":[
            {"type":"model","id":"claude-sonnet-4","display_name":"Claude Sonnet 4"}]}"#;
        let got = parse_model_ids(body);
        assert_eq!(got[0].0, "claude-sonnet-4");
        assert_eq!(got[0].1, "Claude Sonnet 4");

        let prefixed = r#"{"data":[{"id":"models/gemini-2.0-flash"}]}"#;
        assert_eq!(parse_model_ids(prefixed)[0].0, "gemini-2.0-flash");
    }

    #[test]
    fn dedupes_and_skips_empty() {
        let body = r#"{"data":[{"id":"a"},{"id":"a"},{"id":""},{"name":"b"}]}"#;
        let got = parse_model_ids(body);
        assert_eq!(got.len(), 2);
    }

    #[test]
    fn tolerates_plain_array_and_garbage() {
        assert_eq!(parse_model_ids(r#"["m1","m2"]"#).len(), 2);
        assert!(parse_model_ids("not json").is_empty());
        assert!(parse_model_ids(r#"{"foo":1}"#).is_empty());
    }
}
