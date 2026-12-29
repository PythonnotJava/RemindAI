// RemindAI V2.0 主进程入口
//
// 职责边界：
// - Rust 侧只做「系统能力」：文件、进程、工作区、技能符号链接、SQLite、MCP stdio、HTTP 服务
// - 所有 Agent 逻辑（循环、LLM、工具编排、记忆/知识库的语义决策）都在前端 TS 里
//   这样插件系统将来可以在前端做热插拔，不需要重编译 Rust

mod outbound;
mod llm_stream;
mod agent_bridge;
mod gateway;
mod api_server;
mod commands_memory;
mod capture;
mod input;
mod commands_capture;
mod commands_log;
mod commands_office;
mod commands_online;
mod commands_system;
mod updates;
mod extensions;
mod version_switch;
mod export;

mod db;
mod fs_ops;
mod knowledge;
mod mcp;
mod mcp_remote;
mod qdrant;
mod office;
mod online;
mod tray;
mod proc;
mod foreground;
mod adb;
mod bins;
mod builtin_skills;
mod workspace;

use crate::proc::Quiet;
use std::path::PathBuf;
use std::sync::Mutex;

use api_server::{ApiServer, ApiServerConfig, ServerStatus};
use commands_memory::AppDb;
use mcp::{McpConnectResult, McpManager, McpServerConfig, McpToolDef};
use proc::JobManager;
use serde::Serialize;
use tauri::{Emitter, Manager};

/// 应用级状态
pub(crate) struct AppState {
    root: Mutex<PathBuf>,
    jobs: JobManager,
    /// 用 Arc 是为了能把「调用 MCP 工具」这种可能很慢的操作
    /// 丢进 spawn_blocking，而不必占住主线程。
    mcp: std::sync::Arc<McpManager>,
    api: Mutex<ApiServer>,
    qdrant: qdrant::QdrantManager,
}

#[derive(Serialize)]
struct ApiResult<T> {
    ok: bool,
    data: Option<T>,
    error: Option<String>,
}

fn ok<T: Serialize>(data: T) -> ApiResult<T> {
    ApiResult { ok: true, data: Some(data), error: None }
}

fn err<T: Serialize>(e: String) -> ApiResult<T> {
    ApiResult { ok: false, data: None, error: Some(e) }
}

pub(crate) fn root_of(state: &tauri::State<'_, AppState>) -> PathBuf {
    state.root.lock().unwrap().clone()
}

// ───────────────────────────── 工作区 ─────────────────────────────

#[tauri::command]
fn list_workspaces(state: tauri::State<'_, AppState>) -> ApiResult<Vec<workspace::WorkspaceRecord>> {
    match workspace::load_workspaces(&root_of(&state)) {
        Ok(v) => ok(v),
        Err(e) => err(e),
    }
}

#[tauri::command]
fn import_workspace(
    state: tauri::State<'_, AppState>,
    path: String,
    name: Option<String>,
) -> ApiResult<workspace::WorkspaceRecord> {
    match workspace::import_workspace(&root_of(&state), &path, name) {
        Ok(v) => ok(v),
        Err(e) => err(e),
    }
}

#[tauri::command]
fn rename_workspace(
    state: tauri::State<'_, AppState>,
    id: String,
    name: String,
) -> ApiResult<bool> {
    match workspace::rename_workspace(&root_of(&state), &id, &name) {
        Ok(()) => ok(true),
        Err(e) => err(e),
    }
}

#[tauri::command]
fn remove_workspace(state: tauri::State<'_, AppState>, id: String) -> ApiResult<bool> {
    match workspace::remove_workspace(&root_of(&state), &id) {
        Ok(()) => ok(true),
        Err(e) => err(e),
    }
}

// ───────────────────────────── 技能 ─────────────────────────────

#[tauri::command]
fn list_skills(workspace: String) -> ApiResult<Vec<workspace::SkillLink>> {
    match workspace::list_skills(&PathBuf::from(workspace)) {
        Ok(v) => ok(v),
        Err(e) => err(e),
    }
}

#[tauri::command]
fn link_skill(workspace: String, target: String) -> ApiResult<workspace::SkillLink> {
    match workspace::link_skill(&PathBuf::from(workspace), &target) {
        Ok(v) => ok(v),
        Err(e) => err(e),
    }
}

#[tauri::command]
fn unlink_skill(workspace: String, name: String) -> ApiResult<bool> {
    match workspace::unlink_skill(&PathBuf::from(workspace), &name) {
        Ok(()) => ok(true),
        Err(e) => err(e),
    }
}

#[tauri::command]
fn read_skill_body(workspace: String, name: String) -> ApiResult<String> {
    match workspace::read_skill_body(&PathBuf::from(workspace), &name) {
        Ok(v) => ok(v),
        Err(e) => err(e),
    }
}

// ───────────────────────────── 文件系统 ─────────────────────────────

/// 读绝对路径的文件。
///
/// 与 fs_read 的区别：fs_read 受工作区边界限制，这个不受限。
/// 用于「用户显式选择的外部文件」——比如导入知识库时选的文件。
/// 之所以敢放开：调用方是系统文件选择框，用户在那一刻明确授权了这个路径。
#[derive(serde::Serialize)]
struct FileStat {
    size: u64,
    is_file: bool,
}

/// 只取文件元信息，不读内容。
/// 前端添加附件时用它显示大小，避免为了拿 size 把整个文件读一遍。
#[tauri::command]
fn fs_stat(path: String) -> ApiResult<FileStat> {
    let p = PathBuf::from(&path);
    match std::fs::metadata(&p) {
        Ok(m) => ok(FileStat {
            size: m.len(),
            is_file: m.is_file(),
        }),
        Err(e) => err(format!("读取 {path} 失败：{e}")),
    }
}

#[tauri::command]
fn fs_read_absolute(path: String, max_bytes: Option<u64>) -> ApiResult<String> {
    let p = PathBuf::from(&path);
    if !p.is_file() {
        return err(format!("不是文件：{path}"));
    }
    let limit = max_bytes.unwrap_or(8 * 1024 * 1024);
    match std::fs::metadata(&p) {
        Ok(m) if m.len() > limit => {
            // 超大文件只读前面一部分，避免把内存吃光
            match std::fs::read(&p) {
                Ok(bytes) => {
                    let slice = &bytes[..(limit as usize).min(bytes.len())];
                    ok(String::from_utf8_lossy(slice).to_string())
                }
                Err(e) => err(e.to_string()),
            }
        }
        _ => match std::fs::read_to_string(&p) {
            Ok(v) => ok(v),
            Err(e) => err(format!("读取失败（可能不是文本文件）：{e}")),
        },
    }
}

#[tauri::command]
fn fs_read(
    workspace: String,
    path: String,
    start_line: Option<usize>,
    end_line: Option<usize>,
) -> ApiResult<fs_ops::ReadOut> {
    match fs_ops::read_file(&PathBuf::from(workspace), &path, start_line, end_line) {
        Ok(v) => ok(v),
        Err(e) => err(e.to_string()),
    }
}

#[tauri::command]
fn fs_write(
    workspace: String,
    path: String,
    content: String,
    mode: Option<String>,
) -> ApiResult<u64> {
    let m = mode.unwrap_or_else(|| "overwrite".to_string());
    match fs_ops::write_file(&PathBuf::from(workspace), &path, &content, &m) {
        Ok(v) => ok(v),
        Err(e) => err(e.to_string()),
    }
}

#[tauri::command]
fn fs_delete(workspace: String, path: String) -> ApiResult<bool> {
    match fs_ops::delete_path(&PathBuf::from(workspace), &path) {
        Ok(()) => ok(true),
        Err(e) => err(e.to_string()),
    }
}

#[tauri::command]
fn fs_list(workspace: String, path: String) -> ApiResult<Vec<fs_ops::Entry>> {
    match fs_ops::list_dir(&PathBuf::from(workspace), &path) {
        Ok(v) => ok(v),
        Err(e) => err(e.to_string()),
    }
}

#[tauri::command(async)]
fn fs_search(
    workspace: String,
    pattern: String,
    glob: Option<String>,
    max_results: Option<usize>,
) -> ApiResult<Vec<fs_ops::SearchHit>> {
    match fs_ops::search(
        &PathBuf::from(workspace),
        &pattern,
        glob.as_deref(),
        max_results.unwrap_or(80),
    ) {
        Ok(v) => ok(v),
        Err(e) => err(e.to_string()),
    }
}

// ───────────────────────────── 进程 ─────────────────────────────

/// 执行一条 shell 命令并等它结束。
///
/// 必须是 async：同步的 `#[tauri::command]` 跑在主线程上，一条要跑几十上百秒的
/// 子进程会把窗口消息泵堵死 —— 表现就是标题栏「未响应」、关闭按钮点不动。
/// 真正的等待丢进阻塞线程池，主线程继续处理消息。
#[tauri::command]
async fn shell_exec(
    job_id: Option<String>,
    workspace: String,
    command: String,
    timeout_ms: Option<u64>,
) -> ApiResult<proc::ExecOut> {
    let ws = PathBuf::from(workspace);
    let timeout = timeout_ms.unwrap_or(120_000);
    match tauri::async_runtime::spawn_blocking(move || {
        let job = foreground::Job::register(job_id)?;
        proc::exec(&job, &ws, &command, timeout)
    }).await {
        Ok(Ok(v)) => ok(v),
        Ok(Err(e)) => err(e),
        Err(e) => err(format!("执行线程异常：{e}")),
    }
}

#[tauri::command]
fn shell_exec_background(
    state: tauri::State<'_, AppState>,
    workspace: String,
    command: String,
) -> ApiResult<String> {
    match proc::exec_background(&state.jobs, &PathBuf::from(workspace), &command) {
        Ok(v) => ok(v),
        Err(e) => err(e),
    }
}

#[tauri::command]
fn shell_job_output(
    state: tauri::State<'_, AppState>,
    id: String,
    tail_bytes: Option<u64>,
) -> ApiResult<String> {
    match proc::job_output(&state.jobs, &id, tail_bytes.unwrap_or(16_000)) {
        Ok(v) => ok(v),
        Err(e) => err(e),
    }
}

#[tauri::command]
fn shell_job_kill(state: tauri::State<'_, AppState>, id: String) -> ApiResult<bool> {
    match proc::job_kill(&state.jobs, &id) {
        Ok(()) => ok(true),
        Err(e) => err(e),
    }
}

/// 查后台任务状态：子进程 PID / 是否还活着 / 退出码 / 日志路径。
#[tauri::command]
fn shell_job_info(state: tauri::State<'_, AppState>, id: String) -> ApiResult<proc::JobInfo> {
    match proc::job_info(&state.jobs, &id) {
        Ok(v) => ok(v),
        Err(e) => err(e),
    }
}

/// RemindAI 自己的 PID（给 Agent 排查「正在跑的到底是不是我」用）。
#[tauri::command]
fn app_pid() -> ApiResult<u32> {
    ok(std::process::id())
}

// ───────────────────────────── ADB（手机自测） ─────────────────────────────

/// `adb devices -l`
#[tauri::command(async)]
fn adb_devices() -> ApiResult<Vec<adb::AdbDevice>> {
    match adb::devices() {
        Ok(v) => ok(v),
        Err(e) => err(e),
    }
}

/// 跑一条 adb 命令：`adb [-s serial] <argv…>`（不过 shell，参数原样传）
#[tauri::command]
async fn adb_run(
    job_id: Option<String>,
    serial: Option<String>,
    argv: Vec<String>,
    timeout_ms: Option<u64>,
) -> ApiResult<proc::ExecOut> {
    match tauri::async_runtime::spawn_blocking(move || {
        let job = foreground::Job::register(job_id)?;
        adb::run_for(&job, serial.as_deref(), &argv, timeout_ms.unwrap_or(60_000))
    }).await {
        Ok(Ok(v)) => ok(v),
        Ok(Err(e)) => err(e),
        Err(e) => err(e.to_string()),
    }
}

/// 抓手机屏：`adb exec-out screencap -p` → PNG 落盘
#[tauri::command(async)]
fn adb_screenshot(serial: Option<String>, out_path: String) -> ApiResult<adb::AdbShot> {
    match adb::screenshot(serial.as_deref(), std::path::Path::new(&out_path)) {
        Ok(v) => ok(v),
        Err(e) => err(e),
    }
}

/// Android/JDK 环境：ANDROID_HOME、JAVA_HOME、adb 位置、SDK 里装了哪些 platform/build-tools
#[tauri::command]
fn android_env() -> ApiResult<adb::AndroidEnv> {
    ok(adb::env_info())
}

/// 在某个目录下找 `*.apk`（按修改时间新到旧）—— adb_install 的「不用给路径」靠它
#[tauri::command(async)]
fn adb_find_apks(root: String, max_depth: Option<u32>) -> ApiResult<Vec<adb::ApkInfo>> {
    ok(adb::find_apks(
        std::path::Path::new(&root),
        max_depth.unwrap_or(6) as usize,
    ))
}

/// 读 APK 的包名 / 版本 / 启动 Activity（走 aapt；没 aapt 返回 null）
#[tauri::command]
fn apk_badging(path: String) -> ApiResult<Option<adb::ApkBadging>> {
    match adb::apk_badging(std::path::Path::new(&path)) {
        Ok(v) => ok(v),
        Err(e) => err(e),
    }
}

/// 手机当前界面状态：前台 App/Activity、焦点窗口、分辨率密度、亮屏/锁屏
#[tauri::command(async)]
fn adb_ui_state(serial: Option<String>) -> ApiResult<adb::AdbUiState> {
    match adb::ui_state(serial.as_deref()) {
        Ok(v) => ok(v),
        Err(e) => err(e),
    }
}

/// 列当前界面的控件（uiautomator dump）：文字 / content-desc / resource-id + bounds + center
#[tauri::command(async)]
fn adb_ui_dump(serial: Option<String>) -> ApiResult<Vec<adb::UiNode>> {
    match adb::ui_dump(serial.as_deref()) {
        Ok(v) => ok(v),
        Err(e) => err(e),
    }
}

// ───────────────────────────── 通用存储 ─────────────────────────────


/// 退出前的收尾：把外部子进程与监听端口都关掉。
///
/// 为什么必须显式做：`app.exit(0)` 走的是 std::process::exit 语义，
/// 不会跑任何析构函数 —— 包括 McpManager 的 Drop。
/// 不显式清理的话，用户从托盘退出后 Python MCP 服务器会变成孤儿进程，
/// 一直留在后台，下次启动还会因为端口/资源被占而失败。
fn shutdown_resources(app: &tauri::AppHandle) {
    if let Some(state) = app.try_state::<AppState>() {
        // MCP 子进程
        state.mcp.disconnect_all();
        // 内置 Qdrant 也一并停掉，否则会留下一个占用端口和磁盘的孤儿进程
        let _ = state.qdrant.stop();
        // 对外 API 服务
        if let Ok(mut api) = state.api.lock() {
            api.stop();
        }
    }
    if let Some(online) = app.try_state::<commands_online::OnlineState>() {
        if let Ok(mut srv) = online.0.lock() {
            srv.stop();
        }
    }
}

/// 真正退出应用。前端在用户选择「退出」时调用。
#[tauri::command]
fn online_users(
    state: tauri::State<'_, commands_online::OnlineState>,
) -> ApiResult<Vec<online::OnlineUser>> {
    match state.0.lock() {
        Ok(srv) => ok(srv.users()),
        Err(e) => err(format!("读取在线用户失败：{e}")),
    }
}

#[tauri::command]
fn online_kick(
    state: tauri::State<'_, commands_online::OnlineState>,
    id: String,
) -> ApiResult<bool> {
    match state.0.lock() {
        Ok(srv) => ok(srv.kick(&id)),
        Err(e) => err(format!("踢出失败：{e}")),
    }
}

#[tauri::command]
fn online_set_paused(
    state: tauri::State<'_, commands_online::OnlineState>,
    paused: bool,
) -> ApiResult<online::OnlineStatus> {
    match state.0.lock() {
        Ok(srv) => {
            srv.set_paused(paused);
            ok(srv.status())
        }
        Err(e) => err(format!("切换失败：{e}")),
    }
}

#[tauri::command]
fn online_set_allowlist(
    state: tauri::State<'_, commands_online::OnlineState>,
    list: Vec<online::OnlineVisitor>,
) -> ApiResult<bool> {
    match state.0.lock() {
        Ok(srv) => {
            srv.set_allowlist(list);
            ok(true)
        }
        Err(e) => err(format!("保存白名单失败：{e}")),
    }
}

#[tauri::command]
fn app_exit(app: tauri::AppHandle) {
    shutdown_resources(&app);
    app.exit(0);
}

/// 隐藏到托盘。前端在用户选择「最小化到托盘」时调用。
#[tauri::command]
fn app_minimize_to_tray(app: tauri::AppHandle) -> ApiResult<bool> {
    match app.get_webview_window("main") {
        Some(w) => match w.hide() {
            Ok(()) => ok(true),
            Err(e) => err(e.to_string()),
        },
        None => err("找不到主窗口".to_string()),
    }
}

#[tauri::command]
fn store_read(state: tauri::State<'_, AppState>, key: String) -> ApiResult<String> {
    let p = root_of(&state).join(format!("{key}.json"));
    if !p.exists() {
        return ok(String::new());
    }
    match std::fs::read_to_string(&p) {
        Ok(v) => ok(v),
        Err(e) => err(e.to_string()),
    }
}

#[tauri::command]
fn store_write(state: tauri::State<'_, AppState>, key: String, value: String) -> ApiResult<bool> {
    let root = root_of(&state);
    if let Err(e) = std::fs::create_dir_all(&root) {
        return err(e.to_string());
    }
    match std::fs::write(root.join(format!("{key}.json")), value) {
        Ok(()) => ok(true),
        Err(e) => err(e.to_string()),
    }
}

// 注意：凡是会阻塞的命令（网络请求等）都必须声明为 async。
// Tauri 的同步命令跑在主线程上 —— 之前生图命令同步跑 23 秒，
// 整个窗口就冻结 23 秒（拖不动、鼠标一直是忙）。
// async 命令交给异步运行时，主线程不受影响。
//
/// 通用 HTTP 请求（任意方法 + 自定义头 + 可选 body）。
///
/// 网页搜索是纯 HTTP，本来在 JS 里 fetch 就行 —— 但本机 webview
/// 发不出外部请求（连 example.com 都失败），所以所有出网都要经过这里。
/// 返回 { status, body }，由前端自己判断成功与否。
#[tauri::command]
async fn http_request(
    method: String,
    url: String,
    headers: serde_json::Value,
    body: String,
    timeout_secs: Option<u64>,
) -> ApiResult<serde_json::Value> {
    if !url.starts_with("http://") && !url.starts_with("https://") {
        return err("只支持 http/https".to_string());
    }

    let m = method.to_uppercase();
    let agent = outbound::builder()
        .timeout(std::time::Duration::from_secs(timeout_secs.unwrap_or(30)))
        .build();

    let mut req = match m.as_str() {
        "GET" => agent.get(&url),
        "POST" => agent.post(&url),
        "PUT" => agent.put(&url),
        "DELETE" => agent.delete(&url),
        _ => return err(format!("不支持的方法 {m}")),
    };

    if let Some(map) = headers.as_object() {
        for (k, v) in map {
            if let Some(val) = v.as_str().filter(|val| outbound::custom_header(k, val)) {
                req = req.set(k, val);
            }
        }
    }

    let resp = if body.is_empty() {
        req.call()
    } else {
        req.set("Content-Type", "application/json")
            .send_string(&body)
    };

    match resp {
        Ok(r) => {
            let status = r.status();
            match r.into_string() {
                Ok(text) => ok(serde_json::json!({ "status": status, "body": text })),
                Err(e) => err(format!("读取响应失败：{e}")),
            }
        }
        Err(ureq::Error::Status(code, r)) => {
            // 4xx/5xx 也把响应体带回去，前端要显示具体错误
            let text = r.into_string().unwrap_or_default();
            ok(serde_json::json!({ "status": code, "body": text }))
        }
        Err(e) => err(format!("请求失败：{e}")),
    }
}

/// 从字节流导入技能包（拖拽用）。
///
/// 为什么需要它：为了修导航拖拽排序，`dragDropEnabled` 被设成了 false，
/// 于是 webview 的 drop 事件只能拿到 File 对象、拿不到磁盘路径。
/// 那就把字节读出来传给后端，这里落成临时文件再复用同一套解压逻辑 ——
/// 校验规则只有一份，不会两边跑偏。
#[tauri::command]
async fn skill_import_zip_b64(
    data_root: String,
    file_name: String,
    data: String,
) -> crate::commands_memory::Env<Vec<String>> {
    let millis = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let safe = file_name
        .chars()
        .map(|c| if c.is_alphanumeric() || c == '.' || c == '-' || c == '_' { c } else { '_' })
        .collect::<String>();
    let tmp = std::env::temp_dir().join(format!("remindai-skill-{millis}-{safe}"));

    // 收 base64 而不是字节数组：前端如果把 zip 展开成 number[]，
    // 一个 10MB 的包就是一千多万个数字，JSON 序列化直接把主线程卡死。
    // base64 只大 33%，而且是一次性字符串拷贝，快几个数量级。
    let raw = match data.find("base64,") {
        Some(i) => &data[i + 7..],
        None => &data[..],
    };
    use base64::{engine::general_purpose::STANDARD, Engine as _};
    let bytes = match STANDARD.decode(raw.trim()) {
        Ok(b) => b,
        Err(e) => return workspace::env_err(format!("base64 解码失败：{e}")),
    };

    if let Err(e) = std::fs::write(&tmp, &bytes) {
        return workspace::env_err(format!("写入临时文件失败：{e}"));
    }

    // 导入到**全局**技能目录，不再落到工作区
    let dir = workspace::global_skills_dir(std::path::Path::new(&data_root));
    if let Err(e) = std::fs::create_dir_all(&dir) {
        let _ = std::fs::remove_file(&tmp);
        return workspace::env_err(format!("建技能目录失败：{e}"));
    }
    let out = workspace::import_zip_into(&dir, &tmp.to_string_lossy());
    let _ = std::fs::remove_file(&tmp);
    out
}

/// 用系统默认浏览器打开一个 http(s) 地址。
///
/// `open_path_external` 只接受文件/目录，服务页要「一键在浏览器打开」
/// 带令牌的地址，所以单独来一条，并且只放行 http(s)。
#[tauri::command]
fn open_url_external(url: String) -> ApiResult<bool> {
    let u = url.trim();
    if !(u.starts_with("http://") || u.starts_with("https://")) {
        return err("只支持 http/https 地址".into());
    }

    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let mut c = std::process::Command::new("cmd");
        c.args(["/C", "start", "", u]);
        c.creation_flags(0x0800_0000);
        return match c.spawn() {
            Ok(_) => ok(true),
            Err(e) => err(format!("打开失败：{e}")),
        };
    }

    #[cfg(target_os = "macos")]
    {
        return match std::process::Command::new("open").arg(u).spawn() {
            Ok(_) => ok(true),
            Err(e) => err(format!("打开失败：{e}")),
        };
    }

    #[cfg(all(unix, not(target_os = "macos")))]
    {
        return match std::process::Command::new("xdg-open").arg(u).spawn() {
            Ok(_) => ok(true),
            Err(e) => err(format!("打开失败：{e}")),
        };
    }
}

/// 用系统默认程序打开一个文件（HTML 预览走这条）。
///
/// 不走前端 opener 插件：`opener:default` 只含 open-url，
/// openPath 还要单独授权 + 配路径作用域，配不准就是「点了没反应」。
/// 直接在 Rust 里 ShellExecute 更省事，也不需要额外权限。
#[tauri::command]
fn open_path_external(path: String) -> ApiResult<bool> {
    let pb = std::path::Path::new(&path);
    if !pb.is_file() && !pb.is_dir() {
        return err(format!("路径不存在：{path}"));
    }

    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // start 的第一个参数是窗口标题，必须留空串，
        // 否则带引号的路径会被当成标题、后半截被丢掉
        let mut c = std::process::Command::new("cmd");
        c.args(["/C", "start", "", &path]);
        c.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
        return match c.spawn() {
            Ok(_) => ok(true),
            Err(e) => err(format!("打开失败：{e}")),
        };
    }

    #[cfg(target_os = "macos")]
    {
        return match std::process::Command::new("open").arg(&path).spawn() {
            Ok(_) => ok(true),
            Err(e) => err(format!("打开失败：{e}")),
        };
    }

    #[cfg(all(unix, not(target_os = "macos")))]
    {
        return match std::process::Command::new("xdg-open").arg(&path).spawn() {
            Ok(_) => ok(true),
            Err(e) => err(format!("打开失败：{e}")),
        };
    }
}

/// 把文件复制到目标路径（图片「另存为」用）。
///
/// 为什么不在前端做：本地图片的 URL 是 asset 协议，跨域 fetch 拿不到字节；
/// 走 Rust 直接复制，不经过网络栈，也不受体积影响。
#[tauri::command]
fn copy_file_to(src_path: String, dest_path: String) -> ApiResult<u64> {
    let src = abs_path(&src_path);
    let dest = abs_path(&dest_path);
    if !src.is_file() {
        return err(format!("源文件不存在：{src_path}"));
    }
    if let Some(parent) = dest.parent() {
        if !parent.as_os_str().is_empty() {
            if let Err(e) = std::fs::create_dir_all(parent) {
                return err(format!("建目录失败：{e}"));
            }
        }
    }
    match std::fs::copy(&src, &dest) {
        Ok(n) => ok(n),
        Err(e) => err(format!("复制失败：{e}")),
    }
}

/// 内置 Live2D 模型可能所在的位置（按优先级）。
pub fn builtin_live2d_roots(app: &tauri::AppHandle) -> Vec<std::path::PathBuf> {
    use tauri::Manager;
    let mut out: Vec<std::path::PathBuf> = Vec::new();

    if let Ok(dir) = app.path().resource_dir() {
        out.push(dir.join("resources").join("live2d"));
        out.push(dir.join("live2d"));
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(d) = exe.parent() {
            out.push(d.join("resources").join("live2d"));
            out.push(d.join("live2d"));
        }
    }
    // 开发期兜底
    out.push(
        std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("resources")
            .join("live2d"),
    );
    out
}

/// 在某个根目录下找一个模型目录；返回 (目录, 清单文件名)
fn scan_model_dir(dir: &std::path::Path) -> Option<String> {
    let files = std::fs::read_dir(dir).ok()?;
    for f in files.flatten() {
        let name = f.file_name().to_string_lossy().to_string();
        if name.ends_with(".model3.json") {
            return Some(name);
        }
    }
    None
}

/// Live2D 模型信息
#[derive(serde::Serialize)]
struct Live2dModel {
    /// 目录名，例如 hiyori_free
    dir: String,
    /// 相对模型的清单路径，例如 hiyori_free_t08.model3.json
    manifest: String,
    /// 展示名（取清单里的名字，失败就用目录名）
    name: String,
}

/// 扫描 <数据根>/live2d/<模型>/**.model3.json
#[tauri::command]
fn list_live2d_models(
    app: tauri::AppHandle,
    state: tauri::State<'_, AppState>,
) -> ApiResult<Vec<Live2dModel>> {
    let mut out: Vec<Live2dModel> = Vec::new();
    let mut seen: Vec<String> = Vec::new();

    // 先扫用户目录（同名时用户优先，可以覆盖内置）
    let user_base = root_of(&state).join("live2d");
    if let Ok(entries) = std::fs::read_dir(&user_base) {
        for entry in entries.flatten() {
            let dir = entry.path();
            if !dir.is_dir() {
                continue;
            }
            let name = dir.file_name().map(|v| v.to_string_lossy().to_string()).unwrap_or_default();
            if name.is_empty() || name.starts_with('.') || seen.contains(&name) {
                continue;
            }
            if let Some(manifest) = scan_model_dir(&dir) {
                seen.push(name.clone());
                out.push(Live2dModel { dir: name.clone(), manifest, name });
            }
        }
    }

    // 再扫内置资源
    for root in builtin_live2d_roots(&app) {
        let Ok(entries) = std::fs::read_dir(&root) else {
            continue;
        };
        for entry in entries.flatten() {
            let dir = entry.path();
            if !dir.is_dir() {
                continue;
            }
            let name = dir.file_name().map(|v| v.to_string_lossy().to_string()).unwrap_or_default();
            if name.is_empty() || name.starts_with('.') || seen.contains(&name) {
                continue;
            }
            if let Some(manifest) = scan_model_dir(&dir) {
                seen.push(name.clone());
                out.push(Live2dModel { dir: name.clone(), manifest, name });
            }
        }
    }

    out.sort_by(|a, b| a.dir.cmp(&b.dir));
    ok(out)
}

/// 本地资源服务的基址，例如 http://127.0.0.1:52341
///
/// 首次调用时启动服务（懒启动，不用 Live2D 的人不会多一个监听端口）。
/// 模型里的一个文件
#[derive(serde::Serialize)]
struct ModelFile {
    /// 相对模型目录的路径，用 / 分隔
    rel: String,
    /// base64 内容
    b64: String,
}

/// 递归收集目录下的文件
fn collect_files(
    base: &std::path::Path,
    cur: &std::path::Path,
    out: &mut Vec<ModelFile>,
) -> std::io::Result<()> {
    for entry in std::fs::read_dir(cur)? {
        let path = entry?.path();
        if path.is_dir() {
            collect_files(base, &path, out)?;
            continue;
        }
        let rel = path
            .strip_prefix(base)
            .map(|v| v.to_string_lossy().replace('\\', "/"))
            .unwrap_or_default();
        if rel.is_empty() {
            continue;
        }
        if let Ok(bytes) = std::fs::read(&path) {
            out.push(ModelFile {
                rel,
                b64: base64_encode(&bytes),
            });
        }
    }
    Ok(())
}

/// 调上游做一次批量向量化。
///
/// 两个坑：
///   1. 前端 fetch 会被 webview 掐掉（只报 Failed to fetch），所以必须走 Rust；
///   2. ureq 不给 connect/read 分别设超时的话，连接被中间设备吞掉时会**一直挂着**，
///      界面就永远停在「导入中…」。这里每批都设死超时并重试。
#[tauri::command]
async fn embed_texts(
    app: tauri::AppHandle,
    base_url: String,
    api_key: String,
    model: String,
    texts: Vec<String>,
) -> ApiResult<Vec<Vec<f32>>> {
    if texts.is_empty() {
        return ok(Vec::new());
    }

    let base = base_url.trim().trim_end_matches('/');
    let url = if base.ends_with("/embeddings") {
        base.to_string()
    } else if base.ends_with("/v1") || base.ends_with("/v1beta") {
        format!("{base}/embeddings")
    } else {
        format!("{base}/v1/embeddings")
    };

    let payload = serde_json::json!({ "model": model, "input": texts }).to_string();

    let mut last_err = String::new();
    let mut attempts = 0;
    for attempt in 1..=3u32 {
        attempts = attempt;
        match curl_post_json(&url, &api_key, &payload) {
            Ok(text) => match parse_embeddings(&text, texts.len()) {
                Ok(v) => return ok(v),
                Err(e) => {
                    last_err = e;
                    break;
                }
            },
            Err(e) => last_err = e,
        }

        if !retryable_embedding_error(&last_err) {
            break;
        }
        if attempt < 3 {
            let _ = app.state::<crate::AppDb>().insert_log(
                "warn",
                "embed",
                &format!("第 {attempt} 次向量化失败，重试中：{last_err}"),
            );
            std::thread::sleep(std::time::Duration::from_millis(700 * attempt as u64));
        }
    }

    let _ = app
        .state::<crate::AppDb>()
        .insert_log("error", "embed", &format!("向量化失败：{last_err}"));
    err(format!("向量化失败（共尝试 {attempts} 次）：{last_err}"))
}

fn retryable_embedding_error(message: &str) -> bool {
    // curl 网络故障：解析、连接、传输截断、超时、握手中断及收发失败。
    // 排除证书验证失败、鉴权错误及格式不兼容。
    matches!(message, "HTTP 408" | "HTTP 429" | "HTTP 502" | "HTTP 503" | "HTTP 504")
        || matches!(message.split(':').next(), Some("curl 5" | "curl 6" | "curl 7" | "curl 18"
            | "curl 28" | "curl 35" | "curl 52" | "curl 55" | "curl 56" | "curl 92"))
}

#[test]
fn embedding_retry_only_on_transient_errors() {
    for message in ["HTTP 403", "HTTP 400", "HTTP 401", "curl 60: certificate", "启动 curl 失败"] {
        assert!(!retryable_embedding_error(message));
    }
    for message in ["HTTP 429", "HTTP 503", "curl 28: timeout", "curl 56: recv failure"] {
        assert!(retryable_embedding_error(message));
    }
}

/// 用系统 curl 发 POST JSON。
///
/// 为什么不用 ureq：这台机器上 rustls 跟某些中转站握手会偶发
/// "unexpected end of file" / "peer closed connection without TLS close_notify"，
/// 而同一个端点用系统 TLS 栈（curl / .NET）是稳的 —— 实测 .NET 3.7 秒就回来了。
/// curl.exe 是 Windows 自带的，走 SChannel，省得再和 TLS 后端较劲。
fn curl_post_json(url: &str, api_key: &str, payload: &str) -> Result<String, String> {
    use std::io::Write;
    use std::process::Stdio;

    let mut cmd = outbound::curl();
    cmd.args([
        "-sS",
        "--write-out",
        "\n%{http_code}",
        "--max-time",
        "90",
        "-X",
        "POST",
        "-H",
        "Content-Type: application/json",
        "-H",
        &format!("Authorization: Bearer {api_key}"),
        "--data-binary",
        "@-",
        url,
    ])
    .stdin(Stdio::piped())
    .stdout(Stdio::piped())
    .stderr(Stdio::piped());

    let mut child = cmd.spawn().map_err(|e| format!("启动 curl 失败：{e}"))?;
    if let Some(mut stdin) = child.stdin.take() {
        stdin
            .write_all(payload.as_bytes())
            .map_err(|e| format!("写入 curl 失败：{e}"))?;
    }
    let out = child
        .wait_with_output()
        .map_err(|e| format!("等待 curl 失败：{e}"))?;

    if !out.status.success() {
        let err = String::from_utf8_lossy(&out.stderr);
        return Err(format!("curl {}: {}", out.status.code().unwrap_or(-1), err.chars().take(200).collect::<String>()));
    }
    let output = String::from_utf8_lossy(&out.stdout);
    let (body, status) = output.rsplit_once('\n').ok_or("未收到向量接口 HTTP 状态码")?;
    if !status.starts_with('2') {
        return Err(format!("HTTP {status}"));
    }
    Ok(body.to_string())
}

/// 解析 embeddings 响应，按 index 归位
fn parse_embeddings(text: &str, expect: usize) -> Result<Vec<Vec<f32>>, String> {
    let json: serde_json::Value =
        serde_json::from_str(text).map_err(|e| format!("上游返回的不是 JSON：{e}"))?;
    let data = json
        .get("data")
        .and_then(|v| v.as_array())
        .ok_or_else(|| "上游没有返回 data 字段".to_string())?;

    let mut out: Vec<Option<Vec<f32>>> = vec![None; expect];
    for (i, item) in data.iter().enumerate() {
        let arr = item
            .get("embedding")
            .and_then(|v| v.as_array())
            .ok_or_else(|| "上游返回的向量格式不正确".to_string())?;
        let vec: Vec<f32> = arr
            .iter()
            .filter_map(|x| x.as_f64().map(|f| f as f32))
            .collect();
        if vec.is_empty() {
            return Err("上游返回了空向量".to_string());
        }
        let idx = item
            .get("index")
            .and_then(|v| v.as_u64())
            .map(|v| v as usize)
            .unwrap_or(i);
        if idx < out.len() {
            out[idx] = Some(vec);
        }
    }

    let mut result = Vec::with_capacity(out.len());
    for (i, slot) in out.into_iter().enumerate() {
        match slot {
            Some(v) => result.push(v),
            None => return Err(format!("上游缺少第 {i} 条向量")),
        }
    }
    Ok(result)
}

/// 内置 archify 资源目录（不是技能，只是随包带的脚本）。
///
/// 之前把它放进 resources/skills/ 会被当成内置技能列出来，
/// 但它是给 /archify-draw 命令用的工具，不该混进技能列表。
#[tauri::command]
fn bundled_archify_dir(app: tauri::AppHandle) -> ApiResult<String> {
    let mut cands: Vec<PathBuf> = Vec::new();
    if let Ok(dir) = app.path().resource_dir() {
        cands.push(dir.join("resources").join("archify"));
        cands.push(dir.join("archify"));
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(d) = exe.parent() {
            cands.push(d.join("resources").join("archify"));
        }
    }
    cands.push(
        PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("resources")
            .join("archify"),
    );
    for c in cands {
        if c.is_dir() {
            return ok(c.to_string_lossy().to_string());
        }
    }
    err("安装包内没有找到 archify 资源，请重新安装".to_string())
}

/// 内置技能所在目录的绝对路径。
///
/// 斜杠命令（如 /archify-draw）要把这个路径写进提示词里 —— 用户的工作目录
/// 可以是任意位置，任何相对路径都会被解析到错误的地方。
/// 设置界面缩放（等价于浏览器的 Ctrl +/-）。
///
/// 为什么不用 CSS `zoom`：zoom 只缩放绘制，不改排版计算，
/// fixed/absolute 弹层坐标会跟着漂，横向 flex 行会被挤变形。
/// WebView2 自带的缩放是真正的页面缩放，弹层、滚动、布局全部一致。
#[tauri::command]
fn set_webview_zoom(webview: tauri::Webview, scale: f64) -> ApiResult<bool> {
    let clamped = scale.clamp(0.8, 2.0);
    match webview.set_zoom(clamped) {
        Ok(()) => ok(true),
        Err(e) => err(format!("设置缩放失败：{e}")),
    }
}

/// 读取一个 Live2D 模型的全部文件。
///
/// 为什么整包读给前端：这个 webview 里**所有** fetch/XHR 都失败
/// （外部网络、自定义协议、连 127.0.0.1 都不通），
/// 所以模型不能通过 URL 加载。pixi-live2d-display 支持传 File 数组，
/// 内部用 FileReader + createObjectURL 读，完全不走网络。
#[tauri::command]
fn read_model_files(
    app: tauri::AppHandle,
    state: tauri::State<'_, AppState>,
    dir: String,
) -> ApiResult<Vec<ModelFile>> {
    if dir.contains("..") || dir.contains('/') || dir.contains('\\') {
        return err("非法的模型名".to_string());
    }

    let mut roots: Vec<std::path::PathBuf> = vec![root_of(&state).join("live2d")];
    roots.extend(builtin_live2d_roots(&app));

    for root in roots {
        let cand = root.join(&dir);
        if cand.is_dir() {
            let mut out: Vec<ModelFile> = Vec::new();
            if let Err(e) = collect_files(&cand, &cand, &mut out) {
                return err(format!("读取模型失败：{e}"));
            }
            if out.is_empty() {
                return err("模型目录是空的".to_string());
            }
            // 清单放最后：前端先拿到其它文件也无所谓，但按路径排序更稳定
            out.sort_by(|a, b| a.rel.cmp(&b.rel));
            return ok(out);
        }
    }

    err(format!("找不到模型目录：{dir}"))
}

/// 给裸 PCM 套一个标准 WAV 头。
///
/// 接口直接给 wav 时 RIFF 的 size 字段填的是 0xFFFFFFFF（流式未知长度），
/// MCI/多数播放器会判为非法文件。自己算长度就没这个问题。
fn wrap_wav(pcm: &[u8], sample_rate: u32, channels: u16, bits: u16) -> Vec<u8> {
    let byte_rate = sample_rate * channels as u32 * bits as u32 / 8;
    let block_align = channels * bits / 8;
    let data_len = pcm.len() as u32;

    let mut out = Vec::with_capacity(44 + pcm.len());
    out.extend_from_slice(b"RIFF");
    out.extend_from_slice(&(36 + data_len).to_le_bytes());
    out.extend_from_slice(b"WAVE");
    out.extend_from_slice(b"fmt ");
    out.extend_from_slice(&16u32.to_le_bytes());
    out.extend_from_slice(&1u16.to_le_bytes()); // PCM
    out.extend_from_slice(&channels.to_le_bytes());
    out.extend_from_slice(&sample_rate.to_le_bytes());
    out.extend_from_slice(&byte_rate.to_le_bytes());
    out.extend_from_slice(&block_align.to_le_bytes());
    out.extend_from_slice(&bits.to_le_bytes());
    out.extend_from_slice(b"data");
    out.extend_from_slice(&data_len.to_le_bytes());
    out.extend_from_slice(pcm);
    out
}

/// 播放序号：每次 play_audio 自增。
/// 清理线程靠它判断「我播的那句是不是已经被新的一句顶掉了」，
/// 避免旧线程把新播放的 MCI 设备关掉。
static PLAY_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

/// 合成结果：落盘后的路径 + 字节数
#[derive(serde::Serialize)]
struct TtsAudio {
    path: String,
    bytes: usize,
}

/// 火山引擎语音合成（v3 unidirectional），返回 mp3 的落盘路径。
///
/// 协议取自 astrbot_plugin_clonetts：
///   POST /api/v3/tts/unidirectional
///   X-Api-Key: <控制台新版 API Key>       ← 不再需要 AppID / Access Token
///   X-Api-Resource-Id: seed-icl-2.0(S_ 自定义音色) / seed-tts-2.0(预设音色)
///   body: { user, req_params: { text, model, speaker, audio_params, additions } }
/// 响应是**分块流**，每行一个 JSON：
///   code=0        + data(base64 音频片段)
///   code=20000000 合成结束
///   其它 code     出错
///
/// 为什么不走前端 fetch：这台机器 webview 的 fetch 连 127.0.0.1 都失败。
#[tauri::command]
async fn tts_volcano(
    api_key: String,
    voice_type: String,
    text: String,
    speed: Option<f32>,
    loudness: Option<f32>,
    data_root: String,
) -> ApiResult<TtsAudio> {
    if api_key.trim().is_empty() {
        return err("火山语音合成缺少 API Key".to_string());
    }
    if voice_type.trim().is_empty() {
        return err("火山语音合成缺少音色（speaker）".to_string());
    }
    if text.trim().is_empty() {
        return err("文本为空".to_string());
    }

    // 以 S_ 开头的是复刻音色，资源 ID 不同
    let resource = if voice_type.trim().starts_with("S_") {
        "seed-icl-2.0"
    } else {
        "seed-tts-2.0"
    };

    let req_id = format!(
        "remindai-{}",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0)
    );

    let additions = serde_json::json!({
        "explicit_language": "zh-cn",
        "disable_markdown_filter": true,
        "enable_latex_tn": true,
    })
    .to_string();

    let body = serde_json::json!({
        "user": { "uid": req_id },
        "req_params": {
            "text": text,
            "model": "seed-tts-2.0-expressive",
            "speaker": voice_type.trim(),
            "audio_params": {
                // 要 pcm 而不是 mp3：
                //   mp3 默认码率只有约 75kbps（24kHz 还是 MPEG2），是"毛糙"的主因；
                //   直接要 wav 也不行 —— 接口返回的 RIFF size 字段是 0xFFFFFFFF，
                //   MCI 认为文件非法（错误 296）打不开。
                // 所以取裸 PCM，WAV 头我们自己封，长度字段就是准的。
                "format": "pcm",
                // 48k 避免系统声卡重采样
                "sample_rate": 48000,
                "enable_timestamp": false,
                "speech_rate": speed.unwrap_or(1.0),
                "loudness_rate": loudness.unwrap_or(1.0),
            },
            "additions": additions,
        }
    });

    let resp = crate::outbound::agent().post("https://openspeech.bytedance.com/api/v3/tts/unidirectional")
        .timeout(std::time::Duration::from_secs(60))
        .set("Content-Type", "application/json")
        .set("X-Api-Key", api_key.trim())
        .set("X-Api-Resource-Id", resource)
        .set("X-Api-Request-Id", &req_id)
        .send_string(&body.to_string());

    let payload = match resp {
        Ok(r) => match r.into_string() {
            Ok(t) => t,
            Err(e) => return err(format!("读取响应失败：{e}")),
        },
        Err(ureq::Error::Status(code, r)) => {
            let b = r.into_string().unwrap_or_default();
            return err(format!(
                "火山返回 HTTP {code}：{}",
                b.chars().take(200).collect::<String>()
            ));
        }
        Err(e) => return err(format!("请求火山失败：{e}")),
    };

    // 逐行解析分块流
    use base64::{engine::general_purpose::STANDARD, Engine as _};
    let mut audio: Vec<u8> = Vec::new();

    for line in payload.lines() {
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        let Ok(v) = serde_json::from_str::<serde_json::Value>(line) else {
            continue;
        };

        let code = v.get("code").and_then(|c| c.as_i64()).unwrap_or(0);
        if code == 0 {
            if let Some(d) = v.get("data").and_then(|d| d.as_str()) {
                if let Ok(mut bytes) = STANDARD.decode(d) {
                    audio.append(&mut bytes);
                }
            }
        } else if code == 20000000 {
            break;
        } else {
            let msg = v
                .get("message")
                .and_then(|m| m.as_str())
                .unwrap_or("合成失败");
            return err(format!("火山错误 {code}：{msg}"));
        }
    }

    if audio.is_empty() {
        return err("火山没有返回音频数据".to_string());
    }

    // 落盘而不是把 base64 传回前端：
    // 一来 base64 会让 IPC 体积涨三分之一，
    // 二来 <audio> 吃 asset 协议的本地文件比吃 data: URL 稳得多。
    let dir = std::path::Path::new(&data_root).join("tts");
    if let Err(e) = std::fs::create_dir_all(&dir) {
        return err(format!("建缓存目录失败：{e}"));
    }

    // 每次合成都先清场：只保留最新的一个（它可能正在播放，不能删），
    // 其余历史语音全部删掉。这样磁盘占用永远是「当前一句」的量级。
    if let Ok(entries) = std::fs::read_dir(&dir) {
        let mut existing: Vec<(std::time::SystemTime, std::path::PathBuf)> = entries
            .flatten()
            .filter_map(|e| {
                let p = e.path();
                let ok = p
                    .extension()
                    .map(|x| x == "mp3" || x == "wav")
                    .unwrap_or(false);
                if !ok {
                    return None;
                }
                let t = e.metadata().ok()?.modified().ok()?;
                Some((t, p))
            })
            .collect();
        existing.sort_by(|a, b| b.0.cmp(&a.0));
        for (_, old) in existing.iter().skip(1) {
            let _ = std::fs::remove_file(old);
        }
    }

    let millis = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let path = dir.join(format!("tts-{millis}.wav"));

    // 接口给的是 16bit 单声道 PCM
    let wav = wrap_wav(&audio, 48000, 1, 16);

    if let Err(e) = std::fs::write(&path, &wav) {
        return err(format!("写入音频失败：{e}"));
    }


    ok(TtsAudio {
        path: path.to_string_lossy().to_string(),
        bytes: wav.len(),
    })
}

/// Win32 MCI 播放控制。
///
/// 为什么不用前端的 <audio>：这个 WebView2 **解不了音频**——
/// data: URL 和 asset: 协议都报 "no supported source was found"，
/// 而同样的字节用 PowerShell 校验是合法的 MP3。
/// V1 是 Flutter，音频由原生层播放，从不经过 webview，所以一直正常。
/// 这里照同样的思路：合成完交给系统 MCI 播放。
#[cfg(windows)]
mod mci {
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;

    #[link(name = "winmm")]
    extern "system" {
        fn mciSendStringW(
            cmd: *const u16,
            ret: *mut u16,
            ret_len: u32,
            hwnd: *mut core::ffi::c_void,
        ) -> u32;
    }

    /// 发送一条 MCI 命令；成功返回响应文本，失败返回错误码
    pub fn send(cmd: &str) -> Result<String, u32> {
        let wide: Vec<u16> = OsStr::new(cmd).encode_wide().chain(std::iter::once(0)).collect();
        let mut buf = [0u16; 512];
        let code = unsafe { mciSendStringW(wide.as_ptr(), buf.as_mut_ptr(), 512, std::ptr::null_mut()) };
        if code != 0 {
            return Err(code);
        }
        let len = buf.iter().position(|&c| c == 0).unwrap_or(0);
        Ok(String::from_utf16_lossy(&buf[..len]))
    }
}

/// 播放一个本地音频文件（mp3）。
///
/// 先试不带 type 的打开方式（由系统挑设备），失败再显式指定 mpegvideo。
#[tauri::command]
fn play_audio(path: String) -> ApiResult<bool> {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;

        if !std::path::Path::new(&path).is_file() {
            return err(format!("音频文件不存在：{path}"));
        }

        // 上一句还在播就先关掉，同一 alias 不能重复 open
        let _ = mci::send("stop remindai_tts");
        let _ = mci::send("close remindai_tts");

        // 按扩展名挑设备：
        //   wav  -> waveaudio（MCI 的波形设备，无损直放）
        //   mp3  -> mpegvideo（系统 MP3 解码器）
        // 顺序上先试最匹配的，再退到不带 type 让系统自己挑，最后试另一个。
        let is_wav = path.to_ascii_lowercase().ends_with(".wav");
        let preferred = if is_wav { "waveaudio" } else { "mpegvideo" };
        let other = if is_wav { "mpegvideo" } else { "waveaudio" };

        let candidates = [
            format!("open \"{path}\" type {preferred} alias remindai_tts"),
            format!("open \"{path}\" alias remindai_tts"),
            format!("open \"{path}\" type {other} alias remindai_tts"),
        ];

        let mut last_err: u32 = 0;
        let mut opened = false;
        for cmd in candidates {
            match mci::send(&cmd) {
                Ok(_) => {
                    opened = true;
                    break;
                }
                Err(code) => last_err = code,
            }
        }

        if !opened {
            return err(format!("打开音频失败：MCI {last_err}"));
        }

        // wav 改用 SoundPlayer 直放。
        //
        // MCI 的 waveaudio 在这类环境里经常「open 和 play 都返回成功，
        // 但一点声音都没有」—— 用户看到生成了音频却听不见，等于没做。
        // SoundPlayer 走系统默认音频设备，可靠得多；顺带它 PlaySync 会阻塞，
        // 正好用来判断什么时候能删文件。
        if is_wav {
            let _ = mci::send("close remindai_tts");
            let quoted = path.replace('\'', "''");
            let spawned = std::process::Command::new("powershell")
                .args([
                    "-NoProfile",
                    "-Command",
                    &format!("(New-Object Media.SoundPlayer '{quoted}').PlaySync()"),
                ])
                .creation_flags(0x0800_0000)
                .spawn();

            match spawned {
                Ok(mut child) => {
                    let cleanup_path = path.clone();
                    std::thread::spawn(move || {
                        let _ = child.wait();
                        let _ = std::fs::remove_file(&cleanup_path);
                    });
                    return ok(true);
                }
                Err(e) => {
                    // 起不来就退回 MCI，至少还有一次机会
                    eprintln!("[tts] SoundPlayer 启动失败，退回 MCI：{e}");
                }
            }
        }

        if let Err(code) = mci::send("play remindai_tts") {
            return err(format!("MCI 播放失败：{code}"));
        }

        // 播完自己收摊：轮询到不再 playing 就关设备并删掉音频文件，
        // 这样磁盘上不会堆历史语音。
        let seq = PLAY_SEQ.fetch_add(1, std::sync::atomic::Ordering::SeqCst) + 1;
        let cleanup_path = path.clone();
        std::thread::spawn(move || {
            for _ in 0..1200 {
                std::thread::sleep(std::time::Duration::from_millis(100));
                // 有新的一句开始播了，就别再插手
                if PLAY_SEQ.load(std::sync::atomic::Ordering::SeqCst) != seq {
                    return;
                }
                match mci::send("status remindai_tts mode") {
                    Ok(m) if m.trim() == "playing" => continue,
                    _ => break,
                }
            }
            if PLAY_SEQ.load(std::sync::atomic::Ordering::SeqCst) == seq {
                let _ = mci::send("close remindai_tts");
                let _ = std::fs::remove_file(&cleanup_path);
            }
        });

        return ok(true);
    }

    #[cfg(not(windows))]
    {
        let _ = path;
        err("当前只实现了 Windows 的播放".to_string())
    }
}

/// 停止播放并释放 MCI 设备
#[tauri::command]
fn stop_audio() -> ApiResult<bool> {
    #[cfg(windows)]
    {
        let _ = mci::send("stop remindai_tts");
        let _ = mci::send("close remindai_tts");
    }
    ok(true)
}

// ───────────────────────────── 调试模式 ─────────────────────────────
//
// 打开后给进程分配一个控制台窗口，所有 dbg 输出打到那里。
// GUI 程序默认没有控制台，println! 会被丢弃，所以要先 AllocConsole
// 并把 STD_OUTPUT/STD_ERROR 指向 CONOUT$。

static DEBUG_ON: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

pub fn debug_on() -> bool {
    DEBUG_ON.load(std::sync::atomic::Ordering::Relaxed)
}

/// 控制台输出句柄。留着它才能在关闭时把控制台真正释放掉 ——
/// 之前用 mem::forget 泄漏了这个句柄，结果 FreeConsole 之后窗口还挂着。
#[cfg(windows)]
static CONSOLE_OUT: std::sync::Mutex<Option<std::fs::File>> = std::sync::Mutex::new(None);

#[cfg(windows)]
fn open_console() {
    use std::os::windows::io::AsRawHandle;

    #[link(name = "kernel32")]
    extern "system" {
        fn AllocConsole() -> i32;
        fn SetStdHandle(which: u32, handle: *mut std::ffi::c_void) -> i32;
    }

    const STD_OUTPUT_HANDLE: u32 = 0xFFFF_FFF5;
    const STD_ERROR_HANDLE: u32 = 0xFFFF_FFF4;

    if CONSOLE_OUT.lock().map(|g| g.is_some()).unwrap_or(false) {
        return; // 已经开过了
    }

    unsafe {
        // 已经有控制台（从终端启动）时返回 0，不是错误
        let _ = AllocConsole();
        if let Ok(f) = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .open("CONOUT$")
        {
            let h = f.as_raw_handle() as *mut std::ffi::c_void;
            SetStdHandle(STD_OUTPUT_HANDLE, h);
            SetStdHandle(STD_ERROR_HANDLE, h);
            if let Ok(mut slot) = CONSOLE_OUT.lock() {
                *slot = Some(f);
            }
        }
    }
}

#[cfg(not(windows))]
fn open_console() {}

/// 关掉调试模式时把控制台窗口收掉。
///
/// 之前只把标志位改成 false，窗口留在那儿关不掉 —— 用户点了「关闭调试」
/// 却看着黑窗口发呆，只能去任务管理器里杀进程。
#[cfg(windows)]
fn close_console() {
    use std::os::windows::io::AsRawHandle;

    #[link(name = "kernel32")]
    extern "system" {
        fn FreeConsole() -> i32;
        fn SetStdHandle(which: u32, handle: *mut std::ffi::c_void) -> i32;
        fn GetCurrentProcessId() -> u32;
    }

    #[link(name = "user32")]
    extern "system" {
        fn EnumWindows(
            cb: Option<unsafe extern "system" fn(*mut std::ffi::c_void, isize) -> i32>,
            lparam: isize,
        ) -> i32;
        fn GetWindowThreadProcessId(hwnd: *mut std::ffi::c_void, pid: *mut u32) -> u32;
        fn GetClassNameW(hwnd: *mut std::ffi::c_void, buf: *mut u16, max: i32) -> i32;
        fn ShowWindow(hwnd: *mut std::ffi::c_void, cmd: i32) -> i32;
        fn PostMessageW(hwnd: *mut std::ffi::c_void, msg: u32, w: usize, l: isize) -> i32;
    }

    const STD_OUTPUT_HANDLE: u32 = 0xFFFF_FFF5;
    const STD_ERROR_HANDLE: u32 = 0xFFFF_FFF4;

    unsafe {
        let _ = FreeConsole();

        // 控制台没了以后标准句柄就是野指针，println! 会 panic。
        // 统一指向 NUL，输出照常丢弃但不会炸。
        if let Ok(f) = std::fs::OpenOptions::new().write(true).open("NUL") {
            let h = f.as_raw_handle() as *mut std::ffi::c_void;
            SetStdHandle(STD_OUTPUT_HANDLE, h);
            SetStdHandle(STD_ERROR_HANDLE, h);
            std::mem::forget(f);
        }

        // 放掉我们持有的 CONOUT$ 句柄，否则控制台对象不会销毁
        if let Ok(mut slot) = CONSOLE_OUT.lock() {
            if let Some(f) = slot.take() {
                drop(f);
            }
        }

        // 兜底：FreeConsole 偶尔仍留下一个 ConsoleWindowClass 窗口
        // （比如有子进程/句柄牵连）。这里直接把它关掉，用户不该看到关不掉的黑色窗口。
        struct Ctx {
            pid: u32,
        }
        unsafe extern "system" fn cb(hwnd: *mut std::ffi::c_void, lparam: isize) -> i32 {
            let ctx = &*(lparam as *const Ctx);
            let mut wpid: u32 = 0;
            GetWindowThreadProcessId(hwnd, &mut wpid);
            if wpid == ctx.pid {
                let mut buf = [0u16; 64];
                let n = GetClassNameW(hwnd, buf.as_mut_ptr(), 64);
                if n > 0 {
                    let cls = String::from_utf16_lossy(&buf[..n as usize]);
                    if cls == "ConsoleWindowClass" || cls == "PseudoConsoleWindow" {
                        ShowWindow(hwnd, 0); // SW_HIDE
                        PostMessageW(hwnd, 0x0010, 0, 0); // WM_CLOSE
                    }
                }
            }
            1
        }

        let ctx = Ctx { pid: GetCurrentProcessId() };
        EnumWindows(Some(cb), &ctx as *const Ctx as isize);
    }
}

#[cfg(not(windows))]
fn close_console() {}

/// 开关调试模式。打开时会立刻弹出控制台窗口，关闭时收掉。
#[tauri::command]
fn set_debug_mode(enabled: bool) -> ApiResult<bool> {
    let was = DEBUG_ON.swap(enabled, std::sync::atomic::Ordering::Relaxed);
    if enabled {
        open_console();
        println!("[debug] 调试模式已开启（{}）", std::env::consts::OS);
    } else if was {
        close_console();
    }
    ok(true)
}

/// 前端把日志转到这里：**总是**落库，开了调试模式再额外打到控制台。
///
/// 之前的实现只在调试模式开时 println —— 于是「日志」页永远是空的，
/// 用户想事后翻记录也翻不到。现在落库是无条件的（这才是"日志"的语义），
/// 控制台只是同一批内容的一个实时出口。
#[tauri::command]
fn debug_log(
    app: tauri::AppHandle,
    db: tauri::State<'_, AppDb>,
    msg: String,
) -> ApiResult<bool> {
    let _ = db.insert_log("info", "ui", &msg);
    commands_log::emit_log(&app, "info", "ui", &msg);
    if debug_on() {
        println!("{msg}");
    }
    ok(true)
}

/// 前端显式写一条结构化日志（带级别与来源）
#[tauri::command]
fn log_event(
    app: tauri::AppHandle,
    db: tauri::State<'_, AppDb>,
    level: String,
    scope: String,
    message: String,
) -> ApiResult<bool> {
    let lv = match level.as_str() {
        "warn" | "error" | "debug" => level.as_str(),
        _ => "info",
    };
    let _ = db.insert_log(lv, &scope, &message);
    commands_log::emit_log(&app, lv, &scope, &message);
    if debug_on() {
        println!("[{lv}][{scope}] {message}");
    }
    ok(true)
}

#[tauri::command]
fn list_user_skills(state: tauri::State<'_, AppState>) -> ApiResult<Vec<workspace::SkillLink>> {
    let dir = workspace::global_skills_dir(&root_of(&state));
    ok(workspace::list_skill_dirs(&dir))
}

#[tauri::command]
fn read_user_skill_body(state: tauri::State<'_, AppState>, name: String) -> ApiResult<String> {
    if name.is_empty() || name.contains("..") || name.contains('/') || name.contains('\\') {
        return err("非法的技能名".to_string());
    }
    let p = workspace::global_skills_dir(&root_of(&state))
        .join(&name)
        .join("SKILL.md");
    match std::fs::read_to_string(&p) {
        Ok(body) => ok(body),
        Err(e) => err(format!("读取失败：{e}")),
    }
}

/// 删除用户导入的全局技能（数据目录 skills/<name> 整个删掉）。
#[tauri::command]
fn remove_user_skill(state: tauri::State<'_, AppState>, name: String) -> ApiResult<bool> {
    if name.is_empty() || name.contains("..") || name.contains('/') || name.contains('\\') {
        return err("非法的技能名".to_string());
    }
    let dir = workspace::global_skills_dir(&root_of(&state)).join(&name);
    if !dir.is_dir() {
        return ok(false);
    }
    match std::fs::remove_dir_all(&dir) {
        Ok(_) => ok(true),
        Err(e) => err(format!("删除失败：{e}")),
    }
}

/// 按磁盘路径把技能包导入到全局技能目录（点「导入」按钮走这条）。
#[tauri::command]
fn skill_import_zip_global(
    data_root: String,
    zip_path: String,
) -> crate::commands_memory::Env<Vec<String>> {
    let dir = workspace::global_skills_dir(std::path::Path::new(&data_root));
    if let Err(e) = std::fs::create_dir_all(&dir) {
        return workspace::env_err(format!("建技能目录失败：{e}"));
    }
    workspace::import_zip_into(&dir, &zip_path)
}

// ───────────────────────────── 内置技能 ─────────────────────────────

#[tauri::command]
fn list_builtin_skills(app: tauri::AppHandle) -> ApiResult<Vec<workspace::SkillLink>> {
    ok(builtin_skills::list(&app))
}

#[tauri::command]
fn read_builtin_skill_body(app: tauri::AppHandle, name: String) -> ApiResult<String> {
    match builtin_skills::read_body(&app, &name) {
        Ok(body) => ok(body),
        Err(e) => err(e),
    }
}

// ───────────────────────────── 数据目录 ─────────────────────────────

/// 指针文件路径：记录用户自定义的数据根目录
fn root_pointer(app: &tauri::AppHandle) -> PathBuf {
    let base = app
        .path()
        .app_config_dir()
        .unwrap_or_else(|_| std::env::temp_dir());
    let _ = std::fs::create_dir_all(&base);
    base.join("data-root.txt")
}

#[tauri::command]
fn data_root_info(
    state: tauri::State<'_, AppState>,
    app: tauri::AppHandle,
) -> ApiResult<serde_json::Value> {
    let cur = root_of(&state);
    let custom = std::fs::read_to_string(root_pointer(&app))
        .ok()
        .map(|t| t.trim().to_string())
        .filter(|t| !t.is_empty());

    let size = data_size(&cur);
    ok(serde_json::json!({
        "current": cur.to_string_lossy(),
        "isCustom": custom.is_some(),
        "sizeBytes": size,
    }))
}

/// 只统计 RemindAI 自己的数据占用（数据目录可能混着别的文件）
fn data_size(root: &std::path::Path) -> u64 {
    let Ok(rd) = std::fs::read_dir(root) else {
        return 0;
    };
    let mut total = 0u64;
    for e in rd.flatten() {
        let name = e.file_name().to_string_lossy().to_string();
        if !is_data_entry(&name) {
            continue;
        }
        let p = e.path();
        total += if p.is_dir() {
            dir_size(&p)
        } else {
            e.metadata().map(|m| m.len()).unwrap_or(0)
        };
    }
    total
}

/// 递归统计目录占用
fn dir_size(p: &PathBuf) -> u64 {
    let mut total = 0u64;
    if let Ok(rd) = std::fs::read_dir(p) {
        for e in rd.flatten() {
            let m = match e.metadata() {
                Ok(m) => m,
                Err(_) => continue,
            };
            if m.is_dir() {
                total += dir_size(&e.path());
            } else {
                total += m.len();
            }
        }
    }
    total
}

/// 复制整个目录（用于迁移），逐文件回调以便上报进度
fn copy_tree(
    from: &std::path::Path,
    to: &std::path::Path,
    total: u64,
    done: &mut u64,
    app: &tauri::AppHandle,
    current: &str,
) -> Result<(), String> {
    use tauri::Emitter;
    std::fs::create_dir_all(to).map_err(|e| format!("建目录失败：{e}"))?;
    let rd = std::fs::read_dir(from).map_err(|e| format!("读目录失败：{e}"))?;

    for e in rd.flatten() {
        let src = e.path();
        let name = e.file_name();
        let dst = to.join(&name);
        let m = match e.metadata() {
            Ok(m) => m,
            Err(_) => continue,
        };

        if m.is_dir() {
            copy_tree(&src, &dst, total, done, app, current)?;
        } else {
            std::fs::copy(&src, &dst).map_err(|err| {
                format!("复制 {} 失败：{err}", src.display())
            })?;
            *done += m.len();
            let _ = app.emit(
                "data://migrate",
                serde_json::json!({
                    "done": *done,
                    "total": total,
                    "current": current,
                }),
            );
        }
    }
    Ok(())
}

/// 默认数据根目录（用户没改过就是这个）
fn default_data_root(app: &tauri::AppHandle) -> PathBuf {
    app.path()
        .app_data_dir()
        .unwrap_or_else(|_| PathBuf::from("."))
}

/// 旧目录能不能整个删掉。
///
/// 这一条是保命的：用户可以（也曾经）把数据目录指到 `文档` 这种地方，
/// 里面混着游戏存档、OneNote、腾讯会议录音…… 迁完直接 remove_dir_all
/// 就是灾难。所以只有「看起来完全是 RemindAI 自己的目录」才允许删。
fn old_dir_is_disposable(app: &tauri::AppHandle, src: &std::path::Path) -> bool {
    // ① 必须真的像数据根
    if !(src.join("remindai.db").is_file() || src.join("settings.json").is_file()) {
        return false;
    }

    // ② 不能是系统已知目录，也不能是它们的祖先
    let mut known: Vec<PathBuf> = Vec::new();
    if let Ok(d) = app.path().home_dir() {
        known.push(d);
    }
    if let Ok(d) = app.path().document_dir() {
        known.push(d);
    }
    if let Ok(d) = app.path().desktop_dir() {
        known.push(d);
    }
    if let Ok(d) = app.path().download_dir() {
        known.push(d);
    }
    if let Ok(d) = app.path().app_data_dir() {
        known.push(d);
    }
    for k in &known {
        if src == k.as_path() || k.starts_with(src) {
            return false;
        }
    }

    // ③ 顶层条目必须全是「我们的东西」，多出任何一个都说明这目录还有别的用途
    let Ok(rd) = std::fs::read_dir(src) else {
        return false;
    };
    for e in rd.flatten() {
        if !is_data_entry(&e.file_name().to_string_lossy()) {
            return false;
        }
    }
    true
}

/// 这个顶层名字算不算 RemindAI 的数据。
///
/// 迁移和删除共用同一张表 —— 用户的数据目录可能被指到「文档」这种地方，
/// 只搬自己的东西，别把别人的存档、笔记一起搬走。
fn is_data_entry(name: &str) -> bool {
    // 顶层的 *.json 全部是 store 槽位（settings / sessions / messages / …）。
    // 之前按固定名单列，漏了 sessions.json，迁移后会话列表直接变空 ——
    // 名单会随功能增加而过时，所以按「是不是 store 槽位」判断。
    // *.json 及其备份（settings.json.bak-20261204-…）都算
    if name.contains(".json") {
        return true;
    }
    if name.starts_with("remindai.db") {
        return true;
    }
    matches!(
        name,
        "live2d"
            | "qdrant"
            | "backup"
            | "model-icons"
            | "skills"
            | "extensions"
            | "plugins"
            | "logs"
            | "online-visitors"
            | ".RemindAI"
    )
}

/// 真正的迁移：停 Qdrant → 复制 → 切根 → 换库 → 删旧 → 重启 Qdrant。
///
/// 之前的实现只复制不切换：内存里的 root 还是旧的，SQLite 还连着旧库，
/// 旧目录也不删 —— 用户看到的是"目录显示没变、还得重启、而且多出一份"。
fn run_migration(
    app: &tauri::AppHandle,
    state: &AppState,
    db: &AppDb,
    target: PathBuf,
) -> Result<(PathBuf, bool, bool), String> {
    use tauri::Emitter;

    let src = state.root.lock().map(|g| g.clone()).unwrap_or_default();
    if src == target {
        return Err("新旧目录相同，无需迁移".to_string());
    }
    if target.starts_with(&src) {
        return Err("新目录不能在旧目录里面".to_string());
    }

    // ① 先停 Qdrant：它的存储目录跟着数据根走，不停会拷到锁定的文件
    let was_running = state.qdrant.is_running();
    let old_port = state.qdrant.port();
    if was_running {
        let _ = state.qdrant.stop();
        std::thread::sleep(std::time::Duration::from_millis(300));
    }

    // ② 只复制 RemindAI 自己的条目（不是整棵目录树）
    //
    // 数据目录可能被指到「文档」这种混着别的文件的地方，
    // 整棵复制会把游戏存档、笔记一起搬走；这里按白名单挑。
    std::fs::create_dir_all(&target).map_err(|e| format!("建目录失败：{e}"))?;
    let shown = target.to_string_lossy().to_string();
    let entries: Vec<std::path::PathBuf> = std::fs::read_dir(&src)
        .map_err(|e| format!("读目录失败：{e}"))?
        .flatten()
        .map(|e| e.path())
        .filter(|p| {
            p.file_name()
                .map(|n| is_data_entry(&n.to_string_lossy()))
                .unwrap_or(false)
        })
        .collect();
    let total: u64 = entries
        .iter()
        .map(|p| {
            if p.is_dir() {
                dir_size(p)
            } else {
                std::fs::metadata(p).map(|m| m.len()).unwrap_or(0)
            }
        })
        .sum();
    let mut done = 0u64;
    for src_item in &entries {
        let name = src_item.file_name().unwrap_or_default().to_os_string();
        let dst_item = target.join(&name);
        if src_item.is_dir() {
            copy_tree(src_item, &dst_item, total, &mut done, app, &shown)?;
        } else {
            std::fs::copy(src_item, &dst_item)
                .map_err(|e| format!("复制 {} 失败：{e}", src_item.display()))?;
            done += std::fs::metadata(src_item).map(|m| m.len()).unwrap_or(0);
            let _ = app.emit(
                "data://migrate",
                serde_json::json!({ "done": done, "total": total, "current": shown }),
            );
        }
    }

    // ③ 老版本把 Qdrant 存在 app_data_dir/qdrant，顺手搬过来
    let legacy_qdrant = default_data_root(app).join("qdrant");
    let new_qdrant = target.join("qdrant");
    if legacy_qdrant.is_dir() && !new_qdrant.exists() && legacy_qdrant != src.join("qdrant") {
        let mut q_done = 0u64;
        let q_total = dir_size(&legacy_qdrant);
        let _ = copy_tree(&legacy_qdrant, &new_qdrant, q_total, &mut q_done, app, &shown);
    }

    extensions::prepare_plugins(&target)?;
    // ④ 切根：内存里的 root 和 SQLite 连接都指向新位置
    {
        let mut g = state.root.lock().map_err(|_| "root 锁中毒".to_string())?;
        *g = target.clone();
    }
    db.0.reopen(&target.join("remindai.db"))
        .map_err(|e| format!("切换数据库失败：{e}"))?;

    // ⑤ 记指针（下次启动也走新目录）
    let _ = std::fs::write(root_pointer(app), target.to_string_lossy().as_bytes());

    // ⑥ 删旧目录：只有确认是「纯数据目录」才删，否则保留并提示
    let disposable = src.is_dir() && old_dir_is_disposable(app, &src);
    let mut removed = false;
    if disposable {
        removed = std::fs::remove_dir_all(&src).is_ok();
    }
    if !disposable {
        let _ = db.insert_log(
            "warn",
            "app",
            &format!(
                "旧目录 {} 里还有非 RemindAI 的文件，已保留未删除",
                src.display()
            ),
        );
    } else if !removed {
        let _ = db.insert_log(
            "warn",
            "app",
            &format!("旧数据目录未能删除：{}（可能仍被占用）", src.display()),
        );
    }

    // ⑦ 重启 Qdrant（新目录）
    if was_running {
        let _ = state.qdrant.start(app, old_port);
    }

    // ⑧ 收尾：把进度补到 100%，前端据此关闭加载条
    let _ = app.emit(
        "data://migrate",
        serde_json::json!({
            "done": total.max(done),
            "total": total.max(done),
            "current": shown,
        }),
    );
    let _ = db.insert_log(
        "info",
        "app",
        &format!("数据目录已迁移：{} → {}（旧目录已删除={removed}）", src.display(), target.display()),
    );

    Ok((target, removed, disposable))
}

/// 迁移数据目录到指定路径。
///
/// 必须是 async：同步命令跑在主线程，几 GB 的复制会把界面冻住
/// —— 之前加载条走到末尾突然假死就是这个原因。
#[tauri::command]
async fn data_migrate(app: tauri::AppHandle, to: String) -> ApiResult<serde_json::Value> {
    let state = app.state::<AppState>();
    let db = app.state::<AppDb>();
    // 用户选的是「放在哪」，真正的数据根是它下面的 com.remindai.v2。
    //
    // 不加这层会直接把 remindai.db、settings.json 撒进用户选的目录 ——
    // 之前选到「文档」就是这个后果，混进一堆系统文件里。
    let base = PathBuf::from(&to);
    let target = if base.file_name().map(|n| n == "com.remindai.v2").unwrap_or(false) {
        base.clone()
    } else {
        base.join("com.remindai.v2")
    };
    match run_migration(&app, &state, &db, target.clone()) {
        Ok((root, removed, disposable)) => ok(serde_json::json!({
            "root": root.to_string_lossy(),
            "sizeBytes": data_size(&root),
            "oldRemoved": removed,
            "oldKept": !disposable,
        })),
        Err(e) => err(e),
    }
}

/// 恢复默认目录：也是一次迁移（带进度条），不是只删指针。
#[tauri::command]
async fn data_root_reset(app: tauri::AppHandle) -> ApiResult<serde_json::Value> {
    let state = app.state::<AppState>();
    let db = app.state::<AppDb>();
    let target = default_data_root(&app);
    match run_migration(&app, &state, &db, target.clone()) {
        Ok((root, removed, disposable)) => {
            // 迁移已经把指针写成新目录；恢复默认要的是「没有指针」
            let ptr = root_pointer(&app);
            if ptr.exists() && root == default_data_root(&app) {
                let _ = std::fs::remove_file(&ptr);
            }
            ok(serde_json::json!({
                "root": root.to_string_lossy(),
                "sizeBytes": data_size(&root),
                "oldRemoved": removed,
                "oldKept": !disposable,
            }))
        }
        Err(e) => err(e),
    }
}

/// 设置自定义数据目录（只写指针，真正的搬移由 data_migrate 完成）
#[tauri::command]
fn get_root_dir(state: tauri::State<'_, AppState>) -> ApiResult<String> {
    ok(root_of(&state).to_string_lossy().to_string())
}

// ───────────────────────────── MCP ─────────────────────────────

/// 连接 stdio MCP 服务器。
///
/// 必须 async：Tauri 的同步命令跑在主线程上，而启动子进程 + 握手
/// 要等对方应答（几百毫秒到几秒）。同步写会让整个界面在这段时间里冻住。
#[tauri::command]
async fn mcp_connect_stdio(
    state: tauri::State<'_, AppState>,
    config: McpServerConfig,
) -> Result<ApiResult<McpConnectResult>, ()> {
    let mcp = state.mcp.clone();
    let res = tauri::async_runtime::spawn_blocking(move || mcp.connect_stdio(&config))
        .await
        .map_err(|_| ())?;
    Ok(match res {
        Ok(v) => ok(v),
        Err(e) => err(e),
    })
}

/// 连接 MCP 服务器（按 config.transport 路由）。
///
/// stdio 走子进程，sse / http 走 Rust 的远程客户端 —— 这三种现在都在 Rust，
/// 因为 WebView2 拿不到外部网络，之前 TS 里 fetch 的 sse/http 在真实环境里
/// 根本连不上，界面却显示"已连接"。
#[tauri::command]
async fn mcp_connect(
    state: tauri::State<'_, AppState>,
    config: McpServerConfig,
) -> Result<ApiResult<McpConnectResult>, ()> {
    let mut config = config;
    extensions::resolve_managed_cwd(&root_of(&state), &mut config);
    let mcp = state.mcp.clone();
    let res = tauri::async_runtime::spawn_blocking(move || match config.transport.as_str() {
        "stdio" => mcp.connect_stdio(&config),
        "sse" | "http" => mcp.connect_remote(&config),
        other => Err(format!("不支持的 MCP 传输：{other}")),
    })
    .await
    .map_err(|_| ())?;
    Ok(match res {
        Ok(v) => ok(v),
        Err(e) => err(e),
    })
}


/// 调用 MCP 工具。
///
/// 必须 async：工具执行时间完全由对方决定（sequentialthinking 一次可能好几秒），
/// 同步命令会把主线程连同界面一起卡住。
#[tauri::command]
async fn mcp_call_tool(
    job_id: Option<String>,
    state: tauri::State<'_, AppState>,
    server_id: String,
    tool_name: String,
    arguments: serde_json::Value,
) -> Result<ApiResult<String>, ()> {
    let mcp = state.mcp.clone();
    let res = tauri::async_runtime::spawn_blocking(move || {
        let job = foreground::Job::register(job_id)?;
        mcp.call_tool_for(&job, &server_id, &tool_name, arguments)
    })
    .await
    .map_err(|_| ())?;
    Ok(match res {
        Ok(v) => ok(v),
        Err(e) => err(e),
    })
}

/// 某台 MCP 服务器的 initialize 信息。
///
/// 里面带 serverInfo.instructions —— 服务器自己写的用途说明，
/// 比从工具名猜准得多，系统提示的目录应该用它。
#[tauri::command]
fn mcp_server_info(
    state: tauri::State<'_, AppState>,
    server_id: String,
) -> ApiResult<serde_json::Value> {
    match state.mcp.server_info(&server_id) {
        Some(v) => ok(v),
        None => err("服务器未连接".to_string()),
    }
}

/// 重新拉取工具清单。每轮任务开始都会调一次，同样不能占主线程。
#[tauri::command]
async fn mcp_refresh_tools(
    state: tauri::State<'_, AppState>,
    server_id: String,
) -> Result<ApiResult<Vec<McpToolDef>>, ()> {
    let mcp = state.mcp.clone();
    let res = tauri::async_runtime::spawn_blocking(move || mcp.refresh_tools(&server_id))
        .await
        .map_err(|_| ())?;
    Ok(match res {
        Ok(v) => ok(v),
        Err(e) => err(e),
    })
}

#[tauri::command]
fn mcp_disconnect(state: tauri::State<'_, AppState>, server_id: String) -> ApiResult<bool> {
    match state.mcp.disconnect(&server_id) {
        Ok(()) => ok(true),
        Err(e) => err(e),
    }
}

#[tauri::command]
fn mcp_connected_ids(state: tauri::State<'_, AppState>) -> ApiResult<Vec<String>> {
    ok(state.mcp.connected_ids())
}

/// 把本地图片读成 data URL。
///
/// 为什么不用 asset 协议：这台机器的 WebView2 加载 `http://asset.localhost`
/// 一律失败（和"任何网络请求都失败"是同一个根因）。data URL 不经过网络栈，
/// 实测可以正常显示，所以本地图片统一走这条路。
///
/// 只允许图片扩展名，并限制大小——这个命令等于"按路径读任意文件"，
/// 入口收窄一点，出错面小一点。
#[tauri::command]
async fn read_image_b64(path: String) -> Result<ApiResult<String>, ()> {
    const MAX_BYTES: u64 = 16 * 1024 * 1024;

    let res = tauri::async_runtime::spawn_blocking(move || -> Result<String, String> {
        use base64::{engine::general_purpose::STANDARD, Engine as _};

        let p = std::path::Path::new(&path);
        let ext = p
            .extension()
            .and_then(|e| e.to_str())
            .map(|e| e.to_ascii_lowercase())
            .unwrap_or_default();

        let mime = match ext.as_str() {
            "png" => "image/png",
            "jpg" | "jpeg" => "image/jpeg",
            "gif" => "image/gif",
            "webp" => "image/webp",
            "bmp" => "image/bmp",
            "svg" => "image/svg+xml",
            "ico" => "image/x-icon",
            "avif" => "image/avif",
            _ => return Err(format!("不是支持的图片类型：{}", path)),
        };

        let meta = std::fs::metadata(p).map_err(|e| format!("读不到文件信息：{e}"))?;
        if meta.len() > MAX_BYTES {
            return Err(format!("图片太大（{} MB）", meta.len() / 1024 / 1024));
        }

        let bytes = std::fs::read(p).map_err(|e| format!("读取失败：{e}"))?;
        Ok(format!("data:{};base64,{}", mime, STANDARD.encode(bytes)))
    })
    .await
    .map_err(|_| ())?;

    Ok(match res {
        Ok(v) => ok(v),
        Err(e) => err(e),
    })
}

// ───────────────────────────── 对外 API 服务 ─────────────────────────────

/// 本机可用于局域网访问的 IPv4。
///
/// 早先的实现用「UDP connect 外网地址再读 local_addr」，结果拿到的是代理软件
/// 的虚拟网卡（198.18.0.1），页面上显示出来反而误导人。改成枚举全部网卡：
///
/// - 排除回环
/// - 排除 169.254.*（未拿到 DHCP 的自动地址，连不通）
/// - 排除 198.18.0.0/15（Clash 等 TUN 模式的保留段）
/// - 私网段（10/8、172.16/12、192.168/16）优先展示
#[tauri::command]
fn local_ipv4() -> ApiResult<Vec<String>> {
    let mut rows: Vec<(u8, String)> = Vec::new();

    if let Ok(ifaces) = if_addrs::get_if_addrs() {
        for iface in ifaces {
            let ip = match iface.addr {
                if_addrs::IfAddr::V4(v4) => v4.ip,
                _ => continue,
            };
            if ip.is_loopback() {
                continue;
            }
            let s = ip.to_string();
            let o = ip.octets();

            // 未配置成功的自动地址
            if o[0] == 169 && o[1] == 254 {
                continue;
            }
            // 198.18.0.0/15：代理软件 TUN 用的保留段
            if o[0] == 198 && (o[1] == 18 || o[1] == 19) {
                continue;
            }

            // 私网优先（0 = 私网，1 = 其它）
            let private = matches!(o[0], 10)
                || (o[0] == 172 && (16..=31).contains(&o[1]))
                || (o[0] == 192 && o[1] == 168);
            let rank = if private { 0 } else { 1 };

            // 同一地址可能出现在多个网卡上，去重
            if !rows.iter().any(|(_, x)| x == &s) {
                rows.push((rank, s));
            }
        }
    }

    rows.sort();
    ok(rows.into_iter().map(|(_, ip)| ip).collect())
}

/// 通知前端「服务状态变了」。
///
/// 托盘菜单能直接开关服务，而服务页的状态是它自己 pull 来的 ——
/// 不推这个事件，托盘操作之后界面还显示"已停止"，两边对不上。
/// 反过来（界面操作）界面自己知道，所以只有托盘那条路曾经漏掉。
///
/// 用「变了」而不是带状态：状态查询各页各写了一份，让它自己重查最简单，
/// 也不会出现推送与查询结果不一致的窗口。
/// 访客沙盒根目录（<数据根>/online-visitors）。
///
/// 在线访客的所有文件操作都限制在这下面，绝不碰用户的工作区。
pub fn emit_server_changed(app: &tauri::AppHandle) {
    use tauri::Emitter;
    let _ = app.emit("server://changed", ());
}

#[tauri::command]
fn api_server_start(
    state: tauri::State<'_, AppState>,
    app: tauri::AppHandle,
    config: ApiServerConfig,
) -> ApiResult<ServerStatus> {
    // 把模型卡路径交给服务：/v1/models 据此列出全部卡片，
    // 请求按 model 路由到对应端点（中转站与官方各自独立）。
    let cards = root_of(&state).join("model_cards.json");

    let mut srv = state.api.lock().unwrap();
    // 借用 app 的副本：start 要把它交给桥，之后还要用它发事件
    let result = srv.start_with_cards(config, app.clone(), cards);
    drop(srv);
    emit_server_changed(&app);
    match result {
        Ok(v) => ok(v),
        Err(e) => err(e),
    }
}

/// 前端把 Agent 产生的事件回推给 API 服务。
// ───────────────────────────── 内置 Qdrant ─────────────────────────────

#[tauri::command]
fn qdrant_status(
    state: tauri::State<'_, AppState>,
    app: tauri::AppHandle,
) -> ApiResult<qdrant::QdrantStatus> {
    ok(state.qdrant.status(&app))
}

#[tauri::command]
fn qdrant_start(
    state: tauri::State<'_, AppState>,
    app: tauri::AppHandle,
    port: Option<u16>,
) -> ApiResult<qdrant::QdrantStatus> {
    match state.qdrant.start(&app, port.unwrap_or(qdrant::DEFAULT_PORT)) {
        Ok(v) => ok(v),
        Err(e) => err(e),
    }
}

#[tauri::command]
fn qdrant_stop(
    state: tauri::State<'_, AppState>,
    app: tauri::AppHandle,
) -> ApiResult<qdrant::QdrantStatus> {
    match state.qdrant.stop() {
        Ok(()) => ok(state.qdrant.status(&app)),
        Err(e) => err(e),
    }
}

/// 在系统文件管理器里定位一个路径。
///
/// Windows 用 `explorer /select,`，这样是「选中文件」而不是「打开所在目录」，
/// 用户一眼能看到目标在哪。
/// 把 base64 数据写成文件（图片生成结果用）。
///
/// 不复用 screenshot_save，因为那个按 PNG 处理；
/// 画图模型经常返回 JPEG/WebP，这里要原样落地。
/// 读一个图片文件并返回 data URI（图生图时作为参考图用）。
///
/// 为什么要经 Rust 而不是前端 fs 插件：工作区路径是用户任意选的，
/// fs 插件的 scope 覆盖不到，而且这里还能顺手做大小与类型校验。
/// 文件字节数，不存在时返回 -1。
///
/// 前端先问大小再决定要不要读，避免把几十 MB 的图读进内存才报错。
#[tauri::command]
fn file_size(path: String) -> i64 {
    std::fs::metadata(&path)
        .map(|m| m.len() as i64)
        .unwrap_or(-1)
}

/// 测试模型连通性。
///
/// 为什么放在 Rust：webview 里 `fetch` 走的是 WebView2 的网络栈，
/// 在本机实测连 `https://example.com` 都拿不到（关掉 CSP 也一样），
/// 而同一进程里 Rust 的 ureq 一切正常。把请求搬过来就绕开了这个问题。
///
/// 只发一条最小请求（max_tokens=16、非流式），成功返回一句可读结果。
#[tauri::command]
async fn test_model_connection(
    base_url: String,
    api_key: String,
    protocol: String,
    model: String,
) -> ApiResult<String> {
    let root = base_url.trim().trim_end_matches('/');
    if root.is_empty() {
        return err("缺少 Base URL".to_string());
    }
    if api_key.trim().is_empty() {
        return err("缺少 API Key".to_string());
    }
    if model.trim().is_empty() {
        return err("还没有选择模型".to_string());
    }

    let has_ver = root.ends_with("/v1")
        || root.ends_with("/v1beta")
        || root.ends_with("/v4")
        || root.ends_with("/v3");

    let (url, headers_are_google) = match protocol.as_str() {
        "anthropic" => (
            if has_ver {
                format!("{root}/messages")
            } else {
                format!("{root}/v1/messages")
            },
            false,
        ),
        "gemini" => (
            if has_ver {
                format!("{root}/models/{}:generateContent", model.trim())
            } else {
                format!("{root}/v1beta/models/{}:generateContent", model.trim())
            },
            true,
        ),
        _ => (
            if has_ver {
                format!("{root}/chat/completions")
            } else {
                format!("{root}/v1/chat/completions")
            },
            false,
        ),
    };

    let body = match protocol.as_str() {
        "anthropic" => serde_json::json!({
            "model": model.trim(),
            "max_tokens": 16,
            "messages": [{ "role": "user", "content": "hi" }],
        }),
        "gemini" => serde_json::json!({
            "contents": [{ "role": "user", "parts": [{ "text": "hi" }] }],
            "generationConfig": { "maxOutputTokens": 16 },
        }),
        _ => serde_json::json!({
            "model": model.trim(),
            "max_tokens": 16,
            "stream": false,
            "messages": [{ "role": "user", "content": "hi" }],
        }),
    };

    let req = crate::outbound::agent().post(&url)
        .timeout(std::time::Duration::from_secs(40))
        .set("Content-Type", "application/json");

    let req = match protocol.as_str() {
        "anthropic" => req
            .set("x-api-key", api_key.trim())
            .set("anthropic-version", "2023-06-01"),
        "gemini" => {
            let _ = headers_are_google;
            req.set("x-goog-api-key", api_key.trim())
        }
        _ => req.set("Authorization", &format!("Bearer {}", api_key.trim())),
    };

    match req.send_json(body) {
        Ok(resp) => {
            let status = resp.status();
            let text = resp.into_string().unwrap_or_default();
            // 只要能解析出 JSON 就说明整条链路（网络 / 鉴权 / 模型）是通的
            match serde_json::from_str::<serde_json::Value>(&text) {
                Ok(v) => {
                    if v.get("error").is_some() {
                        err(format!(
                            "HTTP {status}：{}",
                            text.chars().take(200).collect::<String>()
                        ))
                    } else {
                        ok(format!("连接成功（HTTP {status}）"))
                    }
                }
                Err(_) => err(format!(
                    "HTTP {status} 返回的不是 JSON：{}",
                    text.chars().take(200).collect::<String>()
                )),
            }
        }
        Err(ureq::Error::Status(code, resp)) => {
            let text = resp.into_string().unwrap_or_default();

            // 画图模型不接 Chat Completions。用户把 gpt-image-* 之类的卡拿来点
            // 「测试连接」时，这里会收到 400。与其甩一句英文报错，
            // 不如改去 /v1/models 确认它确实在线，并说明该去哪儿用。
            let looks_like_image_endpoint = code == 400
                && (text.contains("Chat Completions") || text.contains("chat completions"));

            if looks_like_image_endpoint {
                if model_exists_in_list(&root, &api_key, protocol.as_str(), model.trim()) {
                    return ok(format!(
                        "这是画图模型（Chat 接口不支持它，属于正常）：已在 /v1/models 中确认 {model} 存在。请在输入区的「画图」里选用它。"
                    ));
                }
                return err(format!(
                    "这是画图模型，Chat 接口不支持它；但 /v1/models 里也没有 {model}，请检查模型名。"
                ));
            }

            err(format!(
                "HTTP {code}：{}",
                text.chars().take(300).collect::<String>()
            ))
        }
        Err(e) => err(format!("请求失败：{e}")),
    }
}

/// 把待预览的 HTML 写到数据目录下，返回绝对路径。
///
/// 为什么不直接用 <iframe srcDoc>：srcdoc 文档的 URL 是 about:srcdoc，
/// 会被主窗口 CSP 的 default-src 'self' 拦掉（表现为空白），
/// 而且父窗口的 script-src 'self' 也会挡死预览内容里的内联脚本 ——
/// 图表类 HTML 一律跑不起来。
///
/// 落成文件后用 asset 协议加载，那是独立文档，有自己的 CSP。
/// 只允许写入固定的 preview 目录，避免变成任意文件写入。
#[tauri::command]
fn write_preview_html(state: tauri::State<'_, AppState>, html: String) -> ApiResult<String> {
    let root = root_of(&state);
    let dir = root.join("preview");
    if let Err(e) = std::fs::create_dir_all(&dir) {
        return err(format!("建目录失败：{e}"));
    }

    let millis = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let name = format!("preview-{millis}.html");
    let path = dir.join(&name);
    if let Err(e) = std::fs::write(&path, html.as_bytes()) {
        return err(format!("写入失败：{e}"));
    }

    // 顺手清理旧文件：预览是临时产物，攒着没意义
    if let Ok(entries) = std::fs::read_dir(&dir) {
        let mut olds: Vec<_> = entries
            .flatten()
            .filter(|e| {
                e.file_name()
                    .to_string_lossy()
                    .starts_with("preview-")
            })
            .collect();
        if olds.len() > 8 {
            olds.sort_by_key(|e| e.metadata().and_then(|m| m.modified()).ok());
            for e in olds.iter().take(olds.len().saturating_sub(8)) {
                let _ = std::fs::remove_file(e.path());
            }
        }
    }

    ok(path.to_string_lossy().to_string())
}

/// 代发 JSON POST，返回原始响应文本。
///
/// 和 fetch_models_raw 同样的理由：本机 webview 的 fetch 连 example.com
/// 都拿不到，而 Rust 正常。画图请求之前走的是 webview fetch，
/// 所以应用里画图一直不通 —— 跟用户填的 key 无关。
///
/// 超时给足：生图接口常见 20~40 秒，慢的能到一两分钟。
#[tauri::command]
async fn http_post_json(
    url: String,
    api_key: String,
    protocol: String,
    body: serde_json::Value,
    timeout_secs: Option<u64>,
) -> ApiResult<String> {
    if !url.starts_with("http://") && !url.starts_with("https://") {
        return err("只支持 http/https".to_string());
    }

    let req = crate::outbound::agent().post(&url)
        .timeout(std::time::Duration::from_secs(timeout_secs.unwrap_or(300)))
        .set("Content-Type", "application/json");

    let req = match protocol.as_str() {
        "gemini" => req.set("x-goog-api-key", api_key.trim()),
        "anthropic" => req
            .set("x-api-key", api_key.trim())
            .set("anthropic-version", "2023-06-01"),
        _ => req.set("Authorization", &format!("Bearer {}", api_key.trim())),
    };

    match req.send_json(body) {
        Ok(resp) => match resp.into_string() {
            Ok(t) => ok(t),
            Err(e) => err(format!("读取响应失败：{e}")),
        },
        Err(ureq::Error::Status(code, resp)) => {
            let t = resp.into_string().unwrap_or_default();
            err(format!("HTTP {code}：{}", t.chars().take(400).collect::<String>()))
        }
        Err(e) => err(format!("请求失败：{e}")),
    }
}

/// 在 /v1/models 里找某个模型 id 是否存在。
fn model_exists_in_list(root: &str, api_key: &str, protocol: &str, model: &str) -> bool {
    let has_ver = root.ends_with("/v1")
        || root.ends_with("/v1beta")
        || root.ends_with("/v4")
        || root.ends_with("/v3");
    let url = match protocol {
        "gemini" => {
            if has_ver {
                format!("{root}/models")
            } else {
                format!("{root}/v1beta/models")
            }
        }
        _ => {
            if has_ver {
                format!("{root}/models")
            } else {
                format!("{root}/v1/models")
            }
        }
    };

    let req = crate::outbound::agent().get(&url)
        .timeout(std::time::Duration::from_secs(20));
    let req = match protocol {
        "anthropic" => req
            .set("x-api-key", api_key.trim())
            .set("anthropic-version", "2023-06-01"),
        "gemini" => req.set("x-goog-api-key", api_key.trim()),
        _ => req.set("Authorization", &format!("Bearer {}", api_key.trim())),
    };

    match req.call() {
        Ok(r) => r.into_string().unwrap_or_default().contains(&format!("\"{model}\"")),
        Err(_) => false,
    }
}

/// 拉取模型列表，返回原始 JSON 文本，由前端按协议解析。
///
/// 为什么放在 Rust：很多中转站的 `GET /v1/models` 不带
/// `Access-Control-Allow-Origin`（`POST /v1/chat/completions` 却带），
/// 于是对话能用、列模型却被 webview 拦掉。
/// 请求在 Rust 里发就没有同源策略这回事。
///
/// 只做取数，不做解析 —— 三种协议的响应形状差异留在前端，
/// 那边已经有单测覆盖。
#[tauri::command]
async fn fetch_models_raw(
    base_url: String,
    api_key: String,
    protocol: String,
) -> ApiResult<String> {
    match fetch_models_body(&base_url, &api_key, &protocol) {
        Ok(v) => ok(v),
        Err(e) => err(e),
    }
}

/// 真正去上游拉模型列表。
///
/// 抽出来是因为在线访客的自带模型也要「检测」，两处必须用同一套
/// 端点拼接和鉴权头 —— 否则桌面端能测出来、网页端测不出来。
pub(crate) fn fetch_models_body(
    base_url: &str,
    api_key: &str,
    protocol: &str,
) -> Result<String, String> {
    let root = base_url.trim().trim_end_matches('/');
    if root.is_empty() {
        return Err("缺少 Base URL".to_string());
    }
    if api_key.trim().is_empty() {
        return Err("缺少 API Key".to_string());
    }

    let has_ver = root.ends_with("/v1")
        || root.ends_with("/v1beta")
        || root.ends_with("/v4")
        || root.ends_with("/v3");

    let url = match protocol {
        "gemini" => {
            if has_ver {
                format!("{root}/models")
            } else {
                format!("{root}/v1beta/models")
            }
        }
        _ => {
            if has_ver {
                format!("{root}/models")
            } else {
                format!("{root}/v1/models")
            }
        }
    };

    let req = crate::outbound::agent().get(&url)
        .timeout(std::time::Duration::from_secs(30));

    let req = match protocol {
        "anthropic" => req
            .set("x-api-key", api_key.trim())
            .set("anthropic-version", "2023-06-01"),
        "gemini" => req.set("x-goog-api-key", api_key.trim()),
        _ => req.set("Authorization", &format!("Bearer {}", api_key.trim())),
    };

    match req.call() {
        Ok(resp) => resp
            .into_string()
            .map_err(|e| format!("读取响应失败：{e}")),
        Err(ureq::Error::Status(code, resp)) => {
            let body = resp.into_string().unwrap_or_default();
            Err(format!(
                "HTTP {code}：{}",
                body.chars().take(300).collect::<String>()
            ))
        }
        Err(e) => Err(format!("请求失败：{e}")),
    }
}

/// 把已压好的头像写进 model-icons，返回绝对路径。
///
/// 前端用 canvas 压到 100x100 后传 data URI 过来，这里只管落盘。
/// 目录和命名集中在这一处，前端不需要知道 AppData 在哪儿。
#[tauri::command]
fn save_avatar(
    state: tauri::State<'_, AppState>,
    // 保留 app 仅为将来需要，实际路径跟数据根走
    _app: tauri::AppHandle,
    data: String,
    name: String,
) -> ApiResult<String> {
    // 必须跟着「数据目录」设置走：之前用的是 Tauri 默认 app_data_dir，
    // 用户把数据根改到别处后，头像会孤立地留在 %APPDATA% 下。
    let dir = root_of(&state).join("model-icons");
    if let Err(e) = std::fs::create_dir_all(&dir) {
        return err(format!("创建图标目录失败：{e}"));
    }

    let safe: String = name
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '_' })
        .collect();
    let safe = if safe.trim_matches('_').is_empty() {
        "icon".to_string()
    } else {
        safe
    };

    // 每次存成不同的文件名：路径一变，<img src> 就变，
    // WebView 不会拿旧缓存糊弄用户。
    // 之前固定叫 <卡ID>.png，换头像后路径一模一样，界面看起来「没换」。
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let path = dir.join(format!("{safe}-{stamp}.png"));
    let out = path.display().to_string();

    // ApiResult 是信封结构不是 Result，这里不能直接用 `?`
    let written = save_base64_file(data, out.clone());
    if !written.ok {
        return err(written.error.unwrap_or_else(|| "保存头像失败".to_string()));
    }

    // 清掉同一张卡的旧图标，避免目录里越积越多
    if let Ok(entries) = std::fs::read_dir(&dir) {
        for e in entries.flatten() {
            let p = e.path();
            if p == path {
                continue;
            }
            let fname = e.file_name().to_string_lossy().to_string();
            if fname.starts_with(&format!("{safe}-")) && fname.ends_with(".png") {
                let _ = std::fs::remove_file(&p);
            }
        }
    }

    ok(out)
}

/// 下载网络图片，返回 `data:<mime>;base64,...`。
///
/// 为什么必须由 Rust 做：webview 里 fetch 远程图片会被 CORS 挡，
/// 而且用户填的地址常常没有 Access-Control-Allow-Origin。
///
/// 为什么回 data URI 而不是落盘：
/// 前端要用 canvas 把头像压到 100x100，而 `asset:` 协议加载的图会污染 canvas，
/// `toDataURL()` 会抛 SecurityError。data URI 不跨源，压缩后就不会有这个问题。
///
/// 安全约束：
/// - 只接受 image/* 响应，避免被当成任意文件下载器
/// - 5MB 上限

#[tauri::command]
async fn download_image_to(url: String) -> ApiResult<String> {
    if !url.starts_with("http://") && !url.starts_with("https://") {
        return err("只支持 http/https 图片地址".to_string());
    }

    let resp = match crate::outbound::agent().get(&url)
        .timeout(std::time::Duration::from_secs(25))
        .call()
    {
        Ok(r) => r,
        Err(e) => return err(format!("下载失败：{e}")),
    };

    let ctype = resp
        .header("content-type")
        .unwrap_or("")
        .to_lowercase();
    if !ctype.starts_with("image/") {
        return err(format!("返回的不是图片（Content-Type: {ctype}）"));
    }

    let ext = if ctype.contains("svg") {
        "svg"
    } else if ctype.contains("jpeg") || ctype.contains("jpg") {
        "jpg"
    } else if ctype.contains("webp") {
        "webp"
    } else if ctype.contains("gif") {
        "gif"
    } else if ctype.contains("x-icon") || ctype.contains("ico") {
        "ico"
    } else {
        "png"
    };

    // 最多读 5MB，超了直接拒
    const MAX: u64 = 5 * 1024 * 1024;
    let mut buf = Vec::new();
    {
        use std::io::Read;
        let mut reader = resp.into_reader().take(MAX + 1);
        if let Err(e) = reader.read_to_end(&mut buf) {
            return err(format!("读取响应失败：{e}"));
        }
    }
    if buf.len() as u64 > MAX {
        return err("图片超过 5MB，已中止".to_string());
    }
    if buf.is_empty() {
        return err("响应为空".to_string());
    }

    let b64 = base64_encode(&buf);
    ok(format!("data:image/{ext};base64,{b64}"))
}

/// 标准 base64 编码（带 padding）。
fn base64_encode(input: &[u8]) -> String {
    const T: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let b = [
            chunk[0],
            *chunk.get(1).unwrap_or(&0),
            *chunk.get(2).unwrap_or(&0),
        ];
        let n = ((b[0] as u32) << 16) | ((b[1] as u32) << 8) | b[2] as u32;
        out.push(T[(n >> 18) as usize & 63] as char);
        out.push(T[(n >> 12) as usize & 63] as char);
        out.push(if chunk.len() > 1 {
            T[(n >> 6) as usize & 63] as char
        } else {
            '='
        });
        out.push(if chunk.len() > 2 {
            T[n as usize & 63] as char
        } else {
            '='
        });
    }
    out
}

#[tauri::command]
fn read_image_base64(path: String, max_bytes: Option<u64>) -> ApiResult<String> {
    let p = abs_path(&path);
    if !p.is_file() {
        return err(format!("文件不存在：{path}"));
    }
    let meta = match std::fs::metadata(&p) {
        Ok(m) => m,
        Err(e) => return err(format!("读取失败：{e}")),
    };
    // 参考图默认上限 20MB：再大对画图模型也没意义，只会拖慢上传
    let limit = max_bytes.unwrap_or(20 * 1024 * 1024);
    if meta.len() > limit {
        return err(format!(
            "图片过大（{} MB），上限 {} MB",
            meta.len() / 1024 / 1024,
            limit / 1024 / 1024
        ));
    }

    let mime = match p
        .extension()
        .map(|e| e.to_string_lossy().to_lowercase())
        .unwrap_or_default()
        .as_str()
    {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "gif" => "image/gif",
        "bmp" => "image/bmp",
        other => return err(format!("不支持的图片格式：{other}")),
    };

    use base64::{engine::general_purpose::STANDARD, Engine as _};
    match std::fs::read(&p) {
        Ok(bytes) => ok(format!(
            "data:{mime};base64,{}",
            STANDARD.encode(&bytes)
        )),
        Err(e) => err(format!("读取失败：{e}")),
    }
}

#[tauri::command]
fn save_base64_file(data: String, out_path: String) -> ApiResult<u64> {
    // 允许客户端传 data URI 前缀
    let raw = match data.find("base64,") {
        Some(i) => &data[i + 7..],
        None => &data[..],
    };
    use base64::{engine::general_purpose::STANDARD, Engine as _};
    let bytes = match STANDARD.decode(raw.trim()) {
        Ok(b) => b,
        Err(e) => return err(format!("base64 解码失败：{e}")),
    };

    let path = abs_path(&out_path);
    if let Some(parent) = path.parent() {
        if let Err(e) = std::fs::create_dir_all(parent) {
            return err(format!("创建目录失败：{e}"));
        }
    }
    match std::fs::write(&path, &bytes) {
        Ok(()) => ok(bytes.len() as u64),
        Err(e) => err(format!("写入失败：{e}")),
    }
}

#[tauri::command]
fn reveal_path(path: String) -> ApiResult<bool> {
    let p = std::path::Path::new(&path);
    if !p.exists() {
        return err(format!("路径不存在：{path}"));
    }
    #[cfg(windows)]
    {
        let arg = format!("/select,{}", p.display());
        match std::process::Command::new("explorer").quiet().arg(arg).spawn() {
            Ok(_) => return ok(true),
            Err(e) => return err(format!("打开文件管理器失败：{e}")),
        }
    }
    #[cfg(not(windows))]
    {
        let dir = if p.is_dir() {
            p.to_path_buf()
        } else {
            p.parent().map(|x| x.to_path_buf()).unwrap_or_default()
        };
        match std::process::Command::new("xdg-open").quiet().arg(dir).spawn() {
            Ok(_) => ok(true),
            Err(e) => err(format!("打开文件管理器失败：{e}")),
        }
    }
}

#[tauri::command]
fn api_push(
    state: tauri::State<'_, AppState>,
    request_id: String,
    event: agent_bridge::AgentPush,
) -> ApiResult<bool> {
    let srv = state.api.lock().unwrap();
    ok(srv.push_agent(&request_id, event))
}

#[tauri::command]
fn api_server_stop(
    state: tauri::State<'_, AppState>,
    app: tauri::AppHandle,
) -> ApiResult<ServerStatus> {
    let mut srv = state.api.lock().unwrap();
    let result = srv.stop().map(|_| srv.status());
    drop(srv);
    emit_server_changed(&app);
    match result {
        Ok(v) => ok(v),
        Err(e) => err(e),
    }
}

#[tauri::command]
fn api_server_status(state: tauri::State<'_, AppState>) -> ApiResult<ServerStatus> {
    ok(state.api.lock().unwrap().status())
}

// ───────────────────────────── 启动 ─────────────────────────────

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    if version_switch::worker_mode() { return; }
    let mut context = tauri::generate_context!();
    // The browser owns User-Agent on fetch (including multipart image edits)
    // and resource requests. Set it before creating the first WebView.
    for window in &mut context.config_mut().app.windows {
        window.user_agent = Some(outbound::USER_AGENT.to_owned());
    }
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
                // 第二个实例被拦下来了：把已有窗口拉到前台，
                // 用户点桌面图标时就该是「回到那个窗口」而不是「再开一个」
                if let Some(w) = app.get_webview_window("main") {
                    let _ = w.show();
                    let _ = w.unminimize();
                    let _ = w.set_focus();
                }
            }))
            .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_opener::init())
        .setup(|app| {
            // 任务栏 / 窗口图标。
            // exe 资源里其实已经有图标了（tauri-build 会嵌），但 Tauri 不会把它
            // 自动设成**窗口**图标，于是任务栏显示 Windows 的通用占位图。
            // 这里在运行时补一次。
            if let Some(w) = app.get_webview_window("main") {
                if let Ok(img) =
                    tauri::image::Image::from_bytes(include_bytes!("../icons/128x128.png"))
                {
                    let _ = w.set_icon(img);
                }
            }

            // 数据根目录：默认 <AppData>/RemindAI，
            // 但用户可以在设置里改到别处（比如放到同步盘）。
            // 指针文件必须存在**不受根目录影响**的位置，
            // 否则改了目录之后下次启动就找不到自己写的指针了。
            let default_root = app
                .path()
                .app_data_dir()
                .unwrap_or_else(|_| PathBuf::from("."));
            let pointer = app
                .path()
                .app_config_dir()
                .unwrap_or_else(|_| default_root.clone())
                .join("data-root.txt");

            let custom = std::fs::read_to_string(&pointer)
                .ok()
                .map(|t| t.trim().to_string())
                .filter(|t| !t.is_empty())
                .map(PathBuf::from)
                .filter(|p| p.is_dir());

            let root = custom.unwrap_or_else(|| default_root.clone());
            let _ = std::fs::create_dir_all(&root);
            if let Err(e) = extensions::prepare_plugins(&root) {
                eprintln!("初始化插件目录失败 {e}");
            }

            // 老版本把 Qdrant 存在 app_data_dir/qdrant；现在存储跟着数据根走。
            // 自定义过数据目录的老用户升级上来时，把向量库搬一次，别让它变成孤儿。
            {
                let legacy_qdrant = default_root.join("qdrant");
                let new_qdrant = root.join("qdrant");
                if root != default_root && legacy_qdrant.is_dir() && !new_qdrant.exists() {
                    let total = dir_size(&legacy_qdrant);
                    let mut done = 0u64;
                    let _ = copy_tree(
                        &legacy_qdrant,
                        &new_qdrant,
                        total,
                        &mut done,
                        app.handle(),
                        &new_qdrant.to_string_lossy(),
                    );
                    let _ = std::fs::remove_dir_all(&legacy_qdrant);
                }
            }

            // SQLite 打开失败不应该让整个应用起不来，
            // 但要留下明确日志，避免变成"会话存不下来"的静默故障。
            let db_path = root.join("remindai.db");
            let database = match db::Db::open(&db_path) {
                Ok(d) => d,
                Err(e) => {
                    eprintln!("[RemindAI] 打开数据库失败 {}：{e}", db_path.display());
                    // 退到内存库，保证应用可用（数据不持久）
                    db::Db::open(std::path::Path::new(":memory:"))
                        .expect("内存数据库也无法打开")
                }
            };

            app.manage(AppDb(database));
            app.manage(commands_online::OnlineState(std::sync::Mutex::new(
                online::OnlineServer::new(),
            )));

            // 托盘菜单项的句柄要先托管，setup 里才能取到
            app.manage(tray::TrayState::new());

            // 系统托盘：图标与任务栏、桌面快捷方式用的是同一个 logo
            if let Err(e) = tray::setup(app.handle()) {
                eprintln!("[tray] 创建托盘失败：{e}");
            }
            
    app.manage(AppState {
                root: Mutex::new(root),
                jobs: JobManager::new(),
                mcp: std::sync::Arc::new(McpManager::new()),
                api: Mutex::new(ApiServer::new()),
                qdrant: qdrant::QdrantManager::new(),
            });

            // 启动事件写进日志表。
            //
            // 必须放在 manage(AppState) **之后** —— 这段要用 root_of(&state)，
            // 而 app.state::<AppState>() 在没 manage 之前会 panic，
            // setup 直接中断，日志表一条都写不进去（之前就是这个原因）。
            {
                let db = app.state::<AppDb>();
                let version = app.package_info().version.to_string();
                let state = app.state::<AppState>();
                let root = root_of(&state);
                let _ = db.insert_log("info", "app", &format!("应用启动 v{version}"));
                let _ = db.insert_log("info", "app", &format!("数据根：{}", root.display()));
                let _ = db.insert_log(
                    "info",
                    "app",
                    &format!(
                        "调试模式：{}；系统：{}",
                        if debug_on() { "开" } else { "关" },
                        std::env::consts::OS
                    ),
                );
            }
            Ok(())
        })
        // 本地静态资源协议。
        //
        // 两个用处：
        //   1. HTML 预览（iframe 用 srcdoc，这条主要用于「另存为」的落盘文件）
        //   2. **Live2D 模型加载** —— PIXI 用 XHR 读 .moc3 / 贴图 / json，
        //      跨源请求必须带 CORS 头，否则一律 Failed to fetch。
        //      asset:// 的响应没有这些头，所以自己造。
        //
        // 路由：
        //   /live2d/<相对路径>  -> <数据根>/live2d/<相对路径>
        //   /preview/<文件名>   -> <数据根>/preview/<文件名>
        .register_uri_scheme_protocol("rpreview", |ctx, request| {
            use tauri::Manager;

            fn resp(status: u16, ct: &str, body: Vec<u8>) -> tauri::http::Response<Vec<u8>> {
                tauri::http::Response::builder()
                    .status(status)
                    .header("Content-Type", ct)
                    .header("Cache-Control", "no-store")
                    // 关键：让 webview 里的 fetch/XHR 能读到
                    .header("Access-Control-Allow-Origin", "*")
                    .header("Access-Control-Allow-Headers", "*")
                    .header("Access-Control-Allow-Methods", "GET, OPTIONS")
                    .body(body)
                    .unwrap()
            }

            /// 只要 %XX 这一种，够处理中文目录名和空格
            fn pct_decode(s: &str) -> String {
                let b = s.as_bytes();
                let mut out: Vec<u8> = Vec::with_capacity(b.len());
                let mut i = 0;
                while i < b.len() {
                    if b[i] == b'%' && i + 2 < b.len() {
                        let hex = std::str::from_utf8(&b[i + 1..i + 3]).unwrap_or("");
                        if let Ok(v) = u8::from_str_radix(hex, 16) {
                            out.push(v);
                            i += 3;
                            continue;
                        }
                    }
                    out.push(b[i]);
                    i += 1;
                }
                String::from_utf8_lossy(&out).to_string()
            }

            let raw = pct_decode(request.uri().path().trim_start_matches('/'));

            // 目录穿越：解码后再查，%2e%2e 也拦得住
            if raw.contains("..") {
                return resp(400, "text/plain; charset=utf-8", b"bad path".to_vec());
            }

            let st = ctx.app_handle().state::<AppState>();
            let root = root_of(&st);

            let file = if let Some(rest) = raw.strip_prefix("live2d/") {
                root.join("live2d").join(rest)
            } else if let Some(rest) = raw.strip_prefix("preview/") {
                root.join("preview").join(rest)
            } else if raw.starts_with("preview-") && raw.ends_with(".html") {
                // 兼容早先的单段路径
                root.join("preview").join(&raw)
            } else {
                return resp(404, "text/plain; charset=utf-8", b"not found".to_vec());
            };

            let ct = match file
                .extension()
                .map(|e| e.to_string_lossy().to_lowercase())
                .unwrap_or_default()
                .as_str()
            {
                "html" | "htm" => "text/html; charset=utf-8",
                "json" => "application/json; charset=utf-8",
                "png" => "image/png",
                "jpg" | "jpeg" => "image/jpeg",
                "webp" => "image/webp",
                "css" => "text/css; charset=utf-8",
                "js" => "application/javascript; charset=utf-8",
                _ => "application/octet-stream",
            };

            let mut target = file.clone();
            let mut data = std::fs::read(&target).ok();

            // 用户目录没有 → 退回内置资源目录（内置模型不在数据根下）
            if data.is_none() {
                if let Some(rest) = raw.strip_prefix("live2d/") {
                    for root in builtin_live2d_roots(ctx.app_handle()) {
                        let cand = root.join(rest);
                        if let Ok(bytes) = std::fs::read(&cand) {
                            target = cand;
                            data = Some(bytes);
                            break;
                        }
                    }
                }
            }

            match data {
                Some(bytes) => resp(200, ct, bytes),
                None => {
                    let _ = target;
                    resp(404, "text/plain; charset=utf-8", b"missing".to_vec())
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            list_workspaces,
            import_workspace,
            rename_workspace,
            remove_workspace,
            list_skills,
            link_skill,
            unlink_skill,
            read_skill_body,
            fs_read_absolute,
            fs_stat,
            fs_read,
            fs_write,
            fs_delete,
            fs_list,
            fs_search,
            shell_exec,
            foreground::foreground_cancel,
            shell_exec_background,
            shell_job_output,
            shell_job_kill,
            shell_job_info,
            app_pid,
            adb_devices,
            adb_run,
            adb_screenshot,
            android_env,
            adb_find_apks,
            apk_badging,
            adb_ui_state,
            adb_ui_dump,
            app_exit,
            app_minimize_to_tray,

            store_read,
            store_write,
            get_root_dir,
            workspace::skill_import_zip,
            tray::tray_set_checks,
            data_root_info,
            data_migrate,

            data_root_reset,
            mcp_connect_stdio,
            mcp_connect,
            mcp_call_tool,
            mcp_refresh_tools,
            mcp_server_info,
            read_image_b64,
            mcp_disconnect,
            mcp_connected_ids,
            api_server_start,
            api_push,
            reveal_path,
            save_base64_file,
            read_image_base64,
            download_image_to,
            fetch_models_raw,
            http_post_json,
            http_request,
            set_debug_mode,
            debug_log,
            skill_import_zip_b64,
            write_preview_html,
            list_builtin_skills,
            read_builtin_skill_body,
            list_user_skills,
            read_user_skill_body,
            remove_user_skill,
            skill_import_zip_global,
            open_path_external,
            open_url_external,
            copy_file_to,
            list_live2d_models,

            read_model_files,

            set_webview_zoom,

            bundled_archify_dir,
            bins::rg_search,
            bins::rtk_run,
            embed_texts,
            tts_volcano,
            play_audio,
            stop_audio,
            test_model_connection,
            llm_stream::llm_stream,
            llm_stream::llm_stream_abort,
            save_avatar,
            file_size,
            online_users,
            online_kick,
            online_set_paused,
            online_set_allowlist,
            qdrant_status,
            qdrant_start,
            qdrant_stop,
            api_server_stop,
            api_server_status,
            // 记忆
            commands_memory::memory_add,
            commands_memory::memory_usage,
            commands_memory::memory_recall,
            commands_memory::memory_list,
            commands_memory::memory_delete,
            commands_memory::memory_count,
            commands_memory::memory_clear,

            // 知识库
            commands_memory::kb_create,
            commands_memory::kb_list,
            commands_memory::kb_update,
            commands_memory::kb_delete,
            commands_memory::kb_documents,
            commands_memory::kb_delete_document,
            commands_memory::kb_scan_dir,
            commands_memory::kb_record_failure,
            commands_memory::kb_set_document_status,

            commands_memory::kb_split_text,
            commands_memory::kb_add_document,
            commands_memory::kb_append_chunks,
            commands_memory::kb_search,
            // 会话与消息

            // 日志

            log_event,
            commands_log::log_days,
            local_ipv4,

            commands_log::log_list,
            commands_log::log_clear,
            // 系统集成
            commands_system::export_conversation,
            commands_system::detect_toolchain,
            commands_system::import_font,
            commands_system::list_fonts,
            commands_system::delete_font,
            updates::check_update,
            version_switch::version_prepare,
            version_switch::version_apply,
            version_switch::version_ready,
            extensions::plugin_list,
            extensions::plugin_set_enabled,
            extensions::plugin_delete,
            extensions::plugin_folder,
            extensions::plugin_test_install,
            extensions::plugin_run,
            extensions::plugin_cancel,
            extensions::mcp_test_card,
            // Office 与文档抽取
            commands_office::office_word_read,
            commands_office::office_word_write,
            commands_office::office_excel_read,
            commands_office::office_excel_write,
            commands_office::extract_document_text,
            // 截图
            commands_capture::screenshot_monitors,
            commands_capture::screenshot_capture,

            commands_capture::screenshot_save,
            // 自测：看窗口 / 抓窗口 / 抓整屏 / 列进程
            commands_capture::debug_list_windows,
            commands_capture::debug_capture_window,
            commands_capture::debug_capture_screen,
            commands_capture::debug_restore_window,
            commands_capture::debug_close_window,
            commands_capture::debug_window_text,
            commands_capture::debug_click,
            commands_capture::debug_key_press,
            commands_capture::debug_type_text,
            commands_capture::debug_list_processes,
            // 在线访问
            commands_online::online_start,
            commands_online::online_stop,
            commands_online::online_status,
            commands_online::online_push,
        ])
        .on_window_event(|window, event| {
            // 关窗时不直接退，交给前端弹三选（取消 / 退出 / 最小化到托盘）。
            // 前端如果决定真退出，会调用 app_exit 命令。
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let _ = window.emit("app://close-requested", ());
            }
        })
        .run(context)
        .expect("启动 Tauri 应用失败");
}

#[cfg(test)]
mod path_tests {
    use super::*;

    /// verbatim 路径（`\\?\C:\...`）里的 `/` 必须被换成 `\`。
    ///
    /// 这是「generate_image 报 os error 123」的直接修复点：工作区路径来自
    /// canonicalize，前端又按 `{工作区}/.toolshell/images/x.png` 拼接，
    /// verbatim 前缀下 `/` 不是分隔符 → CreateFile 直接拒绝。
    #[test]
    fn abs_path_normalizes_separators_on_windows() {
        let p = abs_path(r"\\?\C:\Users\me\LogoD/.toolshell/images/x.png");
        let s = p.to_string_lossy().to_string();
        if cfg!(windows) {
            assert!(!s.contains('/'), "还有正斜杠：{s}");
            assert!(s.ends_with(r".toolshell\images\x.png"), "{s}");
        }
    }

    /// 正常路径不能被改动（别把 Unix 路径里的分隔符搞坏）。
    #[test]
    fn abs_path_keeps_plain_paths() {
        let s = abs_path(r"C:\Users\me\a.png").to_string_lossy().to_string();
        assert!(s.ends_with(r"a.png"), "{s}");
    }
}

#[cfg(test)]
mod models_probe_tests {
    use super::*;

    /// 真实探测 `fetch_models_raw`：
    /// 这是模型下拉框背后真正会执行的那段代码，
    /// 用真凭据跑一遍才能确认「不是 CORS 也不是拼接错」。
    ///
    /// 门控：MODELS_BASE_URL / MODELS_API_KEY（可加 MODELS_PROTOCOL）
    #[test]
    fn live_fetch_models_raw() {
        let (base, key) = match (
            std::env::var("MODELS_BASE_URL"),
            std::env::var("MODELS_API_KEY"),
        ) {
            (Ok(b), Ok(k)) if !b.trim().is_empty() && !k.trim().is_empty() => (b, k),
            _ => {
                eprintln!("跳过：没有配置 MODELS_BASE_URL / MODELS_API_KEY");
                return;
            }
        };
        let protocol = std::env::var("MODELS_PROTOCOL").unwrap_or_else(|_| "openai".to_string());

        let r = tauri::async_runtime::block_on(fetch_models_raw(
            base.clone(),
            key,
            protocol.clone(),
        ));
        assert!(r.ok, "请求失败：{:?}", r.error);
        let body = r.data.expect("没有返回内容");
        assert!(!body.trim().is_empty(), "返回内容为空");

        // 交给前端解析的那套逻辑必须能从里面取到模型
        let json: serde_json::Value = serde_json::from_str(&body).expect("响应不是 JSON");
        let n = json["data"]
            .as_array()
            .or_else(|| json["models"].as_array())
            .map(|a| a.len())
            .unwrap_or(0);
        assert!(n > 0, "解析出 0 个模型，响应片段：{}", &body.chars().take(200).collect::<String>());
        eprintln!("协议 {protocol}：{base} 返回 {n} 个模型");
    }
}

#[cfg(test)]
mod image_probe_tests {
    use super::*;

    /// 真实生图：验证「填了画图模型到底能不能画出图」。
    ///
    /// 走的是应用里真正会执行的那条路（http_post_json），
    /// 不是另写一套 —— 否则测通了也不代表应用能用。
    ///
    /// 门控：IMG_BASE_URL / IMG_API_KEY / IMG_MODEL
    #[test]
    fn live_image_generation_via_rust() {
        let (base, key, model) = match (
            std::env::var("IMG_BASE_URL"),
            std::env::var("IMG_API_KEY"),
            std::env::var("IMG_MODEL"),
        ) {
            (Ok(b), Ok(k), Ok(m)) if !b.trim().is_empty() => (b, k, m),
            _ => {
                eprintln!("跳过：没有配置 IMG_BASE_URL / IMG_API_KEY / IMG_MODEL");
                return;
            }
        };

        let root = base.trim().trim_end_matches('/');
        let url = if root.ends_with("/v1") {
            format!("{root}/images/generations")
        } else {
            format!("{root}/v1/images/generations")
        };
        eprintln!("端点: {url}   模型: {model}");

        let t0 = std::time::Instant::now();
        let r = tauri::async_runtime::block_on(http_post_json(
            url,
            key,
            "openai".to_string(),
            serde_json::json!({
                "model": model,
                "prompt": "a small red circle on white background",
                "n": 1,
                "size": "1024x1024",
                "response_format": "b64_json",
            }),
            Some(300),
        ));
        let cost = t0.elapsed().as_secs_f32();
        eprintln!("耗时: {cost:.1}s");

        assert!(r.ok, "生图失败：{:?}", r.error);
        let body = r.data.expect("没有返回内容");

        let v: serde_json::Value = serde_json::from_str(&body).expect("响应不是 JSON");
        let b64 = v["data"][0]["b64_json"]
            .as_str()
            .expect("响应里没有 b64_json")
            .to_string();

        assert!(b64.len() > 10_000, "图片数据太小：{} 字符", b64.len());
        eprintln!("成功：base64 {} 字符（约 {:.2} MB）", b64.len(), b64.len() as f32 / 1_048_576.0);
    }
}
/// 前端传来的绝对路径 → PathBuf，顺带统一 Windows 分隔符。
///
/// 为什么必须统一：工作区路径来自 `std::fs::canonicalize`，Windows 下是
/// `\\?\C:\...` 这种 verbatim 形式。verbatim 前缀会让系统**跳过一切路径规范化**，
/// 混进去的 `/` 不再当分隔符，而是当作文件名里的普通字符 —— CreateFile 直接返回
/// os error 123（"文件名、目录名或卷标语法不正确"）。
/// 前端拼 `{工作区}/.toolshell/images/x.png` 时正好踩这个坑：没有前缀的普通路径
/// 碰巧能过，verbatim 路径必炸。
fn abs_path(p: &str) -> PathBuf {
    if cfg!(windows) {
        PathBuf::from(p.replace('/', "\\"))
    } else {
        PathBuf::from(p)
    }
}
