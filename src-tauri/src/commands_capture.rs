//! 截图 + 自测相关命令。
//!
//! 两类用途：
//! 1. 用户手动「区域截图」：整屏抓图 → 前端标注 → 保存；
//! 2. Agent 自测桌面上跑着的程序：列窗口、抓指定窗口、列进程、抓整屏落盘。
//!    第 2 类是「它自己写的程序到底长什么样」唯一的客观证据来源。

use crate::capture::{self, MonitorInfo, ScreenCapture, WindowInfo, WindowShot};
use crate::commands_memory::{err, ok, Env};
use serde::Serialize;

#[tauri::command]
pub fn screenshot_monitors() -> Env<Vec<MonitorInfo>> {
    match capture::list_monitors() {
        Ok(v) => ok(v),
        Err(e) => err(e.to_string()),
    }
}

#[tauri::command]
pub fn screenshot_capture(monitor_index: Option<usize>) -> Env<ScreenCapture> {
    match capture::capture_monitor(monitor_index) {
        Ok(v) => ok(v),
        Err(e) => err(e.to_string()),
    }
}

#[tauri::command]
pub fn screenshot_save(png_base64: String, out_path: String) -> Env<u64> {
    match capture::save_png_base64(&png_base64, &out_path) {
        Ok(n) => ok(n),
        Err(e) => err(e.to_string()),
    }
}

// ───────────────────── Agent 自测：窗口 / 进程 ─────────────────────

#[tauri::command]
pub fn debug_list_windows() -> Env<Vec<WindowInfo>> {
    match capture::list_windows() {
        Ok(v) => ok(v),
        Err(e) => err(e.to_string()),
    }
}

#[tauri::command]
pub fn debug_capture_window(
    title: Option<String>,
    pid: Option<u32>,
    out_path: String,
) -> Env<WindowShot> {
    match capture::capture_window_to_file(title.as_deref(), pid, &out_path) {
        Ok(v) => ok(v),
        Err(e) => err(e.to_string()),
    }
}

#[tauri::command]
pub fn debug_capture_screen(monitor_index: Option<usize>, out_path: String) -> Env<WindowShot> {
    match capture::capture_screen_to_file(monitor_index, &out_path) {
        Ok(v) => ok(v),
        Err(e) => err(e.to_string()),
    }
}

/// 还原最小化的窗口（抓不到最小化窗口时先调它）。
#[tauri::command]
pub fn debug_restore_window(title: Option<String>, pid: Option<u32>) -> Env<WindowInfo> {
    match capture::restore_window(title.as_deref(), pid) {
        Ok(v) => ok(v),
        Err(e) => err(e.to_string()),
    }
}

/// 关掉一个窗口（WM_CLOSE）。报错弹窗 / 卡住的确认框用这个最省事。
#[tauri::command]
pub fn debug_close_window(
    title: Option<String>,
    pid: Option<u32>,
) -> Env<capture::CloseOutcome> {
    match capture::close_window(title.as_deref(), pid) {
        Ok(v) => ok(v),
        Err(e) => err(e.to_string()),
    }
}

/// 读窗口里的文字（对话框正文 = 子控件文本）。
#[tauri::command]
pub fn debug_window_text(
    title: Option<String>,
    pid: Option<u32>,
) -> Env<capture::WindowTextOut> {
    match capture::window_text(title.as_deref(), pid) {
        Ok(v) => ok(v),
        Err(e) => err(e.to_string()),
    }
}

// ───────────────────── 键鼠注入（自测用，需人工确认） ─────────────────────
//
// 三个硬约束在 input.rs 里：必须指名窗口、必须先激活并复核前台、坐标相对客户区。

#[tauri::command]
pub fn debug_click(
    title: Option<String>,
    pid: Option<u32>,
    x: i32,
    y: i32,
    button: Option<String>,
    double: Option<bool>,
    shot_w: Option<u32>,
) -> Env<crate::input::ClickResult> {
    let b = button.unwrap_or_else(|| "left".into());
    match crate::input::click(title.as_deref(), pid, x, y, &b, double.unwrap_or(false), shot_w) {
        Ok(v) => ok(v),
        Err(e) => err(e.to_string()),
    }
}

#[tauri::command]
pub fn debug_key_press(title: Option<String>, pid: Option<u32>, combo: String) -> Env<WindowInfo> {
    match crate::input::key_press(title.as_deref(), pid, &combo) {
        Ok(v) => ok(v),
        Err(e) => err(e.to_string()),
    }
}

#[tauri::command]
pub fn debug_type_text(title: Option<String>, pid: Option<u32>, text: String) -> Env<usize> {
    match crate::input::type_text(title.as_deref(), pid, &text) {
        Ok(v) => ok(v),
        Err(e) => err(e.to_string()),
    }
}

#[derive(Serialize, Debug)]
pub struct ProcInfo {
    pub pid: u32,
    pub name: String,
    pub mem_kb: u64,
}

/// 列进程。`filter` 按进程名子串过滤（不区分大小写）。
///
/// 用 tasklist 而不是引新依赖：只要「程序起来没有」这一个事实，
/// 不需要句柄、线程、命令行那些重量级信息。
#[tauri::command]
pub fn debug_list_processes(filter: Option<String>) -> Env<Vec<ProcInfo>> {
    let needle = filter
        .map(|f| f.trim().to_lowercase())
        .filter(|f| !f.is_empty());
    match list_processes_raw() {
        Ok(list) => {
            let mut out: Vec<ProcInfo> = list
                .into_iter()
                .filter(|p| match &needle {
                    Some(n) => p.name.to_lowercase().contains(n.as_str()),
                    None => true,
                })
                .collect();
            out.sort_by(|a, b| b.mem_kb.cmp(&a.mem_kb));
            ok(out)
        }
        Err(e) => err(e),
    }
}

#[cfg(windows)]
fn list_processes_raw() -> Result<Vec<ProcInfo>, String> {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    let out = std::process::Command::new("tasklist")
        .args(["/FO", "CSV", "/NH"])
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .map_err(|e| format!("调用 tasklist 失败：{e}"))?;
    if !out.status.success() {
        return Err(format!(
            "tasklist 退出码 {:?}：{}",
            out.status.code(),
            String::from_utf8_lossy(&out.stderr)
        ));
    }
    // 中文 Windows 输出是 GBK，这里只关心 ASCII 的进程名/数字，替换字符不影响
    let text = String::from_utf8_lossy(&out.stdout);
    let mut list = Vec::new();
    for line in text.lines() {
        let fields = split_csv(line);
        if fields.len() < 2 {
            continue;
        }
        let name = fields[0].trim();
        let pid = match fields[1].trim().parse::<u32>() {
            Ok(v) => v,
            Err(_) => continue,
        };
        // "12,345 K"
        let mem_kb = fields
            .last()
            .map(|s| {
                s.chars()
                    .filter(|c| c.is_ascii_digit())
                    .collect::<String>()
                    .parse::<u64>()
                    .unwrap_or(0)
            })
            .unwrap_or(0);
        list.push(ProcInfo {
            pid,
            name: name.to_string(),
            mem_kb,
        });
    }
    Ok(list)
}

#[cfg(not(windows))]
fn list_processes_raw() -> Result<Vec<ProcInfo>, String> {
    Err("当前平台暂不支持进程列表".into())
}

/// 极简 CSV 解析：tasklist 的字段都是 `"..."`，逗号只出现在引号外。
#[cfg(windows)]
fn split_csv(line: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut in_quote = false;
    for ch in line.chars() {
        match ch {
            '"' => in_quote = !in_quote,
            ',' if !in_quote => {
                out.push(std::mem::take(&mut cur));
            }
            _ => cur.push(ch),
        }
    }
    out.push(cur);
    out
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;

    #[test]
    fn csv_split_handles_quotes() {
        let f = split_csv("\"chrome.exe\",\"1234\",\"Console\",\"1\",\"12,345 K\"");
        assert_eq!(f[0], "chrome.exe");
        assert_eq!(f[1], "1234");
        assert_eq!(f[4], "12,345 K");
    }

    #[test]
    fn 真机能看到本进程() {
        let list = list_processes_raw().expect("tasklist 应该能跑");
        assert!(!list.is_empty(), "进程列表不该是空的");
        assert!(list.iter().any(|p| p.pid > 0));
    }
}
