//! 对外 HTTP API 服务。
//!
//! V1 有三个端点，V2 全部保留：
//! - `POST /v1/chat/completions` —— OpenAI 协议，跑 RemindAI 自己的 Agent
//! - `POST /v1/messages` —— Anthropic 协议，跑 RemindAI 自己的 Agent
//! - `GET  /v1/models` —— 列出可用模型
//!
//! 实现选择 tiny_http 而不是 axum：只要三个端点，不需要异步框架和中间件栈，
//! 编译快、依赖少。每个请求开一个线程，本地使用完全够。
//!
//! 安全默认：**只绑 127.0.0.1**，必须配 token 才能启动。

use serde::{Deserialize, Serialize};
use std::sync::atomic::{AtomicBool, AtomicU16, Ordering};
use std::sync::{Arc, Mutex};
use tiny_http::{Header, Method, Request, Response, Server};
use crate::gateway::{self, Encoder, PipeReader, Proto};

pub const DEFAULT_PORT: u16 = 1228;

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct ApiServerConfig {
    pub enabled: bool,
    pub port: u16,
    /// 绑定 0.0.0.0 而不是 127.0.0.1（危险，需要用户显式开启）
    pub bind_all: bool,
    pub token: String,
    pub enable_openai: bool,
    pub enable_anthropic: bool,
    #[serde(default)]
    pub allowed_model_ids: Vec<String>,
    /// 上游模型配置：API 服务把请求转发给它
    #[serde(default)]
    pub upstream_base_url: String,
    #[serde(default)]
    pub upstream_api_key: String,
    #[serde(default)]
    pub upstream_model: String,
    /// openai | anthropic —— 上游说哪种协议
    #[serde(default = "default_protocol")]
    pub upstream_protocol: String,

    // ── Agent 模式 ──
    //
    // 关闭时是纯转发（快、可预测、无工具）；
    // 打开后请求交给前端的 AgentLoop，客户端就能用上记忆 / 搜索 / 技能 / MCP。
    #[serde(default)]
    pub use_agent: bool,
    /// none | isolated | shared
    #[serde(default = "default_memory_mode")]
    pub memory_mode: String,
    #[serde(default)]
    pub enable_search: bool,
    #[serde(default)]
    pub skill_names: Vec<String>,
    #[serde(default)]
    pub mcp_server_ids: Vec<String>,
}

fn default_memory_mode() -> String {
    "none".into()
}

fn default_protocol() -> String {
    "openai".into()
}

impl Default for ApiServerConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            port: DEFAULT_PORT,
            bind_all: false,
            token: String::new(),
            enable_openai: true,
            enable_anthropic: true,
            allowed_model_ids: Vec::new(),
            upstream_base_url: String::new(),
            upstream_api_key: String::new(),
            upstream_model: String::new(),
            upstream_protocol: "openai".into(),
            use_agent: false,
            memory_mode: "none".into(),
            enable_search: false,
            skill_names: Vec::new(),
            mcp_server_ids: Vec::new(),
        }
    }
}

#[derive(Serialize, Clone, Debug)]
pub struct ServerStatus {
    pub running: bool,
    pub port: u16,
    pub bind_all: bool,
}

pub struct ApiServer {
    server: Option<Arc<Server>>,
    cfg: Arc<Mutex<ApiServerConfig>>,
    running: Arc<AtomicBool>,
    bound_port: Arc<AtomicU16>,
    /// Agent 模式下的前端桥
    bridge: Arc<crate::agent_bridge::AgentBridge>,
}

impl Default for ApiServer {
    fn default() -> Self {
        Self::new()
    }
}

impl ApiServer {
    pub fn new() -> Self {
        Self {
            server: None,
            cfg: Arc::new(Mutex::new(ApiServerConfig::default())),
            running: Arc::new(AtomicBool::new(false)),
            bound_port: Arc::new(AtomicU16::new(0)),
            bridge: Arc::new(crate::agent_bridge::AgentBridge::new()),
        }
    }

    /// 前端回推 Agent 结果（供 api_push 命令调用）
    pub fn push_agent(
        &self,
        request_id: &str,
        event: crate::agent_bridge::AgentPush,
    ) -> bool {
        self.bridge.push(request_id, event)
    }

    pub fn status(&self) -> ServerStatus {
        ServerStatus {
            running: self.running.load(Ordering::SeqCst),
            port: self.bound_port.load(Ordering::SeqCst),
            bind_all: self.cfg.lock().unwrap().bind_all,
        }
    }

    pub fn stop(&mut self) -> Result<(), String> {
        if let Some(s) = self.server.take() {
            s.unblock();
        }
        self.running.store(false, Ordering::SeqCst);
        self.bound_port.store(0, Ordering::SeqCst);
        // 断开桥：让还在等 Agent 结果的请求立刻失败，而不是干等到超时
        self.bridge.detach();
        Ok(())
    }

    /// 启动服务。校验失败时明确告诉用户缺什么，而不是静默不启动。
    pub fn start(
        &mut self,
        cfg: ApiServerConfig,
        app: tauri::AppHandle,
    ) -> Result<ServerStatus, String> {
        self.start_inner(cfg, Some(app), None)
    }

    /// 带模型卡路径启动：`/v1/models` 会列出这些卡，请求按 model 路由到对应端点。
    pub fn start_with_cards(
        &mut self,
        cfg: ApiServerConfig,
        app: tauri::AppHandle,
        cards_path: std::path::PathBuf,
    ) -> Result<ServerStatus, String> {
        self.start_inner(cfg, Some(app), Some(cards_path))
    }

    /// 同上，但可以不带 AppHandle。
    ///
    /// 网关模式（use_agent = false）根本不需要前端参与，集成测试直接用它起
    /// 一个真服务来打 —— 不用启动整个 Tauri 应用，测试才跑得起来。
    /// port = 0 表示让系统挑一个空闲端口（测试用）。
    pub fn start_inner(
        &mut self,
        cfg: ApiServerConfig,
        app: Option<tauri::AppHandle>,
        cards_path: Option<std::path::PathBuf>,
    ) -> Result<ServerStatus, String> {
        if cfg.token.trim().is_empty() {
            return Err("必须设置访问令牌（token）才能启动服务".into());
        }
        if cfg.port != 0 && cfg.port < 1024 {
            return Err("端口必须 ≥ 1024".into());
        }
        if cfg.use_agent && app.is_none() {
            return Err("Agent 模式需要桌面端在运行".into());
        }

        self.stop()?;
        if let Some(a) = app {
            self.bridge.attach(a);
        }

        let addr = if cfg.bind_all {
            format!("0.0.0.0:{}", cfg.port)
        } else {
            format!("127.0.0.1:{}", cfg.port)
        };

        let server = Server::http(&addr)
            .map_err(|e| format!("监听 {addr} 失败：{e}（端口可能被占用）"))?;
        let server = Arc::new(server);

        let bound = server
            .server_addr()
            .to_ip()
            .map(|a| a.port())
            .unwrap_or(cfg.port);

        let token = cfg.token.clone();
        let enable_openai = cfg.enable_openai;
        let enable_anthropic = cfg.enable_anthropic;
        let bind_all = cfg.bind_all;
        let agent_opts = crate::agent_bridge::AgentOptions {
            memory_mode: cfg.memory_mode.clone(),
            enable_search: cfg.enable_search,
            skill_names: cfg.skill_names.clone(),
            mcp_server_ids: cfg.mcp_server_ids.clone(),
        };
        let use_agent = cfg.use_agent;
        let bridge = self.bridge.clone();
        let upstream = Upstream {
            base_url: cfg.upstream_base_url.clone(),
            api_key: cfg.upstream_api_key.clone(),
            model: cfg.upstream_model.clone(),
            protocol: cfg.upstream_protocol.clone(),
            allowed_models: cfg.allowed_model_ids.clone(),
        };

        *self.cfg.lock().unwrap() = cfg;
        self.running.store(true, Ordering::SeqCst);
        self.bound_port.store(bound, Ordering::SeqCst);

        let srv = server.clone();
        let running = self.running.clone();
        let cards_path = cards_path.map(std::sync::Arc::new);
        std::thread::spawn(move || {
            for request in srv.incoming_requests() {
                if !running.load(Ordering::SeqCst) {
                    break;
                }
                let token = token.clone();
                let up = upstream.clone();
                let bridge = bridge.clone();
                let agent_opts = agent_opts.clone();
                let cards_path = cards_path.clone();
                // 每个请求一个线程：本地场景并发很低，这样最简单也最稳
                std::thread::spawn(move || {
                    handle(
                        request,
                        &token,
                        enable_openai,
                        enable_anthropic,
                        bind_all,
                        &up,
                        use_agent,
                        &bridge,
                        &agent_opts,
                        cards_path.as_deref().map(|p| p.as_path()),
                    );
                });
            }
        });

        self.server = Some(server);
        Ok(self.status())
    }
}

/// 把请求路径归一化成「不带 /api、不带 /v1 前缀」的形式。
///
/// 各家客户端对「Base URL」的理解不一致，同一个服务被拼成四种请求：
///
///   base = http://host:1228       → /v1/models  （客户端自己补 /v1）
///   base = http://host:1228/v1    → /models     （客户端只补 /models）
///   base = http://host:1228/api/v1→ /models
///   base = http://host:1228/api   → /v1/models
///
/// 之前只认 `/v1/models`，于是「base 填到 v1」的客户端能通、
/// 「base 只填到端口」的客户端全 404 —— 用户看到的就是「找不到模型」。
/// 这里把前缀当成可选的，四种拼法都落到同一套路由上。
fn canonical_path(url: &str) -> String {
    let raw = url.split('?').next().unwrap_or("");
    // 尾斜杠容忍：/v1/models/ 和 /v1/models 一样
    let mut p = raw.trim_end_matches('/').to_string();
    if p.is_empty() {
        p = "/".to_string();
    }

    // 去掉 /api 前缀（只剥一次，避免 /api/api 这种被无限剥）
    if let Some(rest) = p.strip_prefix("/api") {
        if rest.is_empty() || rest.starts_with('/') {
            p = if rest.is_empty() { "/".to_string() } else { rest.to_string() };
        }
    }
    // 去掉 /v1 前缀
    if let Some(rest) = p.strip_prefix("/v1") {
        if rest.is_empty() || rest.starts_with('/') {
            p = if rest.is_empty() { "/".to_string() } else { rest.to_string() };
        }
    }
    p
}

fn json_header() -> Header {
    Header::from_bytes(&b"Content-Type"[..], &b"application/json; charset=utf-8"[..]).unwrap()
}

fn respond_json(req: Request, code: u32, body: &serde_json::Value) {
    let text = serde_json::to_string(body).unwrap_or_else(|_| "{}".into());
    let resp = Response::from_string(text)
        .with_status_code(code)
        .with_header(json_header())
        .with_header(
            Header::from_bytes(&b"Access-Control-Allow-Origin"[..], &b"*"[..]).unwrap(),
        );
    let _ = req.respond(resp);
}

#[allow(clippy::too_many_arguments)]
fn handle(
    mut req: Request,
    token: &str,
    enable_openai: bool,
    enable_anthropic: bool,
    bind_all: bool,
    up: &Upstream,
    use_agent: bool,
    bridge: &std::sync::Arc<crate::agent_bridge::AgentBridge>,
    agent_opts: &crate::agent_bridge::AgentOptions,
    cards_path: Option<&std::path::Path>,
) {
    // 模型卡每次都重新读：用户随时可能在设置里增删卡片，
    // 缓存反而会让「刚加的模型刷新不出来」。
    let cards = cards_path.map(load_cards).unwrap_or_default();

    // CORS 预检
    if req.method() == &Method::Options {
        let resp = Response::empty(204)
            .with_header(
                Header::from_bytes(&b"Access-Control-Allow-Origin"[..], &b"*"[..]).unwrap(),
            )
            .with_header(
                Header::from_bytes(
                    &b"Access-Control-Allow-Headers"[..],
                    &b"authorization, content-type, x-api-key, anthropic-version"[..],
                )
                .unwrap(),
            )
            .with_header(
                Header::from_bytes(&b"Access-Control-Allow-Methods"[..], &b"GET, POST, OPTIONS"[..])
                    .unwrap(),
            );
        let _ = req.respond(resp);
        return;
    }

    let url = req.url().to_string();
    // 归一化后：/v1/models 与 /models 等价，/api/v1/... 同理
    let path = canonical_path(&url);

    // 健康检查不需要鉴权
    if path == "/health" {
        respond_json(
            req,
            200,
            &serde_json::json!({"status": "ok", "service": "RemindAI V2"}),
        );
        return;
    }

    // 鉴权：同时接受 Authorization: Bearer 与 x-api-key
    if !authorized(&req, token) {
        respond_json(
            req,
            401,
            &serde_json::json!({
                "error": {
                    "message": "未授权：请在 Authorization: Bearer <token> 或 x-api-key 中携带令牌",
                    "type": "authentication_error"
                }
            }),
        );
        return;
    }

    // IP 白名单只在绑定到 0.0.0.0 时才有意义
    if bind_all {
        // 简化：不在此处实现精确白名单，依赖 token 鉴权
    }

    let method = req.method().clone();
    let is_get = method == Method::Get;
    let is_post = method == Method::Post;

    if is_get && path == "/models" {
        respond_json(
            req,
            200,
            &serde_json::json!({
                "object": "list",
                "data": model_list(&cards, up)
            }),
        );
        return;
    }

    if is_post && path == "/chat/completions" {
        if !enable_openai {
            respond_json(
                req,
                403,
                &serde_json::json!({"error": {"message": "OpenAI 端点未启用"}}),
            );
            return;
        }
        let mut body = String::new();
        let _ = req.as_reader().read_to_string(&mut body);
        handle_openai(req, &body, up, &cards, use_agent, bridge, agent_opts);
        return;
    }

    if is_post && path == "/messages" {
        if !enable_anthropic {
            respond_json(
                req,
                403,
                &serde_json::json!({"error": {"message": "Anthropic 端点未启用"}}),
            );
            return;
        }
        let mut body = String::new();
        let _ = req.as_reader().read_to_string(&mut body);
        handle_anthropic(req, &body, up, &cards, use_agent, bridge, agent_opts);
        return;
    }

    // 归一化之后还以这些开头，说明是 API 命名空间里的未知端点
    if path.starts_with("/models")
        || path.starts_with("/chat/")
        || path.starts_with("/messages")
        || path.starts_with("/completions")
    {
        respond_json(
            req,
            404,
            &serde_json::json!({"error": {
                "message": format!(
                    "未知端点：{url}。支持 /models、/chat/completions、/messages（带不带 /v1 均可）"
                )
            }}),
        );
        return;
    }

    respond_json(
        req,
        404,
        &serde_json::json!({"error": {"message": "未找到该端点"}}),
    );
}


/// `/v1/models` 的返回内容。
///
/// 优先列「模型卡」：用户在设置里配了几个模型，客户端就该看到几个。
/// 配了白名单就只列白名单里的 —— 客户端据此选择，避免选了就被拒。
/// 一张卡都没有时退回上游模型（或占位），至少保证列表非空。
fn model_list(cards: &[CardRoute], up: &Upstream) -> serde_json::Value {
    let allowed = &up.allowed_models;

    // 配了白名单：列表**就是**白名单本身。
    //
    // 不能拿「卡片 ∩ 白名单」来做 —— 白名单里常写的是客户端要用的名字
    // （比如 gpt-4o），它未必对应一张卡，交集会把整张列表清空。
    if !allowed.is_empty() {
        return serde_json::Value::Array(
            allowed
                .iter()
                .map(|id| {
                    let name = cards
                        .iter()
                        .find(|c| &c.model_id == id || &c.id == id)
                        .map(|c| c.name.clone())
                        .unwrap_or_else(|| id.clone());
                    serde_json::json!({
                        "id": id,
                        "object": "model",
                        "owned_by": "remindai",
                        "name": name
                    })
                })
                .collect(),
        );
    }

    // 没配白名单：列全部模型卡（用户配了几个就该看到几个）
    let mut ids: Vec<(String, String)> = Vec::new(); // (id, 展示名)

    for c in cards {
        if ids.iter().any(|(id, _)| id == &c.model_id) {
            continue;
        }
        ids.push((c.model_id.clone(), c.name.clone()));
    }

    // 配置里的上游模型如果不在卡片里，也补进来（纯转发场景会用到）
    if !up.model.is_empty() && !ids.iter().any(|(id, _)| id == &up.model) {
        ids.push((up.model.clone(), up.model.clone()));
    }

    if ids.is_empty() {
        ids.push(("remindai-v2".to_string(), "RemindAI".to_string()));
    }

    serde_json::Value::Array(
        ids.into_iter()
            .map(|(id, name)| {
                serde_json::json!({
                    "id": id,
                    "object": "model",
                    "owned_by": "remindai",
                    "name": name
                })
            })
            .collect(),
    )
}

/// 按客户端协议返回错误体。
///
/// Anthropic 的错误是 `{"type":"error","error":{...}}`，OpenAI 是 `{"error":{...}}`。
/// 形状发错了客户端要么解析失败，要么把错误当成正常响应。
fn respond_err(req: Request, client: Proto, code: u32, message: &str, kind: &str) {
    let body = match client {
        Proto::Anthropic => serde_json::json!({
            "type": "error",
            "error": { "type": kind, "message": message }
        }),
        Proto::OpenAi => serde_json::json!({
            "error": { "message": message, "type": kind }
        }),
    };
    respond_json(req, code, &body);
}

fn authorized(req: &Request, token: &str) -> bool {
    for h in req.headers() {
        let name = h.field.as_str().as_str().to_lowercase();
        let value = h.value.as_str();
        if name == "authorization" {
            if let Some(t) = value.strip_prefix("Bearer ") {
                if t.trim() == token {
                    return true;
                }
            }
        }
        if name == "x-api-key" && value.trim() == token {
            return true;
        }
    }
    false
}

/// OpenAI 兼容端点。
///
/// 语义是**协议转换 + 转发**：接收 OpenAI 格式请求，按上游协议翻译后转发，
/// 再把上游响应翻译回 OpenAI 格式。这样任何支持 OpenAI 协议的客户端
/// （CherryStudio、ChatBox、Open WebUI 等）都能把 RemindAI 当网关用。
fn handle_openai(
    req: Request,
    body: &str,
    up: &Upstream,
    cards: &[CardRoute],
    use_agent: bool,
    bridge: &std::sync::Arc<crate::agent_bridge::AgentBridge>,
    agent_opts: &crate::agent_bridge::AgentOptions,
) {
    let parsed: serde_json::Value = match serde_json::from_str(body) {
        Ok(v) => v,
        Err(e) => {
            respond_json(
                req,
                400,
                &serde_json::json!({"error": {"message": format!("请求体不是合法 JSON：{e}")}}),
            );
            return;
        }
    };

    // 模型白名单：配了白名单就只放行列表里的模型。
    // 放在解析之后、调用上游之前，避免为被拒的请求白花一次上游调用。
    let requested = parsed
        .get("model")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    if !up.model_allowed(&requested) {
        respond_json(
            req,
            403,
            &serde_json::json!({
                "error": {
                    "message": format!("模型 {requested} 不在允许列表内"),
                    "type": "model_not_allowed"
                }
            }),
        );
        return;
    }

    // 上游由「模型」页的模型卡决定：请求的 model 命中哪张卡，就用那张卡的端点。
    // 全局上游只是兜底（新版本里界面不再暴露它，留空即可）。
    let target = resolve_upstream(cards, up, &requested);
    if target.base_url.trim().is_empty() || target.api_key.trim().is_empty() {
        let msg = if requested.trim().is_empty() {
            "请求里没有指定 model，也没有默认上游；请传一个模型 id".to_string()
        } else {
            format!("模型 {requested} 没有可用的上游：请在「模型」页添加对应的模型卡")
        };
        respond_json(req, 503, &serde_json::json!({"error": {"message": msg}}));
        return;
    }

    let model = parsed
        .get("model")
        .and_then(|m| m.as_str())
        .unwrap_or(&target.model)
        .to_string();

    // 客户端要流式：走 SSE，边生成边发
    if parsed.get("stream").and_then(|v| v.as_bool()).unwrap_or(false) {
        stream_response(
            req,
            Proto::OpenAi,
            &model,
            &parsed,
            &target,
            use_agent,
            bridge,
            agent_opts,
        );
        return;
    }

    // 命中模型卡就换用它的端点（中转站 / 官方各自独立）
    match maybe_forward(&target, &parsed, Proto::OpenAi, use_agent, bridge, agent_opts) {
        Ok(norm) => {
            let finish = gateway::finish_for(Proto::OpenAi, &norm.finish);
            let choice = gateway::to_openai_message(&norm, finish);
            let mut choice_obj = choice.as_object().cloned().unwrap_or_default();
            choice_obj.insert("index".into(), serde_json::json!(0));
            respond_json(
                req,
                200,
                &serde_json::json!({
                    "id": format!("chatcmpl-{}", short_id()),
                    "object": "chat.completion",
                    "created": now_secs(),
                    "model": model,
                    "choices": [serde_json::Value::Object(choice_obj)],
                    "usage": {"prompt_tokens": 0, "completion_tokens": 0, "total_tokens": 0}
                }),
            );
        }
        Err(e) => respond_err(req, Proto::OpenAi, 502, &format!("上游调用失败：{e}"), "api_error"),
    }
}

fn handle_anthropic(
    req: Request,
    body: &str,
    up: &Upstream,
    cards: &[CardRoute],
    use_agent: bool,
    bridge: &std::sync::Arc<crate::agent_bridge::AgentBridge>,
    agent_opts: &crate::agent_bridge::AgentOptions,
) {
    let parsed: serde_json::Value = match serde_json::from_str(body) {
        Ok(v) => v,
        Err(e) => {
            respond_json(
                req,
                400,
                &serde_json::json!({"error": {"message": format!("请求体不是合法 JSON：{e}")}}),
            );
            return;
        }
    };

    // 模型白名单：配了白名单就只放行列表里的模型。
    // 放在解析之后、调用上游之前，避免为被拒的请求白花一次上游调用。
    let requested = parsed
        .get("model")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    if !up.model_allowed(&requested) {
        respond_err(
            req,
            Proto::Anthropic,
            403,
            &format!("模型 {requested} 不在允许列表内"),
            "model_not_allowed",
        );
        return;
    }

    let target = resolve_upstream(cards, up, &requested);
    if target.base_url.trim().is_empty() || target.api_key.trim().is_empty() {
        let msg = if requested.trim().is_empty() {
            "请求里没有指定 model，也没有默认上游；请传一个模型 id".to_string()
        } else {
            format!("模型 {requested} 没有可用的上游：请在「模型」页添加对应的模型卡")
        };
        respond_err(req, Proto::Anthropic, 503, &msg, "api_error");
        return;
    }

    let model = parsed
        .get("model")
        .and_then(|m| m.as_str())
        .unwrap_or(&up.model)
        .to_string();

    if parsed.get("stream").and_then(|v| v.as_bool()).unwrap_or(false) {
        let target = resolve_upstream(cards, up, &requested);
        stream_response(
            req,
            Proto::Anthropic,
            &model,
            &parsed,
            &target,
            use_agent,
            bridge,
            agent_opts,
        );
        return;
    }

    let target = resolve_upstream(cards, up, &requested);
    match maybe_forward(&target, &parsed, Proto::Anthropic, use_agent, bridge, agent_opts) {
        Ok(norm) => {
            let finish = gateway::finish_for(Proto::Anthropic, &norm.finish);
            respond_json(
                req,
                200,
                &serde_json::json!({
                    "id": format!("msg_{}", short_id()),
                    "type": "message",
                    "role": "assistant",
                    "model": model,
                    "content": gateway::to_anthropic_content(&norm),
                    "stop_reason": finish,
                    "usage": {"input_tokens": 0, "output_tokens": 0}
                }),
            );
        }
        Err(e) => respond_err(req, Proto::Anthropic, 502, &format!("上游调用失败：{e}"), "api_error"),
    }
}

/// 一张模型卡在网关眼里的样子。
///
/// 为什么要读模型卡：`/v1/models` 以前只返回「配置里那一个上游模型」，
/// 所以用户有三个模型（两个中转站 + 官方）时，客户端只认得出一个，
/// 另外两个显示不出来、也没法选。
///
/// 这里直接在请求时读 model_cards.json（1KB 左右，代价可忽略），
/// 而不是把卡片连同 apiKey 一起塞进 server_cfg.json ——
/// 密钥只存在一处，少一个泄漏面。
#[derive(Clone, Debug)]
pub(crate) struct CardRoute {
    /// 卡片 id（客户端可能拿它当 model 用）
    pub(crate) id: String,
    /// 展示名
    pub(crate) name: String,
    /// 真正发给上游的模型名
    pub(crate) model_id: String,
    pub(crate) base_url: String,
    pub(crate) api_key: String,
    pub(crate) protocol: String,
}

/// 从 model_cards.json 读出可路由的卡片。
///
/// 兼容两种存法：顶层是数组，或 `{ cards: [...] }`。
/// 任何一张卡缺 base_url / api_key 就跳过 —— 拿它去请求只会 401。
pub(crate) fn load_cards(path: &std::path::Path) -> Vec<CardRoute> {
    let text = match std::fs::read_to_string(path) {
        Ok(t) => t,
        Err(_) => return Vec::new(),
    };
    let v: serde_json::Value = match serde_json::from_str(&text) {
        Ok(v) => v,
        Err(_) => return Vec::new(),
    };
    let arr = v
        .as_array()
        .cloned()
        .or_else(|| v.get("cards").and_then(|c| c.as_array()).cloned())
        .unwrap_or_default();

    arr.iter()
        .filter_map(|c| {
            let model_id = c.get("modelId").and_then(|x| x.as_str())?.to_string();
            let base_url = c.get("baseUrl").and_then(|x| x.as_str())?.to_string();
            let api_key = c.get("apiKey").and_then(|x| x.as_str())?.to_string();
            if model_id.trim().is_empty() || base_url.trim().is_empty() || api_key.trim().is_empty()
            {
                return None;
            }
            Some(CardRoute {
                id: c.get("id").and_then(|x| x.as_str()).unwrap_or("").to_string(),
                name: c
                    .get("name")
                    .and_then(|x| x.as_str())
                    .unwrap_or(&model_id)
                    .to_string(),
                model_id,
                base_url,
                api_key,
                protocol: c
                    .get("protocol")
                    .and_then(|x| x.as_str())
                    .unwrap_or("openai")
                    .to_string(),
            })
        })
        .collect()
}

/// 按客户端请求的 model 选上游。
///
/// 命中模型卡就用那张卡的端点/密钥/模型名 —— 这是「三个模型各走各的中转站」
/// 能成立的关键。modelId、卡片 id、卡片名三种写法都认，因为不同客户端
/// 下拉框里显示的可能是其中任意一个。
fn resolve_upstream(cards: &[CardRoute], default: &Upstream, requested: &str) -> Upstream {
    if !requested.is_empty() {
        for c in cards {
            if c.model_id == requested || c.id == requested || c.name == requested {
                return Upstream {
                    base_url: c.base_url.clone(),
                    api_key: c.api_key.clone(),
                    model: c.model_id.clone(),
                    protocol: c.protocol.clone(),
                    allowed_models: default.allowed_models.clone(),
                };
            }
        }
    }
    default.clone()
}

/// 上游配置快照
#[derive(Clone)]
struct Upstream {
    base_url: String,
    api_key: String,
    model: String,
    protocol: String,
    /// 允许客户端请求的模型 id。空 = 不限制。
    allowed_models: Vec<String>,
}

impl Upstream {
    /// 客户端请求的模型是否被允许。
    fn model_allowed(&self, requested: &str) -> bool {
        if self.allowed_models.is_empty() {
            return true;
        }
        // 空字符串（客户端没传模型）也算放行，走默认上游模型
        if requested.is_empty() {
            return true;
        }
        self.allowed_models.iter().any(|m| m == requested)
    }
}


/// 有 Agent 模式就走前端 Agent，否则退回纯转发。
///
/// 两条路径返回同样的 `Result<String, String>`，上层不需要区分。
fn maybe_forward(
    up: &Upstream,
    body: &serde_json::Value,
    client: Proto,
    use_agent: bool,
    bridge: &std::sync::Arc<crate::agent_bridge::AgentBridge>,
    agent_opts: &crate::agent_bridge::AgentOptions,
) -> Result<gateway::NormResponse, String> {
    if !use_agent {
        return forward(up, body, client);
    }
    run_agent(bridge, body, agent_opts)
}

/// 把请求交给前端 AgentLoop，等它跑完返回完整文本。
fn run_agent(
    bridge: &std::sync::Arc<crate::agent_bridge::AgentBridge>,
    body: &serde_json::Value,
    agent_opts: &crate::agent_bridge::AgentOptions,
) -> Result<gateway::NormResponse, String> {
    let messages = body
        .get("messages")
        .cloned()
        .unwrap_or_else(|| serde_json::json!([]));

    let request_id = format!("api_{}", short_id());

    let (text, _finish) = bridge.run(crate::agent_bridge::AgentRequest {
        request_id,
        messages,
        options: agent_opts.clone(),
    })?;

    if text.trim().is_empty() {
        return Err("Agent 没有产出任何文本".into());
    }
    Ok(gateway::NormResponse {
        text,
        tool_calls: vec![],
        finish: "stop".into(),
    })
}

/// 上游协议（配置里是字符串，这里转成枚举）
fn upstream_proto(up: &Upstream) -> Proto {
    Proto::parse(&up.protocol)
}

/// 上游的 URL 与认证头
fn upstream_target(up: &Upstream) -> (String, String, String) {
    if upstream_proto(up) == Proto::Anthropic {
        (
            normalize_anthropic_url(&up.base_url),
            "x-api-key".to_string(),
            up.api_key.clone(),
        )
    } else {
        (
            normalize_openai_url(&up.base_url),
            "Authorization".to_string(),
            format!("Bearer {}", up.api_key),
        )
    }
}

/// 非流式转发：请求交给网关改写，响应按上游协议抽文本。
fn forward(
    up: &Upstream,
    body: &serde_json::Value,
    client: Proto,
) -> Result<gateway::NormResponse, String> {
    let upstream = upstream_proto(up);
    let payload = gateway::build_upstream_payload(client, body, &up.model, false);
    let (url, header, value) = upstream_target(up);

    let resp = crate::outbound::agent().post(&url)
        .set("Content-Type", "application/json")
        .set(&header, &value)
        .timeout(std::time::Duration::from_secs(120))
        .send_json(payload);

    let resp = match resp {
        Ok(r) => r,
        Err(ureq::Error::Status(code, r)) => {
            let text = r.into_string().unwrap_or_default();
            return Err(format!("HTTP {code}: {}", truncate(&text, 400)));
        }
        Err(e) => return Err(e.to_string()),
    };

    let json: serde_json::Value = resp
        .into_json()
        .map_err(|e| format!("解析上游响应失败：{e}"))?;
    Ok(gateway::parse_response(upstream, &json))
}

/// 流式转发（或流式跑 Agent），按客户端协议编码成 SSE。
///
/// 结构：这里立刻把 200 + text/event-stream 的头发出去，
/// 真正的数据由一个工作线程边生成边塞进 mpsc，PipeReader 边读边写。
/// 这样客户端能像对接原生厂商一样看到逐字输出。
#[allow(clippy::too_many_arguments)]
fn stream_response(
    req: Request,
    client: Proto,
    model: &str,
    body: &serde_json::Value,
    up: &Upstream,
    use_agent: bool,
    bridge: &std::sync::Arc<crate::agent_bridge::AgentBridge>,
    agent_opts: &crate::agent_bridge::AgentOptions,
) {
    let (tx, rx) = std::sync::mpsc::channel::<Vec<u8>>();
    let model_owned = model.to_string();
    let body_owned = body.clone();
    let up_owned = up.clone();
    let bridge_owned = bridge.clone();
    let opts_owned = agent_opts.clone();

    std::thread::spawn(move || {
        let mut enc = Encoder::new(client, &model_owned);
        let start = enc.start();
        if !start.is_empty() {
            let _ = tx.send(start.into_bytes());
        }

        if use_agent {
            let mut finish = "stop".to_string();
            let messages = body_owned
                .get("messages")
                .cloned()
                .unwrap_or_else(|| serde_json::json!([]));
            let res = bridge_owned.run_stream(
                crate::agent_bridge::AgentRequest {
                    request_id: format!("api_{}", short_id()),
                    messages,
                    options: opts_owned,
                },
                |tok| {
                    let frame = enc.text(tok);
                    if !frame.is_empty() {
                        let _ = tx.send(frame.into_bytes());
                    }
                },
            );
            match res {
                Ok((_, fr)) => {
                    if !fr.is_empty() {
                        finish = fr;
                    }
                }
                Err(e) => {
                    let _ = tx.send(enc.error(&e).into_bytes());
                    return;
                }
            }
            let _ = tx.send(enc.end(&finish).into_bytes());
            return;
        }

        let upstream = upstream_proto(&up_owned);
        let payload = gateway::build_upstream_payload(client, &body_owned, &up_owned.model, true);
        let (url, header, value) = upstream_target(&up_owned);

        let resp = crate::outbound::agent().post(&url)
            .set("Content-Type", "application/json")
            .set(&header, &value)
            .timeout(std::time::Duration::from_secs(300))
            .send_json(payload);

        match resp {
            Ok(r) => {
                let reader = std::io::BufReader::new(r.into_reader());
                let mut finish = "stop".to_string();
                gateway::pump_sse(reader, upstream, |data| {
                    if let Some(delta) = gateway::decode_line(upstream, data) {
                        match delta {
                            gateway::Delta::Text(t) => {
                                let frame = enc.text(&t);
                                if !frame.is_empty() {
                                    let _ = tx.send(frame.into_bytes());
                                }
                            }
                            gateway::Delta::ToolStart { index, id, name } => {
                                let frame = enc.tool_start(index, &id, &name);
                                if !frame.is_empty() {
                                    let _ = tx.send(frame.into_bytes());
                                }
                            }
                            gateway::Delta::ToolArgs { index, partial } => {
                                let frame = enc.tool_args(index, &partial);
                                if !frame.is_empty() {
                                    let _ = tx.send(frame.into_bytes());
                                }
                            }
                            gateway::Delta::ToolStop { index } => {
                                let frame = enc.tool_stop(index);
                                if !frame.is_empty() {
                                    let _ = tx.send(frame.into_bytes());
                                }
                            }
                            gateway::Delta::Done { finish: f } => {
                                // 空串表示「只是终止标记」，保留之前帧里的原因
                                if !f.is_empty() {
                                    finish = f;
                                }
                            }
                        }
                    }
                });
                let mapped = gateway::finish_for(client, gateway::canonical_finish(&finish));
                let end = enc.end(mapped);
                if !end.is_empty() {
                    let _ = tx.send(end.into_bytes());
                }
            }
            Err(e) => {
                let msg = match e {
                    ureq::Error::Status(code, r) => {
                        let text = r.into_string().unwrap_or_default();
                        format!("上游 HTTP {code}: {}", truncate(&text, 300))
                    }
                    other => other.to_string(),
                };
                let _ = tx.send(enc.error(&msg).into_bytes());
            }
        }
    });

    let headers = vec![
        Header::from_bytes(&b"Content-Type"[..], &b"text/event-stream; charset=utf-8"[..]).unwrap(),
        Header::from_bytes(&b"Cache-Control"[..], &b"no-cache"[..]).unwrap(),
        Header::from_bytes(&b"Connection"[..], &b"keep-alive"[..]).unwrap(),
        Header::from_bytes(&b"Access-Control-Allow-Origin"[..], &b"*"[..]).unwrap(),
    ];
    let resp = Response::new(
        200.into(),
        headers,
        PipeReader::new(rx),
        None,
        None,
    );
    let _ = req.respond(resp);
}

fn normalize_openai_url(base: &str) -> String {
    let t = base.trim().trim_end_matches('/');
    if t.ends_with("/chat/completions") {
        t.to_string()
    } else if t.ends_with("/v1") {
        format!("{t}/chat/completions")
    } else {
        format!("{t}/v1/chat/completions")
    }
}

fn normalize_anthropic_url(base: &str) -> String {
    let t = base.trim().trim_end_matches('/');
    if t.ends_with("/messages") {
        t.to_string()
    } else if t.ends_with("/v1") {
        format!("{t}/messages")
    } else {
        format!("{t}/v1/messages")
    }
}

fn truncate(s: &str, n: usize) -> String {
    if s.chars().count() <= n {
        s.to_string()
    } else {
        s.chars().take(n).collect::<String>() + "…"
    }
}

fn now_secs() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn short_id() -> String {
    let n = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    format!("{:x}{:04x}", n & 0xffff_ffff, (n >> 32) & 0xffff)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn up(allowed: Vec<&str>, model: &str) -> Upstream {
        Upstream {
            base_url: "http://x".into(),
            api_key: "k".into(),
            model: model.into(),
            protocol: "openai".into(),
            allowed_models: allowed.into_iter().map(|s| s.to_string()).collect(),
        }
    }

    #[test]
    fn empty_whitelist_allows_everything() {
        let u = up(vec![], "gpt-4");
        assert!(u.model_allowed("anything"));
        assert!(u.model_allowed(""));
    }

    #[test]
    fn whitelist_rejects_models_not_listed() {
        let u = up(vec!["gpt-4", "claude-3"], "gpt-4");
        assert!(u.model_allowed("gpt-4"));
        assert!(u.model_allowed("claude-3"));
        assert!(!u.model_allowed("gpt-3.5"));
    }

    #[test]
    fn empty_requested_model_falls_back_to_upstream() {
        let u = up(vec!["gpt-4"], "gpt-4");
        // 客户端没传 model 时走默认上游模型，不该被拒
        assert!(u.model_allowed(""));
    }

    #[test]
    fn model_list_uses_whitelist_when_present() {
        let u = up(vec!["a", "b"], "upstream-model");
        let list = model_list(&[], &u);
        let ids: Vec<&str> = list
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v.get("id").unwrap().as_str().unwrap())
            .collect();
        assert_eq!(ids, vec!["a", "b"]);
    }

    #[test]
    fn model_list_falls_back_to_upstream_model() {
        let u = up(vec![], "upstream-model");
        let list = model_list(&[], &u);
        let ids: Vec<&str> = list
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v.get("id").unwrap().as_str().unwrap())
            .collect();
        assert_eq!(ids, vec!["upstream-model"]);
    }

    #[test]
    fn model_list_has_placeholder_when_nothing_configured() {
        let u = up(vec![], "");
        let list = model_list(&[], &u);
        assert_eq!(list.as_array().unwrap().len(), 1);
        assert_eq!(
            list[0].get("id").unwrap().as_str().unwrap(),
            "remindai-v2"
        );
    }

    #[test]
    fn config_default_is_locked_down() {
        let c = ApiServerConfig::default();
        assert!(!c.enabled);
        assert!(!c.bind_all);
        assert!(c.token.is_empty());
        assert!(c.allowed_model_ids.is_empty());
    }
}


// ───────────────────────── 端到端测试 ─────────────────────────
//
// 这些测试会**真的起一个 HTTP 服务**，上游是一个本地 mock，
// 用 ureq 当客户端打进去。覆盖 4 个组合 × 流式/非流式，
// 而不是只测纯函数 —— 之前的问题是「函数都对，接起来不通」。
#[cfg(test)]
mod e2e {
    use super::*;
    use std::io::Write;
    use std::thread;

    /// 起一个 mock 上游，行为由 `mode` 决定
    fn mock_upstream(mode: &'static str) -> u16 {
        let server = Server::http("127.0.0.1:0").unwrap();
        let port = server.server_addr().to_ip().unwrap().port();

        thread::spawn(move || {
            for mut req in server.incoming_requests() {
                let mut body = String::new();
                let _ = req.as_reader().read_to_string(&mut body);
                let wants_stream = body.contains("\"stream\":true");
                let is_anthropic = req.url().contains("/messages");

                in_thread(mode, wants_stream, is_anthropic, req);
            }
        });

        port
    }

    fn in_thread(mode: &'static str, stream: bool, anthropic: bool, mut req: Request) {
        if !stream {
            let body = if anthropic {
                serde_json::json!({
                    "id": "msg_1", "type": "message", "role": "assistant",
                    "content": [{"type": "text", "text": mode}],
                    "stop_reason": "end_turn"
                })
            } else {
                serde_json::json!({
                    "id": "cmpl_1", "object": "chat.completion",
                    "choices": [{"index":0,"message":{"role":"assistant","content":mode},"finish_reason":"stop"}]
                })
            };
            respond_json_simple(req, 200, &body);
            return;
        }

        // 流式：分两段发，验证我们是真的边收边转
        let (a, b) = mode.split_at(1);
        let mut out = String::new();
        if anthropic {
            out.push_str("event: message_start\ndata: {\"type\":\"message_start\",\"message\":{\"id\":\"msg_1\",\"type\":\"message\",\"role\":\"assistant\",\"content\":[]}}\n\n");
            out.push_str(&format!("event: content_block_delta\ndata: {{\"type\":\"content_block_delta\",\"index\":0,\"delta\":{{\"type\":\"text_delta\",\"text\":\"{a}\"}}}}\n\n"));
            out.push_str(&format!("event: content_block_delta\ndata: {{\"type\":\"content_block_delta\",\"index\":0,\"delta\":{{\"type\":\"text_delta\",\"text\":\"{b}\"}}}}\n\n"));
            out.push_str("event: message_delta\ndata: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"end_turn\"}}\n\n");
            out.push_str("event: message_stop\ndata: {\"type\":\"message_stop\"}\n\n");
        } else {
            out.push_str(&format!("data: {{\"choices\":[{{\"delta\":{{\"content\":\"{a}\"}}}}]}}\n\n"));
            out.push_str(&format!("data: {{\"choices\":[{{\"delta\":{{\"content\":\"{b}\"}}}}]}}\n\n"));
            out.push_str("data: {\"choices\":[{\"delta\":{},\"finish_reason\":\"stop\"}]}\n\n");
            out.push_str("data: [DONE]\n\n");
        }

        let header = Header::from_bytes(&b"Content-Type"[..], &b"text/event-stream"[..]).unwrap();
        let resp = Response::from_string(out).with_status_code(200).with_header(header);
        let _ = req.respond(resp);
    }

    fn respond_json_simple(req: Request, code: u32, body: &serde_json::Value) {
        let text = serde_json::to_string(body).unwrap();
        let resp = Response::from_string(text)
            .with_status_code(code)
            .with_header(json_header());
        let _ = req.respond(resp);
    }

    fn cfg_for(up_port: u16, prot: &str) -> ApiServerConfig {
        ApiServerConfig {
            enabled: true,
            port: 0,
            bind_all: false,
            token: "t0k3n".into(),
            enable_openai: true,
            enable_anthropic: true,
            allowed_model_ids: vec![],
            upstream_base_url: format!("http://127.0.0.1:{up_port}"),
            upstream_api_key: "sk-test".into(),
            upstream_model: "mock-model".into(),
            upstream_protocol: prot.into(),
            ..Default::default()
        }
    }

    fn start(cfg: ApiServerConfig) -> (ApiServer, u16) {
        let mut srv = ApiServer::new();
        let st = srv.start_inner(cfg, None, None).expect("启动失败");
        (srv, st.port)
    }

    fn post(port: u16, path: &str, body: serde_json::Value) -> String {
        let url = format!("http://127.0.0.1:{port}{path}");
        let resp = ureq::post(&url)
            .set("Authorization", "Bearer t0k3n")
            .set("Content-Type", "application/json")
            .send_json(body);
        match resp {
            Ok(r) => r.into_string().unwrap(),
            Err(ureq::Error::Status(code, r)) => {
                panic!("HTTP {code}: {}", r.into_string().unwrap_or_default())
            }
            Err(e) => panic!("请求失败：{e}"),
        }
    }

    #[test]
    fn openai_client_openai_upstream_nonstream() {
        let up = mock_upstream("OK");
        let (mut srv, port) = start(cfg_for(up, "openai"));
        let body = post(
            port,
            "/v1/chat/completions",
            serde_json::json!({"model":"mock-model","messages":[{"role":"user","content":"hi"}]}),
        );
        assert!(body.contains("\"content\":\"OK\""), "unexpected: {body}");
        srv.stop().unwrap();
    }

    #[test]
    fn openai_client_openai_upstream_stream() {
        let up = mock_upstream("OK");
        let (mut srv, port) = start(cfg_for(up, "openai"));
        let body = post(
            port,
            "/v1/chat/completions",
            serde_json::json!({
                "model":"mock-model","stream":true,
                "messages":[{"role":"user","content":"hi"}]
            }),
        );
        // 两段文本都要在流里，且以 [DONE] 收尾
        assert!(body.contains("data: "), "没有 SSE 帧：{body}");
        assert!(body.contains("\"content\":\"O\""), "缺第一段：{body}");
        assert!(body.contains("\"content\":\"K\""), "缺第二段：{body}");
        assert!(body.contains("[DONE]"), "缺结束帧：{body}");
        srv.stop().unwrap();
    }

    #[test]
    fn anthropic_client_openai_upstream_stream() {
        // 客户端说 Anthropic，上游只会 OpenAI：这是最容易漏的一条链路
        let up = mock_upstream("OK");
        let (mut srv, port) = start(cfg_for(up, "openai"));
        let body = post(
            port,
            "/v1/messages",
            serde_json::json!({
                "model":"claude-3","max_tokens":64,"stream":true,
                "messages":[{"role":"user","content":"hi"}]
            }),
        );
        assert!(body.contains("event: message_start"), "缺 message_start：{body}");
        assert!(body.contains("content_block_delta"), "缺增量事件：{body}");
        assert!(body.contains("\"text\":\"O\""), "缺第一段：{body}");
        assert!(body.contains("event: message_stop"), "缺结束事件：{body}");
        srv.stop().unwrap();
    }

    #[test]
    fn openai_client_anthropic_upstream_stream() {
        // 反过来：客户端说 OpenAI，上游是 Anthropic
        let up = mock_upstream("OK");
        let (mut srv, port) = start(cfg_for(up, "anthropic"));
        let body = post(
            port,
            "/v1/chat/completions",
            serde_json::json!({
                "model":"mock-model","stream":true,
                "messages":[{"role":"user","content":"hi"}]
            }),
        );
        assert!(body.contains("\"content\":\"O\""), "缺第一段：{body}");
        assert!(body.contains("[DONE]"), "缺结束帧：{body}");
        srv.stop().unwrap();
    }

    #[test]
    fn anthropic_client_anthropic_upstream_nonstream() {
        let up = mock_upstream("OK");
        let (mut srv, port) = start(cfg_for(up, "anthropic"));
        let body = post(
            port,
            "/v1/messages",
            serde_json::json!({
                "model":"claude-3","max_tokens":64,
                "messages":[{"role":"user","content":"hi"}]
            }),
        );
        assert!(body.contains("\"type\":\"message\""), "unexpected: {body}");
        assert!(body.contains("\"text\":\"OK\""), "unexpected: {body}");
        srv.stop().unwrap();
    }

    #[test]
    fn unauthorized_is_rejected() {
        let up = mock_upstream("OK");
        let (mut srv, port) = start(cfg_for(up, "openai"));
        let url = format!("http://127.0.0.1:{port}/v1/chat/completions");
        let err = ureq::post(&url)
            .set("Authorization", "Bearer wrong")
            .send_json(serde_json::json!({"messages":[]}));
        match err {
            Err(ureq::Error::Status(code, _)) => assert_eq!(code, 401),
            other => panic!("应当 401，实际 {other:?}"),
        }
        srv.stop().unwrap();
    }

    #[test]
    fn models_endpoint_lists_upstream_model() {
        let up = mock_upstream("OK");
        let (mut srv, port) = start(cfg_for(up, "openai"));
        let url = format!("http://127.0.0.1:{port}/v1/models");
        let body = ureq::get(&url)
            .set("Authorization", "Bearer t0k3n")
            .call()
            .unwrap()
            .into_string()
            .unwrap();
        assert!(body.contains("mock-model"), "unexpected: {body}");
        srv.stop().unwrap();
    }

    #[test]
    fn disabled_endpoint_returns_403() {
        let up = mock_upstream("OK");
        let mut cfg = cfg_for(up, "openai");
        cfg.enable_anthropic = false;
        let (mut srv, port) = start(cfg);
        let url = format!("http://127.0.0.1:{port}/v1/messages");
        match ureq::post(&url)
            .set("Authorization", "Bearer t0k3n")
            .send_json(serde_json::json!({"messages":[]}))
        {
            Err(ureq::Error::Status(code, _)) => assert_eq!(code, 403),
            other => panic!("应当 403，实际 {other:?}"),
        }
        srv.stop().unwrap();
    }
}

#[cfg(test)]
mod error_shape {
    use super::*;
    use std::sync::mpsc;

    /// 起一个只回错误的上游，验证两个协议的 502 错误体形状
    fn failing_upstream() -> u16 {
        let server = Server::http("127.0.0.1:0").unwrap();
        let port = server.server_addr().to_ip().unwrap().port();
        std::thread::spawn(move || {
            for req in server.incoming_requests() {
                let resp = Response::from_string("boom").with_status_code(500);
                let _ = req.respond(resp);
            }
        });
        port
    }

    fn start(prot: &str) -> (ApiServer, u16) {
        let up = failing_upstream();
        let cfg = ApiServerConfig {
            enabled: true,
            port: 0,
            bind_all: false,
            token: "t".into(),
            enable_openai: true,
            enable_anthropic: true,
            allowed_model_ids: vec![],
            upstream_base_url: format!("http://127.0.0.1:{up}"),
            upstream_api_key: "k".into(),
            upstream_model: "m".into(),
            upstream_protocol: prot.into(),
            ..Default::default()
        };
        let mut srv = ApiServer::new();
        let st = srv.start_inner(cfg, None, None).unwrap();
        // 等监听就绪，避免偶发 connection refused
        for _ in 0..100 {
            if std::net::TcpStream::connect(("127.0.0.1", st.port)).is_ok() {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        (srv, st.port)
    }

    #[test]
    fn openai_error_uses_openai_shape() {
        let (mut srv, port) = start("openai");
        let url = format!("http://127.0.0.1:{port}/v1/chat/completions");
        let body = match ureq::post(&url)
            .set("Authorization", "Bearer t")
            .send_json(serde_json::json!({"messages": [{"role":"user","content":"hi"}]}))
        {
            Err(ureq::Error::Status(_, r)) => r.into_string().unwrap(),
            Ok(r) => r.into_string().unwrap(),
            Err(e) => panic!("{e}"),
        };
        assert!(body.contains("\"error\""), "{body}");
        // OpenAI 形状没有顶层 type
        assert!(!body.contains("\"type\":\"error\""), "不该是 Anthropic 形状：{body}");
        srv.stop().unwrap();
        let _ = mpsc::channel::<u8>(); // 保持导入被使用
    }

    #[test]
    fn anthropic_error_uses_anthropic_shape() {
        let (mut srv, port) = start("anthropic");
        let url = format!("http://127.0.0.1:{port}/v1/messages");
        let body = match ureq::post(&url)
            .set("Authorization", "Bearer t")
            .send_json(serde_json::json!({"max_tokens": 8, "messages": [{"role":"user","content":"hi"}]}))
        {
            Err(ureq::Error::Status(_, r)) => r.into_string().unwrap(),
            Ok(r) => r.into_string().unwrap(),
            Err(e) => panic!("{e}"),
        };
        assert!(body.contains("\"type\":\"error\""), "缺 Anthropic 错误形状：{body}");
        assert!(body.contains("\"message\""), "{body}");
        srv.stop().unwrap();
    }
}

// ───────────────────────── 工具调用的端到端测试 ─────────────────────────
//
// 单独一组：工具调用在流式里是「分片累加」，两家的分片方式完全不同，
// 光靠纯函数测试证明不了拼起来的形状对不对。
#[cfg(test)]
mod tool_e2e {
    use super::*;
    use std::io::Write;
    use std::thread;

    /// 上游只回一个工具调用（文本为空），可流式可非流式
    fn mock_tool_upstream(anthropic: bool) -> u16 {
        let server = Server::http("127.0.0.1:0").unwrap();
        let port = server.server_addr().to_ip().unwrap().port();

        thread::spawn(move || {
            for mut req in server.incoming_requests() {
                let mut body = String::new();
                let _ = req.as_reader().read_to_string(&mut body);
                let stream = body.contains("\"stream\":true");

                if !stream {
                    let json = if anthropic {
                        serde_json::json!({
                            "id": "msg_1", "type": "message", "role": "assistant",
                            "content": [{"type": "tool_use", "id": "toolu_1",
                                         "name": "get_weather", "input": {"city": "北京"}}],
                            "stop_reason": "tool_use"
                        })
                    } else {
                        serde_json::json!({
                            "id": "cmpl_1", "object": "chat.completion",
                            "choices": [{
                                "index": 0,
                                "message": {
                                    "role": "assistant", "content": null,
                                    "tool_calls": [{
                                        "id": "call_1", "type": "function",
                                        "function": {"name": "get_weather",
                                                     "arguments": "{\"city\":\"北京\"}"}
                                    }]
                                },
                                "finish_reason": "tool_calls"
                            }]
                        })
                    };
                    let resp = Response::from_string(serde_json::to_string(&json).unwrap())
                        .with_status_code(200)
                        .with_header(json_header());
                    let _ = req.respond(resp);
                    continue;
                }

                let out = if anthropic {
                    concat!(
                        "event: message_start\ndata: {\"type\":\"message_start\",\"message\":{\"id\":\"msg_1\",\"type\":\"message\",\"role\":\"assistant\",\"content\":[]}}\n\n",
                        "event: content_block_start\ndata: {\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"tool_use\",\"id\":\"toolu_1\",\"name\":\"get_weather\",\"input\":{}}}\n\n",
                        "event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"input_json_delta\",\"partial_json\":\"{\\\"city\\\":\"}}\n\n",
                        "event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"input_json_delta\",\"partial_json\":\"\\\"北京\\\"}\"}}\n\n",
                        "event: content_block_stop\ndata: {\"type\":\"content_block_stop\",\"index\":0}\n\n",
                        "event: message_delta\ndata: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"tool_use\"}}\n\n",
                        "event: message_stop\ndata: {\"type\":\"message_stop\"}\n\n"
                    )
                } else {
                    concat!(
                        "data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"call_1\",\"type\":\"function\",\"function\":{\"name\":\"get_weather\",\"arguments\":\"\"}}]}}]}\n\n",
                        "data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"function\":{\"arguments\":\"{\\\"city\\\":\"}}]}}]}\n\n",
                        "data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"function\":{\"arguments\":\"\\\"北京\\\"}\"}}]}}]}\n\n",
                        "data: {\"choices\":[{\"delta\":{},\"finish_reason\":\"tool_calls\"}]}\n\n",
                        "data: [DONE]\n\n"
                    )
                };

                let header =
                    Header::from_bytes(&b"Content-Type"[..], &b"text/event-stream"[..]).unwrap();
                let resp = Response::from_string(out).with_status_code(200).with_header(header);
                let _ = req.respond(resp);
            }
        });

        port
    }

    fn start(upstream_protocol: &str) -> (ApiServer, u16) {
        let up = mock_tool_upstream(upstream_protocol == "anthropic");
        let cfg = ApiServerConfig {
            enabled: true,
            port: 0,
            bind_all: false,
            token: "t".into(),
            enable_openai: true,
            enable_anthropic: true,
            allowed_model_ids: vec![],
            upstream_base_url: format!("http://127.0.0.1:{up}"),
            upstream_api_key: "k".into(),
            upstream_model: "m".into(),
            upstream_protocol: upstream_protocol.into(),
            ..Default::default()
        };
        let mut srv = ApiServer::new();
        let st = srv.start_inner(cfg, None, None).unwrap();
        (srv, st.port)
    }

    fn post(port: u16, path: &str, body: serde_json::Value) -> String {
        let url = format!("http://127.0.0.1:{port}{path}");
        match ureq::post(&url)
            .set("Authorization", "Bearer t")
            .send_json(body)
        {
            Ok(r) => r.into_string().unwrap(),
            Err(ureq::Error::Status(code, r)) => {
                panic!("HTTP {code}: {}", r.into_string().unwrap_or_default())
            }
            Err(e) => panic!("{e}"),
        }
    }

    #[test]
    fn openai_client_streams_tool_calls_from_openai_upstream() {
        let (mut srv, port) = start("openai");
        let body = post(
            port,
            "/v1/chat/completions",
            serde_json::json!({
                "model": "m", "stream": true,
                "messages": [{"role": "user", "content": "北京天气"}]
            }),
        );
        assert!(body.contains("\"tool_calls\""), "{body}");
        assert!(body.contains("get_weather"), "{body}");
        // 两段参数分片要能拼出完整 JSON
        assert!(body.contains("\\\"city\\\":"), "{body}");
        assert!(body.contains("\\\"北京\\\""), "{body}");
        assert!(body.contains("\"finish_reason\":\"tool_calls\""), "{body}");
        srv.stop().unwrap();
    }

    #[test]
    fn anthropic_client_streams_tool_use_from_openai_upstream() {
        // 最关键的转换：OpenAI 的 tool_calls 分片 → Anthropic 的 tool_use 块
        let (mut srv, port) = start("openai");
        let body = post(
            port,
            "/v1/messages",
            serde_json::json!({
                "model": "m", "max_tokens": 64, "stream": true,
                "messages": [{"role": "user", "content": "北京天气"}]
            }),
        );
        assert!(body.contains("\"type\":\"tool_use\""), "{body}");
        assert!(body.contains("get_weather"), "{body}");
        assert!(body.contains("input_json_delta"), "{body}");
        assert!(body.contains("content_block_stop"), "{body}");
        assert!(body.contains("\"stop_reason\":\"tool_use\""), "{body}");
        srv.stop().unwrap();
    }

    #[test]
    fn openai_client_streams_tool_calls_from_anthropic_upstream() {
        let (mut srv, port) = start("anthropic");
        let body = post(
            port,
            "/v1/chat/completions",
            serde_json::json!({
                "model": "m", "stream": true,
                "messages": [{"role": "user", "content": "北京天气"}]
            }),
        );
        assert!(body.contains("\"tool_calls\""), "{body}");
        assert!(body.contains("get_weather"), "{body}");
        assert!(body.contains("\"finish_reason\":\"tool_calls\""), "{body}");
        srv.stop().unwrap();
    }

    #[test]
    fn anthropic_client_gets_tool_use_nonstream_from_openai_upstream() {
        let (mut srv, port) = start("openai");
        let body = post(
            port,
            "/v1/messages",
            serde_json::json!({
                "model": "m", "max_tokens": 64,
                "messages": [{"role": "user", "content": "北京天气"}]
            }),
        );
        let v: serde_json::Value = serde_json::from_str(&body).unwrap();
        assert_eq!(v["content"][0]["type"], "tool_use", "{body}");
        assert_eq!(v["content"][0]["name"], "get_weather");
        assert_eq!(v["content"][0]["input"]["city"], "北京");
        assert_eq!(v["stop_reason"], "tool_use");
        srv.stop().unwrap();
    }

    #[test]
    fn openai_client_gets_tool_calls_nonstream_from_anthropic_upstream() {
        let (mut srv, port) = start("anthropic");
        let body = post(
            port,
            "/v1/chat/completions",
            serde_json::json!({
                "model": "m",
                "messages": [{"role": "user", "content": "北京天气"}]
            }),
        );
        let v: serde_json::Value = serde_json::from_str(&body).unwrap();
        let calls = &v["choices"][0]["message"]["tool_calls"];
        assert_eq!(calls[0]["function"]["name"], "get_weather", "{body}");
        assert!(calls[0]["function"]["arguments"]
            .as_str()
            .unwrap()
            .contains("北京"));
        assert_eq!(v["choices"][0]["finish_reason"], "tool_calls");
        srv.stop().unwrap();
    }
}

// ───────────────────────── 模型白名单的端到端测试 ─────────────────────────
#[cfg(test)]
mod whitelist_e2e {
    use super::*;
    use std::io::Write;
    use std::thread;

    /// 上游永远返回固定文本，用来验证「请求有没有被放行到上游」
    fn mock_upstream() -> u16 {
        let server = Server::http("127.0.0.1:0").unwrap();
        let port = server.server_addr().to_ip().unwrap().port();
        thread::spawn(move || {
            for req in server.incoming_requests() {
                let body = serde_json::json!({
                    "choices": [{"index":0,"message":{"role":"assistant","content":"ok"},"finish_reason":"stop"}]
                });
                let resp = Response::from_string(serde_json::to_string(&body).unwrap())
                    .with_status_code(200)
                    .with_header(json_header());
                let _ = req.respond(resp);
            }
        });
        port
    }

    fn start_with(allowed: Vec<&str>) -> (ApiServer, u16) {
        let up = mock_upstream();
        let cfg = ApiServerConfig {
            enabled: true,
            port: 0,
            bind_all: false,
            token: "t".into(),
            enable_openai: true,
            enable_anthropic: true,
            allowed_model_ids: allowed.into_iter().map(|s| s.to_string()).collect(),
            upstream_base_url: format!("http://127.0.0.1:{up}"),
            upstream_api_key: "k".into(),
            upstream_model: "upstream-model".into(),
            upstream_protocol: "openai".into(),
            ..Default::default()
        };
        let mut srv = ApiServer::new();
        let st = srv.start_inner(cfg, None, None).unwrap();
        (srv, st.port)
    }

    fn get_models(port: u16) -> String {
        ureq::get(&format!("http://127.0.0.1:{port}/v1/models"))
            .set("Authorization", "Bearer t")
            .call()
            .unwrap()
            .into_string()
            .unwrap()
    }

    #[test]
    fn models_endpoint_lists_only_whitelisted() {
        let (mut srv, port) = start_with(vec!["a-model", "b-model"]);
        let body = get_models(port);
        assert!(body.contains("a-model"), "{body}");
        assert!(body.contains("b-model"), "{body}");
        // 上游模型本身没在白名单里，就不该出现在列表里
        assert!(!body.contains("upstream-model"), "{body}");
        srv.stop().unwrap();
    }

    #[test]
    fn empty_whitelist_allows_everything_and_lists_upstream_model() {
        let (mut srv, port) = start_with(vec![]);
        let body = get_models(port);
        assert!(body.contains("upstream-model"), "{body}");
        srv.stop().unwrap();
    }

    #[test]
    fn request_with_model_outside_whitelist_is_rejected() {
        let (mut srv, port) = start_with(vec!["a-model"]);
        let url = format!("http://127.0.0.1:{port}/v1/chat/completions");
        let res = ureq::post(&url)
            .set("Authorization", "Bearer t")
            .send_json(serde_json::json!({
                "model": "other-model",
                "messages": [{"role": "user", "content": "hi"}]
            }));
        match res {
            Err(ureq::Error::Status(code, _)) => assert_eq!(code, 403),
            other => panic!("白名单外的模型应当 403，实际 {other:?}"),
        }
        srv.stop().unwrap();
    }

    #[test]
    fn request_with_whitelisted_model_passes() {
        let (mut srv, port) = start_with(vec!["a-model"]);
        let url = format!("http://127.0.0.1:{port}/v1/chat/completions");
        let res = ureq::post(&url)
            .set("Authorization", "Bearer t")
            .send_json(serde_json::json!({
                "model": "a-model",
                "messages": [{"role": "user", "content": "hi"}]
            }));
        match res {
            Ok(r) => assert!(r.into_string().unwrap().contains("ok")),
            Err(e) => panic!("白名单内的模型不该被拒：{e:?}"),
        }
        srv.stop().unwrap();
    }
}

#[cfg(test)]
mod path_alias {
    use super::canonical_path;

    #[test]
    fn strips_optional_v1_prefix() {
        assert_eq!(canonical_path("/v1/models"), "/models");
        assert_eq!(canonical_path("/models"), "/models");
        assert_eq!(canonical_path("/v1/chat/completions"), "/chat/completions");
        assert_eq!(canonical_path("/chat/completions"), "/chat/completions");
    }

    #[test]
    fn strips_optional_api_prefix() {
        assert_eq!(canonical_path("/api/v1/models"), "/models");
        assert_eq!(canonical_path("/api/models"), "/models");
        assert_eq!(canonical_path("/api/v1/messages"), "/messages");
    }

    #[test]
    fn tolerates_trailing_slash_and_query() {
        assert_eq!(canonical_path("/v1/models/"), "/models");
        assert_eq!(canonical_path("/models?x=1"), "/models");
    }

    #[test]
    fn leaves_other_paths_alone() {
        assert_eq!(canonical_path("/health"), "/health");
        assert_eq!(canonical_path("/"), "/");
        // 只剥一次，不做递归
        assert_eq!(canonical_path("/api/api/models"), "/api/models");
    }

    #[test]
    fn does_not_eat_prefixes_that_merely_start_with_v1() {
        // /v10/... 不是 /v1 前缀
        assert_eq!(canonical_path("/v10/models"), "/v10/models");
    }
}

// ───────────────────────── 模型卡路由 ─────────────────────────
//
// 这段对应实际故障：用户有三个模型（两个中转站 + 官方），客户端只认得出一个。
// 原因是 /v1/models 只返回配置里的那一个上游模型，且请求永远发往同一个端点。
#[cfg(test)]
mod card_routing {
    use super::*;

    /// 等服务真的开始 accept 再发请求。
    ///
    /// 之前直接 start_inner 后立刻 GET，监听线程偶尔还没就绪，
    /// 表现为「偶发 connection refused」—— 测试本身没问题，是抢跑了。
    fn wait_ready(port: u16) {
        for _ in 0..100 {
            if std::net::TcpStream::connect(("127.0.0.1", port)).is_ok() {
                return;
            }
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        panic!("服务 2 秒内没有开始监听 {port}");
    }

    use std::io::Write;
    use std::thread;

    /// 起一个只会喊出自己名字的 mock 上游，用来判断请求进了哪个端点
    fn mock_named(label: &'static str) -> u16 {
        let server = Server::http("127.0.0.1:0").unwrap();
        let port = server.server_addr().to_ip().unwrap().port();
        thread::spawn(move || {
            for req in server.incoming_requests() {
                let body = serde_json::json!({
                    "choices": [{"index":0,"message":{"role":"assistant","content":label},"finish_reason":"stop"}]
                });
                let resp = Response::from_string(serde_json::to_string(&body).unwrap())
                    .with_status_code(200)
                    .with_header(json_header());
                let _ = req.respond(resp);
            }
        });
        port
    }

    /// 写一份临时 model_cards.json，返回路径
    fn write_cards(cards: serde_json::Value) -> std::path::PathBuf {
        let mut p = std::env::temp_dir();
        p.push(format!(
            "remindai-cards-{}-{}.json",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::write(&p, serde_json::to_string(&cards).unwrap()).unwrap();
        p
    }

    fn start_with_cards(cards_path: &std::path::Path, upstream: u16) -> (ApiServer, u16) {
        let cfg = ApiServerConfig {
            enabled: true,
            port: 0,
            bind_all: false,
            token: "t".into(),
            enable_openai: true,
            enable_anthropic: true,
            allowed_model_ids: vec![],
            upstream_base_url: format!("http://127.0.0.1:{upstream}"),
            upstream_api_key: "k".into(),
            upstream_model: "default-model".into(),
            upstream_protocol: "openai".into(),
            ..Default::default()
        };
        let mut srv = ApiServer::new();
        let st = srv
            .start_inner(cfg, None, Some(cards_path.to_path_buf()))
            .unwrap();
        wait_ready(st.port);
        (srv, st.port)
    }

    /// 起服务，但**全局上游留空**。
    ///
    /// 这就是现在的默认状态：界面不再让用户填上游，模型来源只有模型卡。
    fn start_without_global_upstream(cards_path: &std::path::Path) -> (ApiServer, u16) {
        let cfg = ApiServerConfig {
            enabled: true,
            port: 0,
            bind_all: false,
            token: "t".into(),
            enable_openai: true,
            enable_anthropic: true,
            allowed_model_ids: vec![],
            upstream_base_url: String::new(),
            upstream_api_key: String::new(),
            upstream_model: String::new(),
            upstream_protocol: "openai".into(),
            ..Default::default()
        };
        let mut srv = ApiServer::new();
        let st = srv
            .start_inner(cfg, None, Some(cards_path.to_path_buf()))
            .unwrap();
        wait_ready(st.port);
        (srv, st.port)
    }

    #[test]
    fn cards_work_without_any_global_upstream() {
        // 删掉界面上的「上游模型」之后，只要请求的 model 能命中一张卡，
        // 就必须照常工作 —— 之前这里会因为全局上游为空直接 503。
        let relay = mock_named("FROM-CARD-ONLY");
        let cards = write_cards(serde_json::json!([
            {"id":"c1","name":"中转A","modelId":"relay-a",
             "baseUrl":format!("http://127.0.0.1:{relay}"),"apiKey":"k1","protocol":"openai"}
        ]));
        let (mut srv, port) = start_without_global_upstream(&cards);

        let resp = ureq::post(&format!("http://127.0.0.1:{port}/v1/chat/completions"))
            .set("Authorization", "Bearer t")
            .set("Content-Type", "application/json")
            .send_string(
                &serde_json::json!({
                    "model": "relay-a",
                    "messages": [{"role":"user","content":"hi"}]
                })
                .to_string(),
            );

        let resp = resp.expect("没有全局上游时按卡转发应当成功");
        assert_eq!(resp.status(), 200);
        let body = resp.into_string().unwrap();
        assert!(body.contains("FROM-CARD-ONLY"), "没有走到卡的上游：{body}");

        srv.stop().unwrap();
        let _ = std::fs::remove_file(&cards);
    }

    #[test]
    fn unknown_model_says_add_a_card() {
        // 没命中任何卡、也没有全局上游 → 503，且提示要用户去「模型」页加卡，
        // 而不是含糊的「未配置上游」。
        let cards = write_cards(serde_json::json!([
            {"id":"c1","name":"中转A","modelId":"relay-a",
             "baseUrl":"http://127.0.0.1:1","apiKey":"k1","protocol":"openai"}
        ]));
        let (mut srv, port) = start_without_global_upstream(&cards);

        let err = ureq::post(&format!("http://127.0.0.1:{port}/v1/chat/completions"))
            .set("Authorization", "Bearer t")
            .set("Content-Type", "application/json")
            .send_string(
                &serde_json::json!({
                    "model": "no-such-model",
                    "messages": [{"role":"user","content":"hi"}]
                })
                .to_string(),
            );

        let body = match err {
            Err(ureq::Error::Status(code, resp)) => {
                assert_eq!(code, 503);
                resp.into_string().unwrap()
            }
            other => panic!("应当返回 503，实际：{:?}", other.map(|r| r.status())),
        };
        assert!(body.contains("模型卡"), "提示里应指引去加模型卡：{body}");

        srv.stop().unwrap();
        let _ = std::fs::remove_file(&cards);
    }

    #[test]
    fn models_lists_every_card() {
        let up = mock_named("default");
        let cards = write_cards(serde_json::json!([
            {"id":"c1","name":"中转A","modelId":"relay-a","baseUrl":"http://127.0.0.1:1","apiKey":"k1","protocol":"openai"},
            {"id":"c2","name":"官方","modelId":"official-b","baseUrl":"http://127.0.0.1:2","apiKey":"k2","protocol":"openai"}
        ]));
        let (mut srv, port) = start_with_cards(&cards, up);

        let body = ureq::get(&format!("http://127.0.0.1:{port}/models"))
            .set("Authorization", "Bearer t")
            .call()
            .unwrap()
            .into_string()
            .unwrap();

        assert!(body.contains("relay-a"), "缺第一张卡：{body}");
        assert!(body.contains("official-b"), "缺第二张卡：{body}");
        // 展示名也要带上，客户端下拉框会显示它
        assert!(body.contains("中转A"), "{body}");

        srv.stop().unwrap();
        let _ = std::fs::remove_file(&cards);
    }

    #[test]
    fn request_routes_to_the_card_endpoint() {
        // 两张卡各指一个 mock，请求 model 写哪张就应当打到哪个端点
        let relay = mock_named("FROM-RELAY");
        let official = mock_named("FROM-OFFICIAL");
        let cards = write_cards(serde_json::json!([
            {"id":"c1","name":"中转A","modelId":"relay-a",
             "baseUrl":format!("http://127.0.0.1:{relay}"),"apiKey":"k1","protocol":"openai"},
            {"id":"c2","name":"官方","modelId":"official-b",
             "baseUrl":format!("http://127.0.0.1:{official}"),"apiKey":"k2","protocol":"openai"}
        ]));
        let (mut srv, port) = start_with_cards(&cards, relay);

        let post = |model: &str| -> String {
            ureq::post(&format!("http://127.0.0.1:{port}/chat/completions"))
                .set("Authorization", "Bearer t")
                .send_json(serde_json::json!({
                    "model": model,
                    "messages": [{"role": "user", "content": "hi"}]
                }))
                .unwrap()
                .into_string()
                .unwrap()
        };

        assert!(post("relay-a").contains("FROM-RELAY"));
        assert!(post("official-b").contains("FROM-OFFICIAL"));

        srv.stop().unwrap();
        let _ = std::fs::remove_file(&cards);
    }

    #[test]
    fn unknown_model_falls_back_to_default_upstream() {
        let def = mock_named("FROM-DEFAULT");
        let cards = write_cards(serde_json::json!([
            {"id":"c1","name":"中转A","modelId":"relay-a",
             "baseUrl":"http://127.0.0.1:1","apiKey":"k1","protocol":"openai"}
        ]));
        let (mut srv, port) = start_with_cards(&cards, def);

        let body = ureq::post(&format!("http://127.0.0.1:{port}/chat/completions"))
            .set("Authorization", "Bearer t")
            .send_json(serde_json::json!({
                "model": "something-else",
                "messages": [{"role": "user", "content": "hi"}]
            }))
            .unwrap()
            .into_string()
            .unwrap();
        assert!(body.contains("FROM-DEFAULT"), "{body}");

        srv.stop().unwrap();
        let _ = std::fs::remove_file(&cards);
    }
}
