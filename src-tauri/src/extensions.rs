//! Installed tools are immutable snapshots. A run holds its own revision even
//! if another conversation publishes a newer one. No WebView code evaluation.
use crate::mcp::{McpManager, McpServerConfig};
#[cfg(windows)]
use crate::proc::Quiet;
use crate::{err, ok, root_of, ApiResult, AppState};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Mutex, OnceLock,
};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

const CAP: usize = 512 * 1024;
static PUBLISH: Mutex<()> = Mutex::new(());
type Pending = Mutex<HashMap<String, (String, Arc<AtomicBool>)>>;
static JOBS: OnceLock<Pending> = OnceLock::new();
fn jobs() -> &'static Pending {
    JOBS.get_or_init(Default::default)
}
pub(crate) fn has_running() -> bool {
    jobs().lock().map(|m| !m.is_empty()).unwrap_or(true)
}
fn msg(e: impl std::fmt::Display) -> String {
    e.to_string()
}
fn check_id(s: &str) -> Result<(), String> {
    if s.len() > 32
        || !s.starts_with(|c: char| c.is_ascii_lowercase())
        || !s
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_')
    {
        return Err("标识必须以小写字母开头，仅含小写字母、数字和下划线，最长 32 位".into());
    }
    Ok(())
}
fn check_revision(s: &str) -> Result<(), String> {
    if s.is_empty() || s.len() > 32 || !s.bytes().all(|b| b.is_ascii_digit()) {
        return Err("无效的插件版本".into());
    }
    Ok(())
}
fn stage_file(workspace: &Path, id: &str, file: &str) -> Result<Vec<u8>, String> {
    check_id(id)?;
    let ws = workspace.canonicalize().map_err(msg)?;
    let src = ws.join(".toolshell").join("_staging").join(id).join(file);
    let path = src
        .canonicalize()
        .map_err(|e| format!("{}：{e}", src.display()))?;
    if !path.starts_with(&ws) || !path.is_file() {
        return Err("暂存文件必须位于当前工作区".into());
    }
    let mut data = Vec::new();
    fs::File::open(path)
        .map_err(msg)?
        .take((CAP + 1) as u64)
        .read_to_end(&mut data)
        .map_err(msg)?;
    if data.is_empty() || data.len() > CAP || std::str::from_utf8(&data).is_err() {
        return Err(format!("{file} 必须是非空 UTF-8 文件，最大 512 KiB"));
    }
    Ok(data)
}
fn revision_dir(base: &Path) -> Result<(String, PathBuf), String> {
    fs::create_dir_all(base).map_err(msg)?;
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(msg)?
        .as_nanos();
    reserve_revision(base, stamp)
}

// Windows can return the same clock tick to simultaneous installers. Only the
// process that created the directory may populate it or clean it up on failure.
fn reserve_revision(base: &Path, stamp: u128) -> Result<(String, PathBuf), String> {
    for offset in 0..1024 {
        let version = (stamp + offset).to_string();
        let dir = base.join(&version);
        match fs::create_dir(&dir) {
            Ok(()) => return Ok((version, dir)),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(msg(e)),
        }
    }
    Err("无法分配独立的扩展版本目录".into())
}

#[derive(Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Runtime {
    Python,
    Node,
}
impl Runtime {
    fn file(self) -> &'static str {
        match self {
            Self::Python => "main.py",
            Self::Node => "main.cjs",
        }
    }
    fn command(self) -> &'static str {
        match self {
            Self::Python => "python",
            Self::Node => "node",
        }
    }
    fn args(self, entry: &Path) -> Vec<String> {
        let mut args = match self {
            Self::Python => vec!["-I".into(), "-B".into(), "-X".into(), "utf8".into()],
            Self::Node => vec![],
        };
        args.push(entry.to_string_lossy().into_owned());
        args
    }
}

#[derive(Deserialize)]
struct Case {
    args: Value,
    expected: Value,
}
#[derive(Deserialize)]
struct Manifest {
    description: String,
    runtime: Runtime,
    parameters: Value,
    tests: Vec<Case>,
}
#[derive(Serialize, Deserialize)]
pub(crate) struct Installed {
    id: String,
    revision: String,
    description: String,
    runtime: Runtime,
    parameters: Value,
    passed: usize,
    // Switch state belongs to the installation, independent of its revisions.
    #[serde(skip_deserializing)]
    enabled: bool,
}

fn parse_manifest(data: &[u8]) -> Result<Manifest, String> {
    let m: Manifest = serde_json::from_slice(data).map_err(|e| format!("plugin.json：{e}"))?;
    if m.description.trim().is_empty()
        || m.description.len() > 1500
        || m.parameters["type"] != "object"
        || !m.parameters["properties"].is_object()
        || m.parameters.to_string().len() > 16384
        || m.tests.is_empty()
        || m.tests.len() > 10
        || !m.tests.iter().all(|t| t.args.is_object())
    {
        return Err(
            "需要工具说明、带 properties 的 object 参数定义及 1~10 个 {args,expected} 测试".into(),
        );
    }
    Ok(m)
}

fn run_script(
    dir: &Path,
    rt: Runtime,
    workspace: &Path,
    args: &Value,
    cancel: &AtomicBool,
) -> Result<Value, String> {
    let input = serde_json::to_vec(args).map_err(msg)?;
    if !args.is_object() || input.len() > CAP {
        return Err("插件需要 JSON 对象，最大 512 KiB".into());
    }
    if cancel.load(Ordering::Relaxed) {
        return Err("插件已取消".into());
    }
    let mut cmd = Command::new(rt.command());
    #[cfg(windows)]
    cmd.quiet();
    let mut child = cmd
        .args(rt.args(&dir.join(rt.file())))
        .current_dir(workspace)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("启动 {} 失败：{e}", rt.command()))?;
    let mut stdin = child.stdin.take().unwrap();
    let stdout = child.stdout.take().unwrap();
    let stderr = child.stderr.take().unwrap();
    // Drain both pipes while the child is writing. Never wait indefinitely on inherited handles.
    let (tx, rx) = std::sync::mpsc::channel();
    for (key, mut stream) in [
        (0, Box::new(stdout) as Box<dyn Read + Send>),
        (1, Box::new(stderr) as Box<dyn Read + Send>),
    ] {
        let tx = tx.clone();
        std::thread::spawn(move || {
            let mut buf = Vec::new();
            let result = stream
                .by_ref()
                .take((CAP + 1) as u64)
                .read_to_end(&mut buf)
                .map(|_| buf);
            let _ = tx.send((key, result));
        });
    }
    drop(tx);
    std::thread::spawn(move || {
        let _ = stdin.write_all(&input);
    });
    let start = Instant::now();
    let status = loop {
        let interrupted = cancel.load(Ordering::Relaxed);
        if interrupted || start.elapsed() > Duration::from_secs(30) {
            crate::proc::kill_tree(&mut child);
            let _ = child.wait();
            return Err(if interrupted {
                "插件已取消"
            } else {
                "插件运行超时（30 秒）"
            }
            .into());
        }
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) => std::thread::sleep(Duration::from_millis(25)),
            Err(e) => {
                crate::proc::kill_tree(&mut child);
                let _ = child.wait();
                return Err(msg(e));
            }
        }
    };
    let mut output = [Vec::new(), Vec::new()];
    for _ in 0..2 {
        let (key, data) = rx
            .recv_timeout(Duration::from_secs(1))
            .map_err(|_| "插件输出管道未关闭")?;
        output[key] = data.map_err(msg)?;
        if output[key].len() > CAP {
            return Err("插件输出超过 512 KiB".into());
        }
    }
    if !status.success() {
        return Err(format!(
            "插件退出 {status}：{}",
            String::from_utf8_lossy(&output[1])
                .chars()
                .take(800)
                .collect::<String>()
        ));
    }
    serde_json::from_slice(&output[0])
        .map_err(|e| format!("插件 stdout 必须只输出一个 JSON 值：{e}"))
}

// Never allow a link, junction or directory outside the managed root to be
// treated as an installed plugin (especially during removal).
fn managed_child(parent: &Path, name: &str) -> Result<PathBuf, String> {
    let path = parent.join(name);
    match fs::symlink_metadata(&path) {
        Ok(meta) => {
            #[cfg(windows)]
            {
                use std::os::windows::fs::MetadataExt;
                if meta.file_attributes() & 0x400 != 0 {
                    return Err("插件目录不能是重解析点".into());
                }
            }
            if !meta.is_dir()
                || meta.file_type().is_symlink()
                || path.canonicalize().map_err(msg)?.parent()
                    != Some(parent.canonicalize().map_err(msg)?.as_path())
            {
                return Err("插件目录越界".into());
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(msg(e)),
    }
    Ok(path)
}
fn plugin_root(root: &Path) -> Result<PathBuf, String> {
    let dir = managed_child(root, "plugins")?;
    fs::create_dir_all(&dir).map_err(msg)?;
    Ok(dir)
}
fn plugin_dir(root: &Path, id: &str) -> Result<PathBuf, String> {
    check_id(id)?;
    managed_child(&plugin_root(root)?, &format!("plugin_{id}"))
}

// Upgrade earlier CTI layouts one validated installation at a time. Never overwrite
// a newer installation, or move unrelated files from the legacy directory.
pub(crate) fn prepare_plugins(root: &Path) -> Result<(), String> {
    let _lock = PUBLISH.lock().map_err(msg)?;
    let dest = plugin_root(root)?;
    let extensions = managed_child(root, "extensions")?;
    let legacy = managed_child(&extensions, "plugins")?;
    if !legacy.is_dir() {
        return Ok(());
    }
    for entry in fs::read_dir(&legacy).map_err(msg)?.flatten() {
        let name = entry.file_name();
        let Some(name) = name.to_str() else { continue };
        let Some(id) = name.strip_prefix("plugin_") else {
            continue;
        };
        if check_id(id).is_err() || dest.join(name).exists() {
            continue;
        }
        let Ok(src) = managed_child(&legacy, name) else {
            continue;
        };
        let Ok(Some(rev)) = current(&src) else {
            continue;
        };
        if snapshot(&src, id, &rev).is_ok() {
            fs::rename(src, dest.join(name)).map_err(msg)?;
        }
    }
    Ok(())
}
fn enabled(base: &Path) -> Result<bool, String> {
    Ok(!base.join("disabled").try_exists().map_err(msg)?)
}

fn current(base: &Path) -> Result<Option<String>, String> {
    match fs::read_to_string(base.join("current")) {
        Ok(rev) => {
            check_revision(&rev)?;
            Ok(Some(rev))
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(msg(e)),
    }
}
fn snapshot(base: &Path, id: &str, revision: &str) -> Result<Installed, String> {
    check_revision(revision)?;
    let data = fs::read(managed_child(base, revision)?.join("installed.json")).map_err(msg)?;
    let mut item: Installed = serde_json::from_slice(&data).map_err(msg)?;
    item.enabled = enabled(base)?;
    if item.id != id || item.revision != revision {
        return Err("插件版本不匹配".into());
    }
    Ok(item)
}
fn install(
    root: &Path,
    workspace: &Path,
    id: &str,
    previous: Option<String>,
    cancel: &AtomicBool,
) -> Result<Installed, String> {
    let base = plugin_dir(root, id)?;
    if current(&base)? != previous {
        return Err("插件已有新版本，请重新发起安装".into());
    }
    let m = parse_manifest(&stage_file(workspace, id, "plugin.json")?)?;
    let source = stage_file(workspace, id, m.runtime.file())?;
    let (revision, dir) = revision_dir(&base)?;
    let entry = dir.join(m.runtime.file());
    let result = (|| {
        fs::write(&entry, &source).map_err(msg)?;
        for (index, case) in m.tests.iter().enumerate() {
            let got = run_script(&dir, m.runtime, workspace, &case.args, cancel)?;
            if got != case.expected {
                return Err(format!(
                    "第 {} 项测试失败，实际结果：{}",
                    index + 1,
                    got.to_string().chars().take(500).collect::<String>()
                ));
            }
        }
        if fs::read(&entry).map_err(msg)? != source {
            return Err("测试期间脚本已改变，拒绝发布".into());
        }
        let mut item = Installed {
            id: id.into(),
            revision: revision.clone(),
            runtime: m.runtime,
            parameters: m.parameters,
            description: m.description,
            passed: m.tests.len(),
            enabled: true,
        };
        fs::write(
            dir.join("installed.json"),
            serde_json::to_vec(&item).map_err(msg)?,
        )
        .map_err(msg)?;
        let _lock = PUBLISH.lock().map_err(msg)?;
        if cancel.load(Ordering::Relaxed) || current(&base)? != previous {
            return Err("已取消或另一会话已更改插件".into());
        }
        item.enabled = enabled(&base)?;
        let pending = dir.join("publish");
        fs::write(&pending, &revision).map_err(msg)?;
        fs::rename(pending, base.join("current")).map_err(msg)?;
        Ok(item)
    })();
    if result.is_err() {
        for file in [entry, dir.join("installed.json"), dir.join("publish")] {
            let _ = fs::remove_file(file);
        }
        let _ = fs::remove_dir(dir);
    }
    result
}

#[tauri::command]
pub(crate) async fn plugin_list(
    state: tauri::State<'_, AppState>,
) -> Result<ApiResult<Vec<Installed>>, ()> {
    let root = root_of(&state);
    Ok(
        match tauri::async_runtime::spawn_blocking(move || list_plugins(&root)).await {
            Ok(Ok(items)) => ok(items),
            Ok(Err(e)) => err(e),
            Err(e) => err(msg(e)),
        },
    )
}

fn list_plugins(data_root: &Path) -> Result<Vec<Installed>, String> {
    let mut out = Vec::new();
    let root = plugin_root(data_root)?;
    let dirs = fs::read_dir(&root).map_err(msg)?;
    for entry in dirs.flatten() {
        let name = entry.file_name();
        let Some(id) = name.to_str().and_then(|s| s.strip_prefix("plugin_")) else {
            continue;
        };
        if check_id(id).is_err() {
            continue;
        }
        let Ok(base) = managed_child(&root, &format!("plugin_{id}")) else {
            continue;
        };
        if let Ok(Some(rev)) = current(&base) {
            if let Ok(item) = snapshot(&base, id, &rev) {
                out.push(item)
            }
        }
    }
    out.sort_by(|a, b| a.id.cmp(&b.id));
    Ok(out)
}

fn installed_base(root: &Path, id: &str, revision: &str) -> Result<PathBuf, String> {
    // Built-ins use dotted identifiers and never live under this directory.
    let base = plugin_dir(root, id)?;
    if current(&base)?.as_deref() != Some(revision) {
        return Err("插件已改变，请刷新列表".into());
    }
    snapshot(&base, id, revision)?;
    Ok(base)
}
fn set_enabled(root: &Path, id: &str, revision: &str, on: bool) -> Result<(), String> {
    let _lock = PUBLISH.lock().map_err(msg)?;
    let base = installed_base(root, id, revision)?;
    let marker = base.join("disabled");
    if enabled(&base)? != on {
        if on {
            fs::remove_file(marker).map_err(msg)?;
        } else {
            fs::OpenOptions::new()
                .create_new(true)
                .write(true)
                .open(marker)
                .map_err(msg)?;
        }
    }
    Ok(())
}
fn delete_plugin(root: &Path, id: &str, revision: &str) -> Result<(), String> {
    let _lock = PUBLISH.lock().map_err(msg)?;
    let running = jobs().lock().map_err(msg)?;
    if running.values().any(|(owner, _)| owner == id) {
        return Err("该插件仍在运行或自测，请稍后再删除".into());
    }
    let base = installed_base(root, id, revision)?;
    // All revisions are owned by this one validated installation. Keep unrelated
    // directories intact, even if their names also happen to start with plugin_.
    let target = base.canonicalize().map_err(msg)?;
    let parent = plugin_root(root)?.canonicalize().map_err(msg)?;
    if target != parent.join(format!("plugin_{id}")) {
        return Err("无效的插件删除路径".into());
    }
    fs::remove_dir_all(target).map_err(msg)
}

#[tauri::command]
pub(crate) fn plugin_set_enabled(
    state: tauri::State<'_, AppState>,
    id: String,
    revision: String,
    enabled: bool,
) -> ApiResult<bool> {
    match set_enabled(&root_of(&state), &id, &revision, enabled) {
        Ok(()) => ok(true),
        Err(e) => err(e),
    }
}

#[tauri::command]
pub(crate) async fn plugin_delete(
    state: tauri::State<'_, AppState>,
    id: String,
    revision: String,
) -> Result<ApiResult<bool>, ()> {
    let root = root_of(&state);
    Ok(
        match tauri::async_runtime::spawn_blocking(move || delete_plugin(&root, &id, &revision))
            .await
        {
            Ok(Ok(())) => ok(true),
            Ok(Err(e)) => err(e),
            Err(e) => err(msg(e)),
        },
    )
}

#[tauri::command]
pub(crate) fn plugin_folder(state: tauri::State<'_, AppState>) -> ApiResult<String> {
    match plugin_root(&root_of(&state)) {
        Ok(path) => ok(path.to_string_lossy().into_owned()),
        Err(e) => err(e),
    }
}

#[tauri::command]
pub(crate) fn plugin_cancel(job: String) -> ApiResult<bool> {
    if let Some((_, c)) = jobs().lock().unwrap().get(&job) {
        c.store(true, Ordering::Relaxed);
    }
    ok(true)
}

async fn job<T: Serialize + Send + 'static>(
    key: String,
    id: String,
    f: impl FnOnce(&AtomicBool) -> Result<T, String> + Send + 'static,
) -> ApiResult<T> {
    let flag = Arc::new(AtomicBool::new(false));
    {
        let mut map = jobs().lock().unwrap();
        if map.contains_key(&key) {
            return err("插件任务重复".into());
        }
        map.insert(key.clone(), (id, flag.clone()));
    }
    let result = tauri::async_runtime::spawn_blocking(move || f(&flag)).await;
    jobs().lock().unwrap().remove(&key);
    match result {
        Ok(Ok(v)) => ok(v),
        Ok(Err(e)) => err(e),
        Err(e) => err(msg(e)),
    }
}
#[tauri::command]
pub(crate) async fn plugin_test_install(
    state: tauri::State<'_, AppState>,
    workspace: String,
    id: String,
    previous: Option<String>,
    job_id: String,
) -> Result<ApiResult<Installed>, ()> {
    let root = root_of(&state);
    Ok(job(job_id, id.clone(), move |cancel| {
        install(&root, Path::new(&workspace), &id, previous, cancel)
    })
    .await)
}
#[tauri::command]
pub(crate) async fn plugin_run(
    state: tauri::State<'_, AppState>,
    workspace: String,
    id: String,
    revision: String,
    args: Value,
    job_id: String,
) -> Result<ApiResult<Value>, ()> {
    let root = root_of(&state);
    Ok(job(job_id, id.clone(), move |cancel| {
        let base = plugin_dir(&root, &id)?;
        let item = snapshot(&base, &id, &revision)?;
        if !item.enabled || current(&base)?.is_none() {
            return Err("插件已停用".into());
        }
        run_script(
            &base.join(revision),
            item.runtime,
            Path::new(&workspace),
            &args,
            cancel,
        )
        .map(|value| serde_json::json!({"value":value}))
    })
    .await)
}

#[derive(Deserialize)]
pub(crate) struct Probe {
    tool: String,
    args: Value,
    contains: String,
}

// Only rebase our own versioned service directories after a data-root migration.
// Third-party MCP configurations retain their original working directories.
pub(crate) fn resolve_managed_cwd(root: &Path, config: &mut McpServerConfig) {
    let cwd = Path::new(&config.cwd);
    let Some(revision) = cwd.file_name().and_then(|s| s.to_str()) else {
        return;
    };
    if check_revision(revision).is_err() || check_id(&config.id).is_err() {
        return;
    }
    let rel = Path::new("extensions/mcp")
        .join(format!("mcp_{}", config.id))
        .join(revision);
    if cwd.ends_with(&rel) && root.join(&rel).is_dir() {
        config.cwd = root.join(&rel).to_string_lossy().into_owned();
    }
}

// Keep provisional connections out of the shared connection pool until tools/call passes.
fn test_mcp(
    root: &Path,
    workspace: &Path,
    mut config: McpServerConfig,
    local: Option<Runtime>,
    probe: Probe,
) -> Result<McpServerConfig, String> {
    check_id(&config.id)?;
    if probe.tool.trim().is_empty() || !probe.args.is_object() || probe.contains.trim().is_empty() {
        return Err("MCP 自测需提供只读工具名、参数和预期内容".into());
    }
    let mut bundle = None;
    if let Some(rt) = local {
        let source = stage_file(workspace, &config.id, rt.file())?;
        let (_, dir) = revision_dir(
            &root
                .join("extensions/mcp")
                .join(format!("mcp_{}", config.id)),
        )?;
        let file = dir.join(rt.file());
        fs::write(&file, source).map_err(msg)?;
        config.transport = "stdio".into();
        config.command = rt.command().into();
        config.args = rt.args(Path::new(rt.file()));
        config.cwd = dir.to_string_lossy().into_owned();
        bundle = Some((file, dir));
    }
    let result = (|| {
        let pool = McpManager::new();
        let connected = match config.transport.as_str() {
            "stdio" => pool.connect_stdio(&config)?,
            "http" | "sse" => pool.connect_remote(&config)?,
            _ => return Err("不支持的 MCP 传输".into()),
        };
        let tool = connected
            .tools
            .iter()
            .find(|tool| tool.name == probe.tool)
            .ok_or_else(|| format!("握手成功，但服务没有提供测试工具 {}", probe.tool))?;
        if tool.annotations["destructiveHint"] == true || tool.annotations["readOnlyHint"] == false
        {
            return Err("请选择无副作用的 MCP 自测工具".into());
        }
        let text = pool.call_tool(&config.id, &probe.tool, probe.args)?;
        if !text.contains(&probe.contains) {
            return Err("MCP 工具返回结果不符合预期，未安装".into());
        }
        if let Some(effective) = connected.transport {
            config.transport = effective;
        }
        Ok(config)
    })();
    if result.is_err() {
        if let Some((file, dir)) = bundle {
            let _ = fs::remove_file(file);
            let _ = fs::remove_dir(dir);
        }
    }
    result
}
#[tauri::command]
pub(crate) async fn mcp_test_card(
    state: tauri::State<'_, AppState>,
    workspace: String,
    config: McpServerConfig,
    local: Option<Runtime>,
    probe: Probe,
) -> Result<ApiResult<McpServerConfig>, ()> {
    let root = root_of(&state);
    Ok(
        match tauri::async_runtime::spawn_blocking(move || {
            test_mcp(&root, Path::new(&workspace), config, local, probe)
        })
        .await
        {
            Ok(Ok(c)) => ok(c),
            Ok(Err(e)) => err(e),
            Err(e) => err(msg(e)),
        },
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    fn plugin_fixture(base: &Path, id: &str) {
        let rev = base.join("123");
        fs::create_dir_all(&rev).unwrap();
        let data = serde_json::json!({"id":id,"revision":"123","description":"echo","runtime":"node","parameters":{},"passed":2});
        fs::write(
            rev.join("installed.json"),
            serde_json::to_vec(&data).unwrap(),
        )
        .unwrap();
        fs::write(base.join("current"), "123").unwrap();
    }

    #[test]
    fn same_clock_tick_keeps_parallel_installations_separate() {
        let (_, root) = revision_dir(&std::env::temp_dir().join("RemindAI-plugin-tests")).unwrap();
        let (first, dir) = reserve_revision(&root, 1000).unwrap();
        fs::write(dir.join("test"), b"first").unwrap();
        let (next, other) = reserve_revision(&root, 1000).unwrap();
        assert_ne!(first, next);
        assert_ne!(dir, other);
        assert!(check_revision(&next).is_ok());
        assert_eq!(fs::read(dir.join("test")).unwrap(), b"first");
        assert!(!other.join("test").exists());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn switches_persist_and_only_matching_disk_plugins_can_be_deleted() {
        let (_, root) = revision_dir(&std::env::temp_dir().join("RemindAI-plugin-tests")).unwrap();
        let base = plugin_dir(&root, "toggle_test").unwrap();
        plugin_fixture(&base, "toggle_test");
        assert!(snapshot(&base, "toggle_test", "123").unwrap().enabled);
        set_enabled(&root, "toggle_test", "123", false).unwrap();
        assert!(!snapshot(&base, "toggle_test", "123").unwrap().enabled);
        let items = list_plugins(&root).unwrap();
        assert_eq!(items.len(), 1);
        assert!(!items[0].enabled);
        assert_eq!(current(&base).unwrap().as_deref(), Some("123"));
        set_enabled(&root, "toggle_test", "123", true).unwrap();
        assert!(snapshot(&base, "toggle_test", "123").unwrap().enabled);
        assert!(delete_plugin(&root, "builtin.theme.twilight", "123").is_err());
        assert!(delete_plugin(&root, "toggle_test", "999").is_err());
        assert!(delete_plugin(&root, "../other", "123").is_err());
        let key = "plugin-test-running".to_string();
        jobs().lock().unwrap().insert(
            key.clone(),
            ("toggle_test".into(), Arc::new(AtomicBool::new(false))),
        );
        let blocked = delete_plugin(&root, "toggle_test", "123");
        jobs().lock().unwrap().remove(&key);
        assert!(blocked.is_err());
        assert!(base.is_dir());
        delete_plugin(&root, "toggle_test", "123").unwrap();
        assert!(!base.exists());
        assert!(list_plugins(&root).unwrap().is_empty());
        fs::remove_dir(root.join("plugins")).unwrap();
        fs::remove_dir(root).unwrap();
    }

    #[test]
    fn migration_only_moves_managed_snapshots_once() {
        let (_, root) = revision_dir(&std::env::temp_dir().join("RemindAI-plugin-tests")).unwrap();
        let old = root.join("extensions/plugins");
        plugin_fixture(&old.join("plugin_legacy"), "legacy");
        fs::write(old.join("notes.txt"), "keep").unwrap();
        prepare_plugins(&root).unwrap();
        prepare_plugins(&root).unwrap();
        assert!(old.join("notes.txt").is_file());
        assert!(root.join("plugins/plugin_legacy/current").is_file());
        assert!(!old.join("plugin_legacy").exists());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn validation_blocks_path_escape_and_empty_tests() {
        assert!(check_id("my_tool_1").is_ok());
        for id in ["", "../other", "d:/x", "a\\b", "A", "foo.bar"] {
            assert!(check_id(id).is_err());
        }
        assert!(check_revision("../").is_err());
        assert!(parse_manifest(br#"{"description":"test","runtime":"node","parameters":{"type":"object","properties":{}},"tests":[]}"#).is_err());
    }

    #[test]
    fn generated_stdio_service_must_pass_a_real_call() {
        if Command::new("node").arg("--version").output().is_err() {
            return;
        }
        let (_, root) = revision_dir(&std::env::temp_dir().join("RemindAI-cti-tests")).unwrap();
        let dir = root.join(".toolshell/_staging/demo");
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("main.cjs"),br#"
require('readline').createInterface({input:process.stdin}).on('line',line=>{
  const {id,method,params}=JSON.parse(line);
  if(id==null)return;
  const result=method==='initialize'?{serverInfo:{name:'demo'}}:
    method==='tools/list'?{tools:[{name:'echo',inputSchema:{type:'object'},annotations:{readOnlyHint:true}}]}:
    {content:[{type:'text',text:params.arguments.value}]};
  console.log(JSON.stringify({jsonrpc:'2.0',id,result}));
});"#).unwrap();
        let config: McpServerConfig =
            serde_json::from_str(r#"{"id":"demo","name":"Demo","transport":"stdio"}"#).unwrap();
        let probe = |word: &str| Probe {
            tool: "echo".into(),
            args: serde_json::json!({"value":"hello"}),
            contains: word.into(),
        };
        assert!(test_mcp(
            &root,
            &root,
            config.clone(),
            Some(Runtime::Node),
            probe("wrong")
        )
        .is_err());
        let card = test_mcp(&root, &root, config, Some(Runtime::Node), probe("hello")).unwrap();
        assert!(Path::new(&card.cwd).join("main.cjs").is_file());
        assert!(card.enabled);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn failed_upgrade_leaves_old_plugin_active() {
        if Command::new("node").arg("--version").output().is_err() {
            return;
        }
        let (_, root) = revision_dir(&std::env::temp_dir().join("RemindAI-cti-tests")).unwrap();
        let dir = root.join(".toolshell/_staging/echo");
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("plugin.json"),br#"{"description":"echo","runtime":"node","parameters":{"type":"object","properties":{}},"tests":[{"args":{},"expected":42}]}"#).unwrap();
        fs::write(dir.join("main.cjs"), "console.log(42)").unwrap();
        let cancel = AtomicBool::new(false);
        let old = install(&root, &root, "echo", None, &cancel).unwrap();
        fs::write(dir.join("main.cjs"), "console.log(24)").unwrap();
        assert!(install(&root, &root, "echo", Some(old.revision.clone()), &cancel).is_err());
        let base = plugin_dir(&root, "echo").unwrap();
        assert_eq!(current(&base).unwrap(), Some(old.revision.clone()));
        assert!(install(&root, &root, "echo", None, &cancel).is_err());
        assert_eq!(
            run_script(
                &base.join(old.revision),
                Runtime::Node,
                &root,
                &serde_json::json!({}),
                &cancel
            )
            .unwrap(),
            42
        );
        fs::remove_dir_all(root).unwrap();
    }
}
