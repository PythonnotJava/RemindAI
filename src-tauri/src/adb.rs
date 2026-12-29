//! ADB（Android 调试桥）封装 —— 给 Agent 的「手机自测」工具用。
//!
//! 为什么要单独一层，而不是让模型 `shell_exec "adb …"`：
//!   1. 路径：这台机器上 adb 可能在 PATH，也可能只在 `ANDROID_HOME\platform-tools`
//!      （实测：模型为找 adb 花了 4 轮 shell 瞎摸）
//!   2. 引号：adb shell 后面常带引号/空格/坐标，塞进 PowerShell 字符串要被剥两层
//!      （所以这里全程 argv，不过 shell）
//!   3. 二进制：`exec-out screencap -p` 出来的是 PNG 原始字节，不能走 UTF-8 文本管道
//!
//! 这里只做「跑起来、拿到结果」；审批/冲突/图片进上下文在 TS 侧的 adb_tools.ts。

use serde::Serialize;
use std::io::{BufReader, Read};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};

use crate::proc::ExecOut;

#[cfg(windows)]
const ADB_NAME: &str = "adb.exe";
#[cfg(not(windows))]
const ADB_NAME: &str = "adb";

/** 一台设备（`adb devices -l` 的一行） */
#[derive(Serialize, Debug, Clone, PartialEq)]
pub struct AdbDevice {
    pub serial: String,
    /// device / offline / unauthorized / recovery ...
    pub state: String,
    pub model: Option<String>,
    pub product: Option<String>,
    pub device: Option<String>,
}

#[derive(Serialize, Debug)]
pub struct AdbShot {
    pub path: String,
    pub width: u32,
    pub height: u32,
    pub bytes: u64,
}

#[derive(Serialize, Debug, Default)]
pub struct AndroidEnv {
    pub android_home: String,
    pub java_home: String,
    pub adb: String,
    pub platforms: Vec<String>,
    pub build_tools: Vec<String>,
}

/// 候选 adb 路径（ANDROID_HOME / ANDROID_SDK_ROOT / 默认 SDK 位置）
fn candidates() -> Vec<PathBuf> {
    let mut v = Vec::new();
    for var in ["ANDROID_HOME", "ANDROID_SDK_ROOT"] {
        if let Ok(root) = std::env::var(var) {
            let root = root.trim();
            if !root.is_empty() {
                v.push(PathBuf::from(root).join("platform-tools").join(ADB_NAME));
            }
        }
    }
    if let Ok(local) = std::env::var("LOCALAPPDATA") {
        v.push(
            PathBuf::from(local)
                .join("Android")
                .join("Sdk")
                .join("platform-tools")
                .join(ADB_NAME),
        );
    }
    v
}

/// 解析出 adb 程序名/路径：先看 PATH（`adb` 直接能跑），再挨个候选路径找。
pub fn adb_program() -> Option<String> {
    if Command::new("adb")
        .arg("version")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map(|s| s.success())
        .unwrap_or(false)
    {
        return Some("adb".to_string());
    }
    candidates()
        .into_iter()
        .find(|p| p.exists())
        .map(|p| p.to_string_lossy().into_owned())
}

fn require_adb() -> Result<String, String> {
    adb_program().ok_or_else(|| {
        "找不到 adb：PATH 里没有，ANDROID_HOME / ANDROID_SDK_ROOT 的 platform-tools 下也没有。\
         装了 Android SDK 的话把 ANDROID_HOME 指到 SDK 根目录再试。"
            .to_string()
    })
}

/// 解析 `adb devices -l` 的输出。
pub fn parse_devices(text: &str) -> Vec<AdbDevice> {
    let mut out = Vec::new();
    for line in text.lines() {
        let line = line.trim();
        if line.is_empty() || line.starts_with("List of devices") || line.starts_with('*') {
            continue;
        }
        let mut parts = line.split_whitespace();
        let Some(serial) = parts.next() else { continue };
        let Some(state) = parts.next() else { continue };
        let mut dev = AdbDevice {
            serial: serial.to_string(),
            state: state.to_string(),
            model: None,
            product: None,
            device: None,
        };
        for kv in parts {
            match kv.split_once(':') {
                Some(("model", v)) => dev.model = Some(v.to_string()),
                Some(("product", v)) => dev.product = Some(v.to_string()),
                Some(("device", v)) => dev.device = Some(v.to_string()),
                _ => {}
            }
        }
        out.push(dev);
    }
    out
}

/** `adb devices -l` */
pub fn devices() -> Result<Vec<AdbDevice>, String> {
    let exe = require_adb()?;
    let out = crate::proc::exec_program(
        &exe,
        &["devices".to_string(), "-l".to_string()],
        20_000,
    )?;
    Ok(parse_devices(&out.stdout))
}

/// 跑一条 adb 命令：`adb [-s serial] <argv…>`，返回文本结果（头尾保留）。
pub fn run(serial: Option<&str>, argv: &[String], timeout_ms: u64) -> Result<ExecOut, String> {
    run_for(&crate::foreground::Job::default(), serial, argv, timeout_ms)
}

pub fn run_for(job: &crate::foreground::Job, serial: Option<&str>, argv: &[String], timeout_ms: u64) -> Result<ExecOut, String> {
    let exe = require_adb()?;
    let mut args: Vec<String> = Vec::new();
    if let Some(s) = serial.map(str::trim).filter(|s| !s.is_empty()) {
        args.push("-s".to_string());
        args.push(s.to_string());
    }
    args.extend(argv.iter().cloned());
    crate::proc::exec_program_for(job, &exe, &args, timeout_ms)
}

/// 抓手机屏幕：`adb exec-out screencap -p` → PNG 字节 → 落盘。
pub fn screenshot(serial: Option<&str>, out_path: &Path) -> Result<AdbShot, String> {
    let exe = require_adb()?;
    let mut args: Vec<String> = Vec::new();
    if let Some(s) = serial.map(str::trim).filter(|s| !s.is_empty()) {
        args.push("-s".to_string());
        args.push(s.to_string());
    }
    args.push("exec-out".to_string());
    args.push("screencap".to_string());
    args.push("-p".to_string());

    let (data, code, _timed_out, err_text) = run_bytes(&exe, &args, 30_000)?;
    if data.is_empty() {
        let msg = if err_text.trim().is_empty() {
            format!("screencap 没有拿到任何数据（exit={code}）")
        } else {
            err_text.trim().to_string()
        };
        return Err(format!(
            "截图失败：{msg}（设备离线/未授权，或多设备时要用 serial）"
        ));
    }
    if !is_png(&data) {
        // adb 的报错有时走 stdout（"error: no devices/emulators found"）
        let head = String::from_utf8_lossy(&data[..data.len().min(300)]).to_string();
        return Err(format!("截图失败：返回的不是 PNG —— {head}"));
    }
    if let Some(parent) = out_path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("建目录失败：{e}"))?;
    }
    std::fs::write(out_path, &data).map_err(|e| format!("写文件失败：{e}"))?;
    let (width, height) = png_size(&data).unwrap_or((0, 0));
    Ok(AdbShot {
        path: out_path.to_string_lossy().into_owned(),
        width,
        height,
        bytes: data.len() as u64,
    })
}

fn is_png(b: &[u8]) -> bool {
    b.len() >= 24 && b[..8] == [0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a]
}

/// PNG 的 IHDR：宽高在 16..24（大端 u32）
fn png_size(b: &[u8]) -> Option<(u32, u32)> {
    if !is_png(b) {
        return None;
    }
    let w = u32::from_be_bytes([b[16], b[17], b[18], b[19]]);
    let h = u32::from_be_bytes([b[20], b[21], b[22], b[23]]);
    Some((w, h))
}

/// 环境信息（给 system_env 用）：SDK 路径、平台列表、adb 位置。
pub fn env_info() -> AndroidEnv {
    let android_home = std::env::var("ANDROID_HOME")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .or_else(|| std::env::var("ANDROID_SDK_ROOT").ok())
        .unwrap_or_default();
    let java_home = std::env::var("JAVA_HOME").unwrap_or_default();
    let mut platforms = Vec::new();
    let mut build_tools = Vec::new();
    if !android_home.is_empty() {
        let dir = PathBuf::from(&android_home);
        for (sub, out) in [("platforms", &mut platforms), ("build-tools", &mut build_tools)] {
            if let Ok(rd) = std::fs::read_dir(dir.join(sub)) {
                let mut names: Vec<String> = rd
                    .filter_map(|e| e.ok())
                    .map(|e| e.file_name().to_string_lossy().into_owned())
                    .collect();
                names.sort();
                *out = names;
            }
        }
    }
    AndroidEnv {
        android_home,
        java_home,
        adb: adb_program().unwrap_or_default(),
        platforms,
        build_tools,
    }
}

/// 二进制输出的命令：把 stdout 原样读进内存（不走 UTF-8 文本管道）。
///
/// 和 proc::run_cmd 一样，**读完不能 join 等死**：adb 第一次跑会拉起 adb server，
/// 它继承我们的 stdout 管道 → 主进程退了 EOF 也不来。给 1 秒宽限，拿已读到的部分。
fn run_bytes(
    exe: &str,
    args: &[String],
    timeout_ms: u64,
) -> Result<(Vec<u8>, i32, bool, String), String> {
    let mut c = Command::new(exe);
    c.args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        c.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    let mut child = c.spawn().map_err(|e| format!("启动失败：{e}"))?;
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();

    let out = Arc::new(Mutex::new(Vec::<u8>::new()));
    let err = Arc::new(Mutex::new(Vec::<u8>::new()));
    let out_r = out.clone();
    let err_r = err.clone();
    let ho = std::thread::spawn(move || {
        if let Some(s) = stdout {
            let mut r = BufReader::new(s);
            let mut buf = [0u8; 16384];
            while let Ok(n) = r.read(&mut buf) {
                if n == 0 {
                    break;
                }
                if let Ok(mut v) = out_r.lock() {
                    v.extend_from_slice(&buf[..n]);
                }
            }
        }
    });
    let he = std::thread::spawn(move || {
        if let Some(s) = stderr {
            let mut r = BufReader::new(s);
            let mut buf = [0u8; 4096];
            while let Ok(n) = r.read(&mut buf) {
                if n == 0 {
                    break;
                }
                if let Ok(mut v) = err_r.lock() {
                    v.extend_from_slice(&buf[..n]);
                }
            }
        }
    });

    let deadline = std::time::Instant::now() + std::time::Duration::from_millis(timeout_ms);
    let mut timed_out = false;
    let code = loop {
        match child.try_wait() {
            Ok(Some(st)) => break st.code().unwrap_or(-1),
            Ok(None) => {
                if std::time::Instant::now() >= deadline {
                    timed_out = true;
                    crate::proc::kill_tree(&mut child);
                    break -1;
                }
                std::thread::sleep(std::time::Duration::from_millis(50));
            }
            Err(e) => return Err(format!("等待进程失败：{e}")),
        }
    };

    let grace = std::time::Instant::now() + std::time::Duration::from_millis(1000);
    while !(ho.is_finished() && he.is_finished()) && std::time::Instant::now() < grace {
        std::thread::sleep(std::time::Duration::from_millis(20));
    }
    let data = out.lock().map(|v| v.clone()).unwrap_or_default();
    let err_text = err
        .lock()
        .map(|v| String::from_utf8_lossy(&v).into_owned())
        .unwrap_or_default();
    Ok((data, code, timed_out, err_text))
}

// ───────────────────────────── 找 APK / 读 APK 清单 ─────────────────────────────

/// 工作区里找到的一个 APK
#[derive(Serialize, Debug, Clone, PartialEq)]
pub struct ApkInfo {
    pub path: String,
    pub size: u64,
    /// 修改时间（Unix 秒）：「最新的那个就是要装的」按它排序
    pub modified: u64,
}

/// 一个 APK 的清单要点（读自 aapt dump badging）
#[derive(Serialize, Debug, Clone, PartialEq)]
pub struct ApkBadging {
    pub package: String,
    pub version_name: Option<String>,
    /// 启动 Activity（launchable-activity）—— `am start -n 包名/Activity` 用它
    pub launchable: Option<String>,
}

/// 在 root 下找 `*.apk`，按修改时间从新到旧（最多 50 条）。
///
/// 为什么要在 Rust 里找：gradle 的输出路径长得离谱
/// （`app/build/outputs/apk/debug/app-debug.apk`），模型经常记不住自己把项目建在哪一层 ——
/// 让它一个 path 一个 path 试太浪费轮次。
pub fn find_apks(root: &Path, max_depth: usize) -> Vec<ApkInfo> {
    let mut out: Vec<ApkInfo> = Vec::new();
    let mut stack: Vec<(PathBuf, usize)> = vec![(root.to_path_buf(), 0)];
    while let Some((dir, depth)) = stack.pop() {
        if depth > max_depth {
            continue;
        }
        let Ok(rd) = std::fs::read_dir(&dir) else { continue };
        for e in rd.flatten() {
            let p = e.path();
            let name = e.file_name().to_string_lossy().to_lowercase();
            if p.is_dir() {
                // 这些目录里不会有「刚构建出来的」apk，别白翻
                if matches!(
                    name.as_str(),
                    ".git" | "node_modules" | ".gradle" | ".idea" | ".toolshell" | ".kotlin"
                ) {
                    continue;
                }
                if depth < max_depth {
                    stack.push((p, depth + 1));
                }
                continue;
            }
            if !name.ends_with(".apk") {
                continue;
            }
            let meta = e.metadata().ok();
            let size = meta.as_ref().map(|m| m.len()).unwrap_or(0);
            let modified = meta
                .as_ref()
                .and_then(|m| m.modified().ok())
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| d.as_secs())
                .unwrap_or(0);
            out.push(ApkInfo {
                path: p.to_string_lossy().into_owned(),
                size,
                modified,
            });
        }
    }
    out.sort_by(|a, b| b.modified.cmp(&a.modified).then(a.path.cmp(&b.path)));
    out.truncate(50);
    out
}

/// 找 aapt：ANDROID_HOME/build-tools/<ver>/aapt(.exe)，版本高的优先；再退 PATH。
fn aapt_program() -> Option<String> {
    let mut roots: Vec<PathBuf> = Vec::new();
    for var in ["ANDROID_HOME", "ANDROID_SDK_ROOT"] {
        if let Ok(home) = std::env::var(var) {
            let home = home.trim();
            if !home.is_empty() {
                roots.push(PathBuf::from(home).join("build-tools"));
            }
        }
    }
    let name = if cfg!(windows) { "aapt.exe" } else { "aapt" };
    for root in roots {
        if let Ok(rd) = std::fs::read_dir(&root) {
            let mut vers: Vec<PathBuf> = rd.flatten().map(|e| e.path()).collect();
            vers.sort();
            for v in vers.iter().rev() {
                let p = v.join(name);
                if p.exists() {
                    return Some(p.to_string_lossy().into_owned());
                }
            }
        }
    }
    // 少数机器把 aapt 放进了 PATH
    if Command::new("aapt")
        .arg("version")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map(|s| s.success())
        .unwrap_or(false)
    {
        return Some("aapt".to_string());
    }
    None
}

fn field(line: &str, key: &str) -> Option<String> {
    let needle = format!("{key}='");
    let i = line.find(&needle)? + needle.len();
    let rest = &line[i..];
    let j = rest.find('\'')?;
    let v = rest[..j].trim().to_string();
    if v.is_empty() {
        None
    } else {
        Some(v)
    }
}

/// 解析 `aapt dump badging` 的输出（纯函数，方便单测）。
///
/// 长相：
/// ```text
/// package: name='com.example.app' versionCode='1' versionName='1.0'
/// launchable-activity: name='com.example.app.MainActivity'  label='' icon=''
/// ```
pub fn parse_badging(text: &str) -> Option<ApkBadging> {
    let mut package: Option<String> = None;
    let mut version_name: Option<String> = None;
    let mut launchable: Option<String> = None;
    for line in text.lines() {
        if line.starts_with("package:") {
            package = field(line, "name");
            version_name = field(line, "versionName");
        } else if line.starts_with("launchable-activity:") && launchable.is_none() {
            launchable = field(line, "name");
        }
    }
    package.map(|package| ApkBadging {
        package,
        version_name,
        launchable,
    })
}

/// 读一个 APK 的包名 / 版本 / 启动 Activity。没有 aapt 就 Ok(None)（调用方自己兜底）。
pub fn apk_badging(apk: &Path) -> Result<Option<ApkBadging>, String> {
    let Some(aapt) = aapt_program() else {
        return Ok(None);
    };
    let out = crate::proc::exec_program(
        &aapt,
        &[
            "dump".to_string(),
            "badging".to_string(),
            apk.to_string_lossy().into_owned(),
        ],
        30_000,
    )?;
    if out.exit_code != 0 {
        return Err(format!(
            "aapt 读不出这个 APK：{}",
            out.stderr.trim().chars().take(300).collect::<String>()
        ));
    }
    Ok(parse_badging(&out.stdout))
}

// ───────────────────────────── 「当前屏幕」状态 ─────────────────────────────

/// 手机当前界面状态：前台是谁、屏幕多大、醒着还是锁着。
#[derive(Serialize, Debug, Clone, Default, PartialEq)]
pub struct AdbUiState {
    /// 前台 App 的包名
    pub package: Option<String>,
    /// 前台 Activity（`.MainActivity` 这种简写或全称，看设备）
    pub activity: Option<String>,
    /// `com.foo/.MainActivity` 原始组件串
    pub component: Option<String>,
    /// mCurrentFocus 原文 —— 可能是弹窗 / 输入法 / 系统面板
    pub focus: Option<String>,
    pub width: u32,
    pub height: u32,
    pub density: u32,
    /// Awake / Asleep / Dreaming …
    pub wakefulness: String,
    /// 非 Awake（睡/假睡）
    pub asleep: bool,
    /// 锁屏（keyguard）还在 —— 唤醒之后、解锁之前为 true。
    /// 息屏唤醒 ≠ 解锁：要 input PIN 才会变 false。
    pub keyguard: bool,
}

fn component_of(s: &str) -> Option<String> {
    s.split_whitespace()
        .find(|t| t.contains('/') && t.contains('.'))
        .map(|t| t.trim().to_string())
}

fn size_of(s: &str) -> Option<(u32, u32)> {
    let (w, h) = s.trim().split_once('x')?;
    Some((w.trim().parse().ok()?, h.trim().parse().ok()?))
}

fn set_component(st: &mut AdbUiState, c: &str) {
    st.component = Some(c.to_string());
    if let Some((p, a)) = c.split_once('/') {
        st.package = Some(p.to_string());
        st.activity = Some(a.to_string());
    }
}

/// 解析那条复合 `adb shell` 的输出（dumpsys window / activity / wm size / power）。
pub fn parse_ui_state(text: &str) -> AdbUiState {
    let mut st = AdbUiState::default();
    for line in text.lines() {
        let l = line.trim();
        if let Some(rest) = l.strip_prefix("mCurrentFocus=") {
            st.focus = Some(rest.trim().to_string());
        } else if let Some(rest) = l.strip_prefix("mFocusedApp=") {
            if let Some(c) = component_of(rest) {
                set_component(&mut st, &c);
            }
        } else if let Some(rest) = l
            .strip_prefix("ResumedActivity:")
            .or_else(|| l.strip_prefix("topResumedActivity="))
        {
            if let Some(c) = component_of(rest) {
                set_component(&mut st, &c);
            }
        } else if let Some(rest) = l.strip_prefix("Physical size:") {
            if let Some((w, h)) = size_of(rest) {
                st.width = w;
                st.height = h;
            }
        } else if let Some(rest) = l.strip_prefix("Physical density:") {
            if let Ok(d) = rest.trim().parse::<u32>() {
                st.density = d;
            }
        } else if let Some(rest) = l.strip_prefix("mWakefulness=") {
            st.wakefulness = rest.trim().to_string();
            st.asleep = st.wakefulness != "Awake";
        } else if let Some(rest) = l.strip_prefix("isKeyguardShowing=") {
            st.keyguard = rest.trim() == "true";
        } else if l.contains("mDreamingLockscreen=true") {
            st.keyguard = true;
        }
    }
    st
}

/// 一次 `adb shell` 拿齐「当前屏幕」：前台 App/Activity、焦点窗口、分辨率密度、亮/锁屏。
pub fn ui_state(serial: Option<&str>) -> Result<AdbUiState, String> {
    let script = "dumpsys window | grep -E 'mCurrentFocus|mFocusedApp|isKeyguardShowing|mDreamingLockscreen'; \
                  dumpsys activity activities | grep -m1 -E 'ResumedActivity|topResumedActivity'; \
                  wm size; wm density; dumpsys power | grep mWakefulness";
    let out = run(serial, &["shell".to_string(), script.to_string()], 20_000)?;
    Ok(parse_ui_state(&out.stdout))
}

// ───────────────────────────── UI 元素（找按钮在哪） ─────────────────────────────

/// 界面上一个可感知的元素（`uiautomator dump` 的一个 `<node>`）。
#[derive(Serialize, Debug, Clone, PartialEq)]
pub struct UiNode {
    pub text: String,
    pub desc: String,
    /// resource-id（`com.foo:id/btn_start`）
    pub id: String,
    pub class: String,
    pub clickable: bool,
    /// [x1, y1, x2, y2]
    pub bounds: [i32; 4],
    /// 元素中心点 —— 直接喂给 adb_tap 的 x / y
    pub center: [i32; 2],
}

fn xml_attr(attrs: &str, key: &str) -> String {
    let needle = format!("{key}=\"");
    let Some(i) = attrs.find(&needle) else {
        return String::new();
    };
    let rest = &attrs[i + needle.len()..];
    let Some(j) = rest.find('"') else {
        return String::new();
    };
    rest[..j]
        .replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&apos;", "'")
}

fn parse_bounds(s: &str) -> Option<[i32; 4]> {
    // "[x1,y1][x2,y2]"
    let t = s.trim();
    let inner = t.strip_prefix('[')?.strip_suffix(']')?;
    let parts: Vec<&str> = inner
        .split(|c| c == ']' || c == '[' || c == ',' || c == ' ')
        .filter(|p| !p.is_empty())
        .collect();
    if parts.len() != 4 {
        return None;
    }
    Some([
        parts[0].parse().ok()?,
        parts[1].parse().ok()?,
        parts[2].parse().ok()?,
        parts[3].parse().ok()?,
    ])
}

fn make_node(attrs: &str) -> Option<UiNode> {
    let text = xml_attr(attrs, "text");
    let desc = xml_attr(attrs, "content-desc");
    let id = xml_attr(attrs, "resource-id");
    let class = xml_attr(attrs, "class");
    let clickable = xml_attr(attrs, "clickable") == "true";
    let [x1, y1, x2, y2] = parse_bounds(&xml_attr(attrs, "bounds"))?;
    if x2 <= x1 || y2 <= y1 {
        return None;
    }
    // 只留「有信息量」的：有文字、有描述，或可点 —— 其余是布局壳子，白占输出
    if text.is_empty() && desc.is_empty() && !clickable {
        return None;
    }
    Some(UiNode {
        text,
        desc,
        id,
        class,
        clickable,
        bounds: [x1, y1, x2, y2],
        center: [(x1 + x2) / 2, (y1 + y2) / 2],
    })
}

/// 解析 `uiautomator dump` 的 XML（纯函数，方便单测）。
pub fn parse_ui_nodes(xml: &str) -> Vec<UiNode> {
    let mut out = Vec::new();
    let mut rest = xml;
    while let Some(i) = rest.find("<node ") {
        let after = &rest[i + 6..];
        let Some(end) = after.find('>') else { break };
        if let Some(n) = make_node(&after[..end]) {
            out.push(n);
            if out.len() >= 300 {
                break;
            }
        }
        rest = &after[end..];
    }
    out
}

/// 列当前界面的控件（`uiautomator dump` → XML → 节点表）。
///
/// 为什么要有它：只看截图，模型得靠眼睛估像素坐标（还容易点偏）；
/// 有了「文字/描述/id + bounds + center」，找按钮就是**查表**：
/// `adb_ui { text: "开始" }` → center → `adb_tap`。
pub fn ui_dump(serial: Option<&str>) -> Result<Vec<UiNode>, String> {
    let exe = require_adb()?;
    let mut dump_args: Vec<String> = Vec::new();
    if let Some(s) = serial.map(str::trim).filter(|s| !s.is_empty()) {
        dump_args.push("-s".to_string());
        dump_args.push(s.to_string());
    }
    dump_args.push("shell".to_string());
    dump_args.push("uiautomator dump /sdcard/ui.xml".to_string());
    let out = crate::proc::exec_program(&exe, &dump_args, 30_000)?;
    let said = format!("{}{}", out.stdout, out.stderr);
    if !said.contains("dumped to") {
        return Err(format!(
            "uiautomator dump 失败：{}（屏幕可能在睡眠/有持续动画：先 adb_current 看状态，或退化成 adb_screenshot 看图）",
            said.trim().chars().take(300).collect::<String>()
        ));
    }

    // 读回来：走字节通道（XML 里有中文，HeadTail 的逐块 lossy 可能把多字节切断）
    let mut args: Vec<String> = Vec::new();
    if let Some(s) = serial.map(str::trim).filter(|s| !s.is_empty()) {
        args.push("-s".to_string());
        args.push(s.to_string());
    }
    args.push("exec-out".to_string());
    args.push("cat".to_string());
    args.push("/sdcard/ui.xml".to_string());
    let (data, _code, _timed_out, err_text) = run_bytes(&exe, &args, 20_000)?;
    if data.is_empty() {
        return Err(format!(
            "读不到 /sdcard/ui.xml：{}",
            err_text.trim().chars().take(200).collect::<String>()
        ));
    }
    let xml = String::from_utf8_lossy(&data);
    Ok(parse_ui_nodes(&xml))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn 解析_devices_l() {
        let text = "List of devices attached\r\n\
                    emulator-5554          device product:sdk_gphone64_x86_64 model:sdk_gphone64_x86_64 device:emu64xa transport_id:1\r\n\
                    R58M123ABC             unauthorized usb:1-2 transport_id:2\r\n\
                    \r\n";
        let d = parse_devices(text);
        assert_eq!(d.len(), 2);
        assert_eq!(d[0].serial, "emulator-5554");
        assert_eq!(d[0].state, "device");
        assert_eq!(d[0].model.as_deref(), Some("sdk_gphone64_x86_64"));
        assert_eq!(d[0].product.as_deref(), Some("sdk_gphone64_x86_64"));
        assert_eq!(d[1].state, "unauthorized");
        assert_eq!(d[1].model, None);
    }

    #[test]
    fn 没有设备时是空表而不是报错() {
        assert!(parse_devices("List of devices attached\n\n").is_empty());
    }

    #[test]
    fn png_宽高从_ihdr_读() {
        // 1x1 PNG 的最小头部
        let mut b = vec![0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a];
        b.extend_from_slice(&[0, 0, 0, 13]);
        b.extend_from_slice(b"IHDR");
        b.extend_from_slice(&1080u32.to_be_bytes());
        b.extend_from_slice(&2400u32.to_be_bytes());
        assert_eq!(png_size(&b), Some((1080, 2400)));
        assert!(!is_png(b"error: no devices/emulators found"));
    }

    #[test]
    #[ignore] // 要真设备/模拟器，手动跑：cargo test -p remindai-v2 adb -- --ignored
    fn 真机_设备列表() {
        println!("{:?}", devices());
        println!("{:?}", env_info());
    }

    #[test]
    #[ignore] // 同上：要真设备
    fn 真机_当前界面与控件() {
        println!("ui_state = {:?}", ui_state(None));
        match ui_dump(None) {
            Ok(nodes) => {
                println!("ui nodes = {}", nodes.len());
                for n in nodes.iter().take(8) {
                    println!("  {:?}", n);
                }
            }
            Err(e) => println!("ui_dump 失败：{e}"),
        }
    }

    #[test]
    fn 解析_aapt_badging() {
        let text = "package: name='com.justjump.app' versionCode='7' versionName='1.3' platformBuildVersionName='14'\n\
                    sdkVersion:'24'\n\
                    launchable-activity: name='com.justjump.app.MainActivity'  label='' icon=''\n";
        let b = parse_badging(text).expect("应能解析");
        assert_eq!(b.package, "com.justjump.app");
        assert_eq!(b.version_name.as_deref(), Some("1.3"));
        assert_eq!(b.launchable.as_deref(), Some("com.justjump.app.MainActivity"));
        // 没有 package 行 → None（别编一个空包名出来）
        assert!(parse_badging("junk\nfoo: bar\n").is_none());
    }

    #[test]
    fn 找_apk_按修改时间新到旧() {
        let dir = std::env::temp_dir().join(format!("we-adb-apk-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let nested = dir.join("app").join("build").join("outputs").join("apk").join("debug");
        std::fs::create_dir_all(&nested).expect("mkdir");
        std::fs::create_dir_all(dir.join(".gradle")).expect("mkdir");
        std::fs::write(dir.join("old.apk"), b"old").expect("write");
        std::fs::write(nested.join("app-debug.apk"), b"new").expect("write");
        std::fs::write(dir.join(".gradle").join("cached.apk"), b"cache").expect("write");
        // 把 old 的时间调旧 10 秒
        let old = std::time::SystemTime::now() - std::time::Duration::from_secs(10);
        let _ = filetime_set(&dir.join("old.apk"), old);

        let found = find_apks(&dir, 6);
        let names: Vec<String> = found
            .iter()
            .map(|f| f.path.rsplit(['\\', '/']).next().unwrap_or("").to_string())
            .collect();
        assert!(names.contains(&"app-debug.apk".to_string()), "{names:?}");
        // .gradle 里的缓存放弃
        assert!(!names.contains(&"cached.apk".to_string()), "{names:?}");
        // 最新的排第一
        assert_eq!(names[0], "app-debug.apk", "{names:?}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 改文件 mtime（无第三方依赖：Windows 直接用 `copy /b` 之类太脏，这里用 std 的 File::set_modified）
    fn filetime_set(path: &Path, t: std::time::SystemTime) -> std::io::Result<()> {
        let f = std::fs::OpenOptions::new().write(true).open(path)?;
        f.set_modified(t)
    }

    #[test]
    fn 解析_ui_state_真机输出照抄() {
        let text = "  mCurrentFocus=Window{com.android.systemui:3d6d079 u0 NotificationShade type=2040 }\n\
                    \x20 mFocusedApp=ActivityRecord{76850335 u0 com.justjump.app/.MainActivity t810 d0}\n\
                    \x20 ResumedActivity: ActivityRecord{76850335 u0 com.justjump.app/.MainActivity t810 d0}\n\
                    Physical size: 1260x2800\n\
                    Physical density: 560\n\
                    mWakefulness=Asleep\n\
                    \x20   isKeyguardShowing=true\n";
        let st = parse_ui_state(text);
        assert_eq!(st.package.as_deref(), Some("com.justjump.app"));
        assert_eq!(st.activity.as_deref(), Some(".MainActivity"));
        assert_eq!(st.component.as_deref(), Some("com.justjump.app/.MainActivity"));
        assert!(st.focus.unwrap().contains("NotificationShade"));
        assert_eq!((st.width, st.height, st.density), (1260, 2800, 560));
        assert_eq!(st.wakefulness, "Asleep");
        assert!(st.asleep);
        assert!(st.keyguard, "锁屏还在");
        // 解锁之后：isKeyguardShowing=false
        let unlocked = parse_ui_state("    isKeyguardShowing=false\nPhysical size: 1260x2800\n");
        assert!(!unlocked.keyguard);
    }

    #[test]
    fn 解析_uiautomator_节点() {
        let xml = "<?xml version='1.0' encoding='UTF-8' standalone='yes' ?>\
                   <hierarchy rotation=\"0\">\
                   <node index=\"0\" text=\"\" resource-id=\"\" class=\"android.widget.FrameLayout\" package=\"com.justjump.app\" content-desc=\"\" clickable=\"false\" bounds=\"[0,0][1260,2800]\" drawing-order=\"0\" hint=\"\">\
                   <node index=\"0\" text=\"开始游戏\" resource-id=\"com.justjump.app:id/btn_start\" class=\"android.widget.Button\" package=\"com.justjump.app\" content-desc=\"\" clickable=\"true\" bounds=\"[330,1900][930,2040]\" drawing-order=\"2\">\
                   <node index=\"1\" text=\"0\" resource-id=\"com.justjump.app:id/score\" class=\"android.widget.TextView\" package=\"com.justjump.app\" content-desc=\"当前分数\" clickable=\"false\" bounds=\"[560,300][700,380]\" drawing-order=\"1\">\
                   </node></node></hierarchy>";
        let nodes = parse_ui_nodes(xml);
        // FrameLayout 没文字也不可点 → 丢掉
        assert_eq!(nodes.len(), 2, "{nodes:?}");
        assert_eq!(nodes[0].text, "开始游戏");
        assert!(nodes[0].clickable);
        assert_eq!(nodes[0].center, [630, 1970]);
        assert_eq!(nodes[0].bounds, [330, 1900, 930, 2040]);
        assert_eq!(nodes[0].id, "com.justjump.app:id/btn_start");
        // 有 content-desc 的也算信息量（即使 text 是 0）
        assert_eq!(nodes[1].desc, "当前分数");
        assert_eq!(nodes[1].center, [630, 340]);
    }

    #[test]
    fn uiautomator_里的实体会被还原() {
        let xml = "<node text=\"Tom &amp; Jerry &lt;3\" class=\"x\" clickable=\"true\" bounds=\"[0,0][10,10]\"/>";
        let nodes = parse_ui_nodes(xml);
        assert_eq!(nodes[0].text, "Tom & Jerry <3");
    }

    #[test]
    fn 坏掉的_bounds_不会炸也不会造出假节点() {
        let xml = "<node text=\"x\" clickable=\"true\" bounds=\"oops\"/>";
        assert!(parse_ui_nodes(xml).is_empty());
        assert!(parse_bounds("[0,0][0,0]").is_some());
    }
}
