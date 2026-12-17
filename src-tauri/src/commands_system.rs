//! 系统集成命令：通知、导出、更新检查、TTS 状态。

use crate::proc::Quiet;
use crate::commands_memory::{err, ok, Env};
use crate::export;
use serde::Serialize;

#[derive(Serialize)]
pub struct ExportOut {
    pub path: String,
    pub format: String,
    pub bytes: u64,
}

/// 导出对话。
///
/// markdown 由前端拼好（它才知道消息结构），这里只负责调 pandoc 与落盘。
#[tauri::command]
pub fn export_conversation(
    markdown: String,
    out_path: String,
    pandoc_path: Option<String>,
) -> Env<ExportOut> {
    if let Err(e) = export::ensure_parent(&out_path) {
        return err(e.to_string());
    }
    match export::export(&markdown, &out_path, pandoc_path.as_deref()) {
        Ok(r) => ok(ExportOut {
            path: r.path,
            format: r.format,
            bytes: r.bytes,
        }),
        Err(e) => err(e.to_string()),
    }
}

#[derive(Serialize)]
pub struct UpdateInfo {
    pub current: String,
    pub latest: String,
    pub has_update: bool,
    pub changelog: String,
    pub url: String,
}

/// 检查更新：查 GitHub 最新 release。
///
/// 用 Rust 发请求而不是前端 fetch，是为了绕开 WebView 的 CORS 限制。
#[tauri::command]
pub fn check_update(current_version: String) -> Env<UpdateInfo> {
    const REPO: &str = "https://api.github.com/repos/PythonnotJava/RemindAI/releases/latest";

    let resp = ureq::get(REPO)
        .set("User-Agent", "RemindAI-V2")
        .set("Accept", "application/vnd.github+json")
        .timeout(std::time::Duration::from_secs(12))
        .call();

    let resp = match resp {
        Ok(r) => r,
        Err(e) => return err(format!("请求 GitHub 失败：{e}")),
    };

    let json: serde_json::Value = match resp.into_json() {
        Ok(v) => v,
        Err(e) => return err(format!("解析响应失败：{e}")),
    };

    let latest = json
        .get("tag_name")
        .and_then(|t| t.as_str())
        .unwrap_or("")
        .trim_start_matches('v')
        .to_string();
    let changelog = json
        .get("body")
        .and_then(|b| b.as_str())
        .unwrap_or("")
        .to_string();
    let url = json
        .get("html_url")
        .and_then(|u| u.as_str())
        .unwrap_or("https://github.com/PythonnotJava/RemindAI/releases")
        .to_string();

    if latest.is_empty() {
        return err("GitHub 响应里没有版本号".to_string());
    }

    let has_update = version_gt(&latest, &current_version);

    ok(UpdateInfo {
        current: current_version,
        latest,
        has_update,
        changelog,
        url,
    })
}

/// 语义化版本比较：a > b 返回 true。忽略预发布后缀。
fn version_gt(a: &str, b: &str) -> bool {
    let parse = |s: &str| -> Vec<u64> {
        s.trim_start_matches('v')
            .split('-')
            .next()
            .unwrap_or("")
            .split('.')
            .map(|p| p.parse::<u64>().unwrap_or(0))
            .collect()
    };
    let va = parse(a);
    let vb = parse(b);
    let n = va.len().max(vb.len());
    for i in 0..n {
        let x = va.get(i).copied().unwrap_or(0);
        let y = vb.get(i).copied().unwrap_or(0);
        if x != y {
            return x > y;
        }
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn version_comparison() {
        assert!(version_gt("2.0.1", "2.0.0"));
        assert!(version_gt("2.1", "2.0.9"));
        assert!(version_gt("3.0.0", "2.9.9"));
        assert!(!version_gt("2.0.0", "2.0.0"));
        assert!(!version_gt("2.0.0", "2.0.1"));
    }

    #[test]
    fn version_ignores_prerelease_and_v_prefix() {
        assert!(version_gt("v2.1.0-beta.1", "2.0.0"));
        assert!(!version_gt("2.0.0", "v2.0.0"));
    }

    #[test]
    fn version_handles_missing_segments() {
        assert!(version_gt("2.0.1", "2"));
        assert!(!version_gt("2", "2.0.1"));
    }
}

#[derive(serde::Serialize, Clone)]
pub struct ToolProbe {
    /// 稳定 id（前端做 key、Agent 引用）
    pub id: String,
    pub name: String,
    /// 实际可执行文件名（可能来自候补列表）
    pub command: String,
    pub found: bool,
    /// 可执行文件绝对路径（找不到时为空）
    pub path: String,
    pub version: String,
    /// 在 RemindAI 里通常用来干什么
    pub purpose: String,
    pub category: String,
}

struct ProbeSpec {
    id: &'static str,
    name: &'static str,
    /// 候补命令名，按顺序试，第一个找得到的胜出
    commands: &'static [&'static str],
    /// 取版本号的参数，按顺序试
    args: &'static [&'static str],
    purpose: &'static str,
    category: &'static str,
    /// 冷启动特别慢（flutter 首次要十几秒）
    slow: bool,
}

/// 需要检测的外部工具。顺序即界面展示顺序。
const PROBE_LIST: &[ProbeSpec] = &[
    ProbeSpec { id: "git", name: "Git", commands: &["git"], args: &["--version"],
        purpose: "版本控制、拉取与提交代码", category: "开发", slow: false },
    ProbeSpec { id: "node", name: "Node.js", commands: &["node"], args: &["--version"],
        purpose: "运行 JS 脚本、启动 npx 版 MCP 服务器", category: "运行时", slow: false },
    ProbeSpec { id: "npm", name: "npm", commands: &["npm"], args: &["--version"],
        purpose: "安装 JS 依赖、跑 npm 包", category: "运行时", slow: false },
    ProbeSpec { id: "pnpm", name: "pnpm", commands: &["pnpm"], args: &["--version"],
        purpose: "更快的 JS 包管理器，跑 pnpm dlx", category: "运行时", slow: false },
    ProbeSpec { id: "bun", name: "Bun", commands: &["bun"], args: &["--version"],
        purpose: "JS 运行时兼包管理器，启动快", category: "运行时", slow: false },
    ProbeSpec { id: "deno", name: "Deno", commands: &["deno"], args: &["--version"],
        purpose: "带权限模型的 JS/TS 运行时", category: "运行时", slow: false },
    ProbeSpec { id: "python", name: "Python", commands: &["python", "python3", "py"], args: &["--version"],
        purpose: "跑脚本、数据分析、Python 版 MCP", category: "运行时", slow: false },
    ProbeSpec { id: "pip", name: "pip", commands: &["pip", "pip3"], args: &["--version"],
        purpose: "安装 Python 包", category: "运行时", slow: false },
    ProbeSpec { id: "conda", name: "Conda", commands: &["conda"], args: &["--version"],
        purpose: "Python 环境隔离与包管理", category: "运行时", slow: false },
    ProbeSpec { id: "uv", name: "uv / uvx", commands: &["uv", "uvx"], args: &["--version"],
        purpose: "极快的 Python 环境与免安装运行包", category: "运行时", slow: false },
    ProbeSpec { id: "cargo", name: "Rust / Cargo", commands: &["cargo"], args: &["--version"],
        purpose: "编译 Rust 工具与 Tauri 项目", category: "编译", slow: false },
    ProbeSpec { id: "flutter", name: "Flutter", commands: &["flutter"], args: &["--version", "-v"],
        purpose: "构建与运行 Flutter 应用", category: "编译", slow: true },
    // ── 移动端（Android）：模型要找 adb / java 时不用再四轮 shell 瞎摸 ──
    ProbeSpec { id: "adb", name: "ADB", commands: &["adb"], args: &["version"],
        purpose: "Android 调试桥：装 APK、截屏、点屏、看 logcat（adb_* 工具用它）", category: "移动", slow: false },
    ProbeSpec { id: "java", name: "Java", commands: &["java"], args: &["-version"],
        purpose: "运行 Java 工具链（Gradle / Android 构建都靠它）", category: "移动", slow: false },
    ProbeSpec { id: "javac", name: "javac", commands: &["javac"], args: &["-version"],
        purpose: "编译 Java 源码（Android 构建的必需项）", category: "移动", slow: false },
    ProbeSpec { id: "gradle", name: "Gradle", commands: &["gradle"], args: &["--version"],
        purpose: "构建 Android 应用（没装全局 gradle 时用项目里的 gradlew）", category: "移动", slow: true },
    ProbeSpec { id: "kotlinc", name: "Kotlin", commands: &["kotlinc"], args: &["-version"],
        purpose: "编译 Kotlin（Android 首选语言）", category: "移动", slow: false },
    ProbeSpec { id: "pandoc", name: "Pandoc", commands: &["pandoc"], args: &["--version"],
        purpose: "文档格式互转（md→docx/pdf/html）", category: "文档", slow: false },
    ProbeSpec { id: "typst", name: "Typst", commands: &["typst"], args: &["--version"],
        purpose: "现代排版，出 PDF 比 LaTeX 快得多", category: "文档", slow: false },
    ProbeSpec { id: "xelatex", name: "XeLaTeX", commands: &["xelatex"], args: &["--version"],
        purpose: "LaTeX 排版，中文支持好", category: "文档", slow: false },
    ProbeSpec { id: "ffmpeg", name: "FFmpeg", commands: &["ffmpeg"], args: &["-version"],
        purpose: "音视频转码、抽帧、裁剪", category: "媒体", slow: false },
    ProbeSpec { id: "magick", name: "ImageMagick", commands: &["magick", "identify"], args: &["-version"],
        purpose: "图片裁剪、压缩、格式转换", category: "媒体", slow: false },
    ProbeSpec { id: "curl", name: "curl", commands: &["curl"], args: &["--version"],
        purpose: "HTTP 请求（应用内部也在用它）", category: "网络", slow: false },
    ProbeSpec { id: "wget", name: "wget", commands: &["wget"], args: &["--version"],
        purpose: "下载文件与整页网页", category: "网络", slow: false },
];

/// 解析可执行文件的绝对路径（只查不启动）。
///
/// Windows 上有两个坑要排掉：
/// - `python.exe` 可能只是应用商店的占位符（WindowsApps），跑起来会弹商店；
/// - `convert.exe` 是系统自带的磁盘转换工具，不是 ImageMagick。
fn resolve_exe(cmd: &str) -> Option<String> {
    use std::process::Command;
    #[cfg(windows)]
    {
        let out = Command::new("where").quiet().arg(cmd).output().ok()?;
        if !out.status.success() {
            return None;
        }
        // where 会同时给出 `npm`（无扩展名，其实是 sh 脚本）和 `npm.cmd`。
        // 拿脚本去 CreateProcess 是跑不起来的（版本号会是空），所以要按扩展名挑。
        let text = String::from_utf8_lossy(&out.stdout);
        let mut best: Option<(u8, String)> = None;
        for line in text.lines() {
            let p = line.trim();
            if p.is_empty() {
                continue;
            }
            let low = p.to_lowercase();
            if low.contains("windowsapps") || low.contains("system32\\convert.exe") {
                continue;
            }
            let rank = if low.ends_with(".exe") {
                0
            } else if low.ends_with(".cmd") {
                1
            } else if low.ends_with(".bat") || low.ends_with(".com") {
                2
            } else if p.rsplit('.').next().map(|e| e.len() < p.len()).unwrap_or(false) {
                3 // 有扩展名但不在上面几种里，尽量不用
            } else {
                9 // 无扩展名：Unix 风格的 sh 脚本，Windows 上跑不了
            };
            if rank == 9 {
                continue;
            }
            if best.as_ref().map(|(r, _)| rank < *r).unwrap_or(true) {
                best = Some((rank, p.to_string()));
            }
        }
        best.map(|(_, p)| p)
    }
    #[cfg(not(windows))]
    {
        let out = Command::new("sh")
            .quiet()
            .arg("-c")
            .arg(format!("command -v {cmd}"))
            .output()
            .ok()?;
        if !out.status.success() {
            return None;
        }
        let text = String::from_utf8_lossy(&out.stdout);
        text.lines().map(|l| l.trim()).find(|l| !l.is_empty()).map(|l| l.to_string())
    }
}

/// 跑一次取第一行输出，超时直接杀掉（flutter 这种冷启动很慢的必须有上限）。
fn run_first_line(exe: &str, args: &[&str], timeout: std::time::Duration) -> Option<String> {
    use std::process::{Command, Stdio};
    use std::time::Instant;

    let mut child = Command::new(exe)
        .quiet()
        .args(args)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .ok()?;

    let start = Instant::now();
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) => {
                if start.elapsed() > timeout {
                    let _ = child.kill();
                    let _ = child.wait();
                    return None;
                }
                std::thread::sleep(std::time::Duration::from_millis(40));
            }
            Err(_) => {
                let _ = child.kill();
                return None;
            }
        }
    }

    let out = child.wait_with_output().ok()?;
    let stdout = String::from_utf8_lossy(&out.stdout).to_string();
    let text = if stdout.trim().is_empty() {
        String::from_utf8_lossy(&out.stderr).to_string()
    } else {
        stdout
    };
    text.lines()
        .map(|l| l.trim())
        .find(|l| !l.is_empty())
        .map(|l| l.to_string())
}

/// 从一行版本输出里挑出版本号。
///
/// 各家的格式差得远：`git version 2.44.0.windows.1`、`v20.11.1`、
/// `ffmpeg version 6.1.1-full_build`、`Version: ImageMagick 7.1.1-15 Q16`……
/// 统一取第一个「数字.数字」的片段，认不出来就退回整行前 60 字。
fn pick_version(line: &str) -> String {
    let chars: Vec<char> = line.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        if chars[i].is_ascii_digit() {
            let start = i;
            let mut j = i;
            let mut dots = 0;
            while j < chars.len() && (chars[j].is_ascii_digit() || chars[j] == '.') {
                if chars[j] == '.' {
                    dots += 1;
                }
                j += 1;
            }
            if dots >= 1 && j - start >= 3 {
                let found: String = chars[start..j].iter().collect();
                let found = found.trim_end_matches('.').to_string();
                return if found.len() > 24 {
                    line.chars().take(60).collect()
                } else {
                    found
                };
            }
            i = j.max(i + 1);
            continue;
        }
        i += 1;
    }
    line.chars().take(40).collect()
}

fn probe_one(spec: &ProbeSpec) -> ToolProbe {
    let timeout = if spec.slow {
        std::time::Duration::from_secs(20)
    } else {
        std::time::Duration::from_secs(8)
    };

    for cmd in spec.commands {
        let Some(path) = resolve_exe(cmd) else { continue };
        let mut version = String::new();
        for arg in spec.args {
            if let Some(line) = run_first_line(&path, &[arg], timeout) {
                version = pick_version(&line);
                break;
            }
        }
        return ToolProbe {
            id: spec.id.to_string(),
            name: spec.name.to_string(),
            command: (*cmd).to_string(),
            found: true,
            path,
            version,
            purpose: spec.purpose.to_string(),
            category: spec.category.to_string(),
        };
    }

    ToolProbe {
        id: spec.id.to_string(),
        name: spec.name.to_string(),
        command: spec.commands[0].to_string(),
        found: false,
        path: String::new(),
        version: String::new(),
        purpose: spec.purpose.to_string(),
        category: spec.category.to_string(),
    }
}

/// 并行探测：19 个工具串行跑会被 flutter 拖到十几秒。
fn run_probes() -> Vec<ToolProbe> {
    let mut slots: Vec<Option<ToolProbe>> = (0..PROBE_LIST.len()).map(|_| None).collect();
    std::thread::scope(|scope| {
        let mut handles = Vec::new();
        for (idx, spec) in PROBE_LIST.iter().enumerate() {
            handles.push((idx, scope.spawn(move || probe_one(spec))));
        }
        for (idx, h) in handles {
            slots[idx] = h.join().ok();
        }
    });
    slots.into_iter().flatten().collect()
}

/// 缓存：设置页和对话页会各自请求一次，没必要每次都重启 19 个进程。
static CACHE: std::sync::Mutex<Option<(std::time::Instant, Vec<ToolProbe>)>> =
    std::sync::Mutex::new(None);
const CACHE_TTL: std::time::Duration = std::time::Duration::from_secs(120);

/// 一键检测外部工具链。
///
/// `force` 为 true 时跳过缓存。整个检测在后台线程跑，不占主线程
/// （否则 flutter --version 会把界面冻住十几秒）。
#[tauri::command]
pub async fn detect_toolchain(force: Option<bool>) -> Env<Vec<ToolProbe>> {
    let force = force.unwrap_or(false);
    if !force {
        if let Ok(guard) = CACHE.lock() {
            if let Some((at, list)) = guard.as_ref() {
                if at.elapsed() < CACHE_TTL {
                    return ok(list.clone());
                }
            }
        }
    }

    let res = tauri::async_runtime::spawn_blocking(run_probes).await;
    match res {
        Ok(list) => {
            if let Ok(mut guard) = CACHE.lock() {
                *guard = Some((std::time::Instant::now(), list.clone()));
            }
            ok(list)
        }
        Err(e) => err(format!("工具链检测失败：{e}")),
    }
}

#[cfg(test)]
mod toolchain_tests {
    use super::*;

    #[test]
    fn 探测清单覆盖需求里的工具() {
        let ids: Vec<&str> = PROBE_LIST.iter().map(|s| s.id).collect();
        for want in [
            "git", "node", "python", "ffmpeg", "curl", "pandoc", "flutter", "cargo",
            "npm", "pnpm", "conda", "uv", "typst", "wget", "bun", "deno", "pip",
            "magick", "xelatex",
            "adb", "java", "javac", "gradle", "kotlinc",
        ] {
            assert!(ids.contains(&want), "缺少 {want}");
        }
        assert_eq!(ids.len(), 24, "清单里共 24 项（含 5 项移动端）");
    }

    #[test]
    fn id_不重复() {
        let mut ids: Vec<&str> = PROBE_LIST.iter().map(|s| s.id).collect();
        ids.sort_unstable();
        let before = ids.len();
        ids.dedup();
        assert_eq!(before, ids.len());
    }

    #[test]
    fn 版本号能从各种输出里认出来() {
        assert_eq!(pick_version("git version 2.44.0.windows.1"), "2.44.0");
        assert_eq!(pick_version("v20.11.1"), "20.11.1");
        assert_eq!(pick_version("ffmpeg version 6.1.1-full_build"), "6.1.1");
        assert_eq!(pick_version("Version: ImageMagick 7.1.1-15 Q16-HDRI"), "7.1.1");
        assert_eq!(pick_version("Python 3.12.2"), "3.12.2");
        assert_eq!(pick_version("no digits here"), "no digits here");
    }

    /// 打印真实探测结果（调试用）：cargo test 打印探测清单 -- --ignored --nocapture
    #[test]
    #[ignore]
    fn 打印探测清单() {
        let t0 = std::time::Instant::now();
        for p in run_probes() {
            println!(
                "{:<14} {:<10} {:<28} {}",
                p.name,
                if p.found { "OK" } else { "--" },
                if p.version.is_empty() { "-".to_string() } else { p.version.clone() },
                p.path
            );
        }
        println!("耗时 {:?}", t0.elapsed());
    }

    #[test]
    fn 真机能探到自己() {
        // 这条只验证机制能跑通：把清单缩成 git 单项
        static ONE: &[ProbeSpec] = &[ProbeSpec {
            id: "git",
            name: "Git",
            commands: &["git"],
            args: &["--version"],
            purpose: "t",
            category: "c",
            slow: false,
        }];
        let p = probe_one(&ONE[0]);
        if p.found {
            assert!(!p.path.is_empty(), "找到了就应该有路径");
            assert!(!p.version.is_empty(), "git --version 应该有版本号");
        }
    }
}

#[derive(serde::Serialize)]
pub struct FontFile {
    pub name: String,
    pub path: String,
    pub size: u64,
}

fn fonts_dir(state: &tauri::State<'_, crate::AppState>) -> std::path::PathBuf {
    state.root.lock().unwrap().join("fonts")
}

/// 导入字体：把选中的 ttf/otf 复制到数据目录的 fonts/ 下。
///
/// 为什么复制而不是引用原路径：用户可能把字体放在下载目录然后删掉，
/// 引用会让界面字体突然失效。复制一份到自己的数据目录更稳。
#[tauri::command]
pub fn import_font(
    state: tauri::State<'_, crate::AppState>,
    path: String,
) -> Env<FontFile> {
    let src = std::path::PathBuf::from(&path);
    if !src.is_file() {
        return err(format!("不是文件：{path}"));
    }
    let ext = src
        .extension()
        .map(|e| e.to_string_lossy().to_lowercase())
        .unwrap_or_default();
    if ext != "ttf" && ext != "otf" {
        return err("只支持 .ttf / .otf 字体文件".to_string());
    }

    let dir = fonts_dir(&state);
    if let Err(e) = std::fs::create_dir_all(&dir) {
        return err(format!("创建字体目录失败：{e}"));
    }

    let name = src
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_else(|| "font.ttf".to_string());
    let dst = dir.join(&name);

    if let Err(e) = std::fs::copy(&src, &dst) {
        return err(format!("复制字体失败：{e}"));
    }

    let size = std::fs::metadata(&dst).map(|m| m.len()).unwrap_or(0);
    ok(FontFile {
        name,
        path: dst.to_string_lossy().to_string(),
        size,
    })
}

/// 列出已导入的字体
#[tauri::command]
pub fn list_fonts(state: tauri::State<'_, crate::AppState>) -> Env<Vec<FontFile>> {
    let dir = fonts_dir(&state);
    if !dir.exists() {
        return ok(Vec::new());
    }
    let mut out = Vec::new();
    if let Ok(entries) = std::fs::read_dir(&dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            let ext = path
                .extension()
                .map(|e| e.to_string_lossy().to_lowercase())
                .unwrap_or_default();
            if ext != "ttf" && ext != "otf" {
                continue;
            }
            out.push(FontFile {
                name: entry.file_name().to_string_lossy().to_string(),
                path: path.to_string_lossy().to_string(),
                size: entry.metadata().map(|m| m.len()).unwrap_or(0),
            });
        }
    }
    out.sort_by(|a, b| a.name.cmp(&b.name));
    ok(out)
}

/// 删除已导入的字体
#[tauri::command]
pub fn delete_font(state: tauri::State<'_, crate::AppState>, name: String) -> Env<bool> {
    // 只允许删 fonts 目录里的文件，避免被拿来做任意路径删除
    let target = fonts_dir(&state).join(&name);
    if target.parent() != Some(fonts_dir(&state).as_path()) {
        return err("非法路径".to_string());
    }
    if !target.exists() {
        return err(format!("字体不存在：{name}"));
    }
    match std::fs::remove_file(&target) {
        Ok(()) => ok(true),
        Err(e) => err(e.to_string()),
    }
}
