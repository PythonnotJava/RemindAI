//! Portable Windows executable handoff. No network downloads and no model-callable
//! updater. The supervisor is a copy of this installed binary, never the candidate.
use crate::{err, ok, ApiResult, AppState};
use std::{
    env, fs, io,
    path::{Path, PathBuf},
    process::{self, Command},
    sync::Mutex,
    thread,
    time::{Duration, Instant},
};
use tauri::Manager;

const WORKER: &str = "--remindai-swap-worker-v1";
const PROBE: &str = "--remindai-ready-probe-v1";
const WORKER_EXE: &str = "supervisor.exe";
const PREVIOUS: &str = "previous.exe";
const NEXT: &str = "next.exe";
const TIMEOUT: Duration = Duration::from_secs(180);
const GRACE: Duration = Duration::from_secs(15);
struct Prepared {
    token: String,
    bytes: Vec<u8>,
}
static PREPARED: Mutex<Option<Prepared>> = Mutex::new(None);
static SWITCH: Mutex<()> = Mutex::new(());

fn msg(e: impl std::fmt::Display) -> String {
    e.to_string()
}
fn versions(target: &Path) -> Result<PathBuf, String> {
    let parent = target.parent().ok_or("缺少应用目录")?;
    let file = target.file_name().ok_or("缺少应用名称")?;
    Ok(parent.join(".remindai-versions").join(file))
}

fn validate(bytes: &[u8]) -> Result<(), String> {
    if bytes.len() < 256 || &bytes[..2] != b"MZ" {
        return Err("请选择 RemindAI 的 Windows 可执行文件".into());
    }
    let pe = u32::from_le_bytes(bytes[60..64].try_into().unwrap()) as usize;
    if bytes.get(pe..pe.saturating_add(4)) != Some(&b"PE\0\0"[..])
        || !bytes.windows(PROBE.len()).any(|s| s == PROBE.as_bytes())
    {
        return Err("此程序不支持 RemindAI 启动确认协议，无法自动回滚".into());
    }
    Ok(())
}

// Snapshot the actual bytes before the user confirms. A rebuild at the same path
// cannot change the approved candidate.
#[tauri::command]
pub(crate) async fn version_prepare(path: Option<String>) -> ApiResult<serde_json::Value> {
    let result = tauri::async_runtime::spawn_blocking(move || -> Result<_, String> {
        if !cfg!(windows) {
            return Err("当前仅支持 Windows 便携版".into());
        }
        let target = env::current_exe().map_err(msg)?;
        let dir = versions(&target)?;
        let source = match path {
            Some(p) => PathBuf::from(p),
            None => dir.join(PREVIOUS),
        };
        if !source.is_file() {
            return Err(format!("找不到可切换版本 {}", source.display()));
        }
        let source = source.canonicalize().map_err(msg)?;
        if source == target.canonicalize().map_err(msg)? {
            return Err("请选择另一个版本".into());
        }
        if source.metadata().map_err(msg)?.len() > 256 * 1024 * 1024 {
            return Err("候选程序超过 256 MiB".into());
        }
        let bytes = fs::read(&source).map_err(msg)?;
        validate(&bytes)?;
        if fs::read(&target).map_err(msg)? == bytes {
            return Err("所选程序与当前版本完全相同".into());
        }
        let token = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_err(msg)?
            .as_nanos()
            .to_string();
        let view =
            serde_json::json!({"token":token,"path":source,"target":target,"size":bytes.len()});
        *PREPARED.lock().map_err(msg)? = Some(Prepared { token, bytes });
        Ok(view)
    })
    .await;
    match result {
        Ok(Ok(v)) => ok(v),
        Ok(Err(e)) => err(e),
        Err(e) => err(msg(e)),
    }
}

fn idle(app: &tauri::AppHandle) -> Result<(), String> {
    let state = app.state::<AppState>();
    if state.jobs.has_running()
        || crate::llm_stream::has_running()
        || crate::extensions::has_running()
    {
        return Err("仍有后台任务或模型请求，请等待完成再切换版本".into());
    }
    if state.api.lock().map_err(msg)?.status().running
        || app
            .state::<crate::commands_online::OnlineState>()
            .0
            .lock()
            .map_err(msg)?
            .status()
            .running
    {
        return Err("为避免中断访客，请先停止对外 API 和在线服务".into());
    }
    Ok(())
}

fn atomic_write(path: &Path, bytes: &[u8]) -> io::Result<()> {
    use std::io::Write;
    let tmp = path.with_extension(format!("tmp-{}", process::id()));
    let mut f = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&tmp)?;
    let result = (|| {
        f.write_all(bytes)?;
        f.sync_all()?;
        drop(f);
        fs::rename(&tmp, path)
    })();
    if result.is_err() {
        let _ = fs::remove_file(tmp);
    }
    result
}
fn stage_and_start(app: &tauri::AppHandle, bytes: Vec<u8>) -> Result<(), String> {
    let _guard = SWITCH.try_lock().map_err(|_| "正在切换版本")?;
    idle(app)?;
    let exe = env::current_exe().map_err(msg)?;
    let dir = versions(&exe)?;
    fs::create_dir_all(&dir).map_err(msg)?;
    if dir
        .canonicalize()
        .map_err(msg)?
        .parent()
        .and_then(Path::parent)
        != Some(exe.canonicalize().map_err(msg)?.parent().unwrap())
    {
        return Err("版本目录超出程序所在目录".into());
    }
    let worker = dir.join(WORKER_EXE);
    // Windows refuses to replace a running supervisor, including during probation.
    atomic_write(&worker, &fs::read(&exe).map_err(msg)?)
        .map_err(|e| format!("无法准备切换程序，可能仍在验证上一版本：{e}"))?;
    atomic_write(&dir.join(NEXT), &bytes).map_err(msg)?;
    let pid = process::id();
    let waiting = dir.join(format!("waiting-{pid}"));
    let _ = fs::remove_file(&waiting);
    idle(app)?;
    let mut child = Command::new(worker)
        .arg(WORKER)
        .arg(pid.to_string())
        .current_dir(&dir)
        .spawn()
        .map_err(msg)?;
    let start = Instant::now();
    loop {
        if child.try_wait().map_err(msg)?.is_some() {
            return Err("独立更新进程未就绪，已保留当前程序".into());
        }
        if waiting.is_file() {
            break;
        }
        if start.elapsed() > Duration::from_secs(12) {
            let _ = child.kill();
            let _ = child.wait();
            return Err("更新进程启动超时，已保留当前程序".into());
        }
        thread::sleep(Duration::from_millis(80));
    }
    if let Err(e) = idle(app) {
        let _ = child.kill();
        let _ = child.wait();
        return Err(e);
    }
    crate::shutdown_resources(app);
    app.exit(0);
    Ok(())
}

#[tauri::command]
pub(crate) async fn version_apply(
    app: tauri::AppHandle,
    token: String,
    confirmed: bool,
) -> ApiResult<bool> {
    let snapshot = {
        let mut slot = PREPARED.lock().unwrap();
        if slot.as_ref().map(|p| p.token.as_str()) != Some(token.as_str()) {
            return err("候选版本已改变，请重新选择".into());
        }
        slot.take().unwrap()
    };
    if !confirmed {
        return ok(false);
    }
    match tauri::async_runtime::spawn_blocking(move || stage_and_start(&app, snapshot.bytes)).await
    {
        Ok(Ok(())) => ok(true),
        Ok(Err(e)) => err(e),
        Err(e) => err(msg(e)),
    }
}

// Wait on the exact parent process handle. Never kill the user's running application.
#[cfg(windows)]
fn wait_for_parent(dir: &Path, pid: u32) -> Result<(), String> {
    use std::ffi::c_void;
    #[link(name = "kernel32")]
    extern "system" {
        fn OpenProcess(access: u32, inherit: i32, pid: u32) -> *mut c_void;
        fn WaitForSingleObject(handle: *mut c_void, millis: u32) -> u32;
        fn CloseHandle(handle: *mut c_void) -> i32;
    }
    let handle = unsafe { OpenProcess(0x0010_0000, 0, pid) };
    if handle.is_null() {
        return Err(msg(io::Error::last_os_error()));
    }
    let waiting = dir.join(format!("waiting-{pid}"));
    let result = fs::write(&waiting, b"waiting").map_err(msg).and_then(|_| {
        if unsafe { WaitForSingleObject(handle, 90_000) } == 0 {
            Ok(())
        } else {
            Err("主程序退出超时，未替换".into())
        }
    });
    unsafe {
        CloseHandle(handle);
    }
    let _ = fs::remove_file(waiting);
    result
}
#[cfg(not(windows))]
fn wait_for_parent(_: &Path, _: u32) -> Result<(), String> {
    Err("仅支持 Windows".into())
}

fn swap_with_retry(from: &Path, to: &Path) -> Result<(), String> {
    let start = Instant::now();
    loop {
        match fs::rename(from, to) {
            Ok(()) => return Ok(()),
            Err(e) if start.elapsed() > Duration::from_secs(12) => return Err(msg(e)),
            Err(_) => thread::sleep(Duration::from_millis(150)),
        }
    }
}
fn notice(dir: &Path, text: &str) {
    let _ = fs::write(dir.join("result.txt"), text);
}
fn run_target(target: &Path, probe: Option<&str>) -> io::Result<process::Child> {
    let mut cmd = Command::new(target);
    if let Some(token) = probe {
        cmd.arg(PROBE).arg(token);
    }
    cmd.current_dir(target.parent().unwrap()).spawn()
}
fn verify_start(target: &Path, dir: &Path) -> Result<(), String> {
    let token = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_err(msg)?
        .as_nanos()
        .to_string();
    let mut child = run_target(target, Some(&token)).map_err(msg)?;
    let marker = dir.join(format!("ready-{token}"));
    let start = Instant::now();
    let mut since = None;
    let result = loop {
        match child.try_wait() {
            Ok(Some(status)) if status.success() && marker.is_file() => break Ok(()),
            Ok(Some(status)) => break Err(format!("新版本在启动验证期间退出 {status}")),
            Err(e) => break Err(msg(e)),
            Ok(None) => {}
        }
        if marker.is_file() {
            let first = since.get_or_insert_with(Instant::now);
            if first.elapsed() >= GRACE && fs::read(&marker).ok().as_deref() == Some(&b"stable"[..])
            {
                break Ok(());
            }
            if first.elapsed() > Duration::from_secs(60) {
                break Err("新版本界面未能再次确认就绪".into());
            }
        } else if start.elapsed() > TIMEOUT {
            break Err("新版本未在 180 秒内完成界面初始化".into());
        }
        thread::sleep(Duration::from_millis(200));
    };
    let _ = fs::remove_file(marker);
    if result.is_err() && !matches!(child.try_wait(), Ok(Some(_))) {
        // Only this supervisor's newly launched, unresponsive candidate.
        child.kill().map_err(msg)?;
        let _ = child.wait();
    }
    result
}

fn supervise(dir: &Path, target: &Path, pid: u32) -> Result<(), String> {
    let next = dir.join(NEXT);
    let before = fs::read(target).map_err(msg)?;
    if before != fs::read(env::current_exe().map_err(msg)?).map_err(msg)? {
        return Err("更新进程与原程序不匹配".into());
    }
    let proposed = fs::read(&next).map_err(msg)?;
    validate(&proposed)?;
    wait_for_parent(dir, pid)?;
    if let Err(e) = try_version(dir, target, &before, &proposed, || {
        verify_start(target, dir)
    }) {
        // Don't launch anything that changed behind our back.
        if fs::read(target).map_err(msg)? == before {
            notice(dir, &format!("已保留或自动恢复原程序。{e}"));
            run_target(target, None).map_err(msg)?;
        } else {
            return Err(e);
        }
    }
    Ok(())
}

// Commit a new rollback point only after the trial succeeds. A failed candidate
// must not destroy a previous working rollback point, even during manual rollback.
fn try_version(
    dir: &Path,
    target: &Path,
    before: &[u8],
    proposed: &[u8],
    verify: impl FnOnce() -> Result<(), String>,
) -> Result<(), String> {
    let next = dir.join(NEXT);
    let recovery = dir.join("recovery.exe");
    if fs::read(target).map_err(msg)? != before || fs::read(&next).map_err(msg)? != proposed {
        return Err("文件在切换期间发生变化".into());
    }
    atomic_write(&recovery, before).map_err(msg)?;
    swap_with_retry(&next, target)?;
    if let Err(e) = verify() {
        if fs::read(&recovery).map_err(msg)? != before {
            return Err("恢复文件校验失败".into());
        }
        swap_with_retry(&recovery, target)?;
        return Err(e);
    }
    swap_with_retry(&recovery, &dir.join(PREVIOUS))
}

// Called before Tauri's single-instance plugin. Worker mode never opens a WebView.
pub(crate) fn worker_mode() -> bool {
    let mut argv = env::args_os().skip(1);
    if argv.next().as_deref() != Some(std::ffi::OsStr::new(WORKER)) {
        return false;
    }
    let Ok(exe) = env::current_exe() else {
        return true;
    };
    let Some(dir) = exe.parent() else { return true };
    let Some(parent) = dir.parent() else {
        return true;
    };
    if exe.file_name() != Some(WORKER_EXE.as_ref())
        || parent.file_name() != Some(".remindai-versions".as_ref())
    {
        return true;
    }
    let Some(pid) = argv
        .next()
        .and_then(|arg| arg.to_str()?.parse::<u32>().ok())
    else {
        return true;
    };
    if let (Some(base), Some(name)) = (parent.parent(), dir.file_name()) {
        if let Err(e) = supervise(dir, &base.join(name), pid) {
            notice(
                dir,
                &format!("切换异常，请检查版本目录中的 recovery.exe 和 previous.exe。{e}"),
            )
        }
    }
    true
}

#[tauri::command]
pub(crate) fn version_ready(stable: bool) -> ApiResult<String> {
    let Ok(target) = env::current_exe() else {
        return ok(String::new());
    };
    let Ok(dir) = versions(&target) else {
        return ok(String::new());
    };
    if env::args_os().nth(1).as_deref() == Some(std::ffi::OsStr::new(PROBE)) {
        let token = env::args_os().nth(2).unwrap_or_default();
        let Some(id) = token
            .to_str()
            .filter(|s| !s.is_empty() && s.len() <= 32 && s.bytes().all(|b| b.is_ascii_digit()))
        else {
            return err("无效的启动确认编号".into());
        };
        if let Err(e) = fs::write(
            dir.join(format!("ready-{id}")),
            if stable { "stable" } else { "ready" },
        ) {
            return err(msg(e));
        }
    }
    let file = dir.join("result.txt");
    let note = fs::read_to_string(&file).unwrap_or_default();
    if !note.is_empty() {
        let _ = fs::remove_file(file);
    }
    ok(note)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn failed_trial_preserves_both_the_running_version_and_prior_checkpoint() {
        let dir = env::temp_dir().join(format!(
            "remindai-trial-{}-{}",
            process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir(&dir).unwrap();
        let target = dir.join("application.bin");
        let previous = dir.join(PREVIOUS);
        let next = dir.join(NEXT);
        fs::write(&previous, b"first").unwrap();
        fs::write(&target, b"stable").unwrap();
        fs::write(&next, b"bad").unwrap();
        assert!(try_version(&dir, &target, b"stable", b"bad", || {
            assert_eq!(fs::read(&target).unwrap(), b"bad");
            Err("no UI".into())
        })
        .is_err());
        assert_eq!(fs::read(&target).unwrap(), b"stable");
        assert_eq!(fs::read(&previous).unwrap(), b"first");
        fs::write(&next, b"new").unwrap();
        try_version(&dir, &target, b"stable", b"new", || Ok(())).unwrap();
        assert_eq!(fs::read(&target).unwrap(), b"new");
        assert_eq!(fs::read(&previous).unwrap(), b"stable");
        fs::remove_file(previous).unwrap();
        fs::remove_file(target).unwrap();
        fs::remove_dir(dir).unwrap();
    }
    #[test]
    fn reject_other_programs() {
        assert!(validate(b"").is_err());
        let mut bytes = vec![0; 512];
        bytes[..2].copy_from_slice(b"MZ");
        bytes[60] = 128;
        bytes[128..132].copy_from_slice(b"PE\0\0");
        assert!(validate(&bytes).is_err());
        bytes[200..200 + PROBE.len()].copy_from_slice(PROBE.as_bytes());
        validate(&bytes).unwrap();
    }
    #[test]
    fn snapshots_are_per_executable() {
        assert_eq!(
            versions(Path::new("release/RemindAI.exe")).unwrap(),
            Path::new("release/.remindai-versions/RemindAI.exe")
        );
    }
}
