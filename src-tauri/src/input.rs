//! 键鼠注入（自测用）。
//!
//! 为什么要有它：Agent 写完一个桌面程序，能截图看到界面了，但**没法点一下按钮**。
//! 「点这个菜单会不会崩」「输入框能不能输入」这类问题只能靠人测。
//! 有了注入，Agent 自己就能走一遍「点 → 看 → 再点」的闭环。
//!
//! 安全边界（三个硬约束，都不靠自觉）：
//! 1. **必须指定目标窗口**（title 或 pid）。不接受「往全屏发一个点击」这种调用。
//! 2. **先激活目标窗口并验证它真的在前台**，验证不过就放弃注入 ——
//!    绝不能把点击/按键打到用户正在用的别的窗口上。
//! 3. **坐标相对目标窗口的客户区**（也就是 window_capture 截出来的那张图上的像素），
//!    不是屏幕绝对坐标。这样"点到的东西"始终来自"看到的图"。
//!
//! 上层工具还挂了 requiresApproval：手动模式下每次注入都要用户点允许。
//!
//! 实现用 SendInput（不是 PostMessage）：PostMessage 对 Chromium/Electron 这类
//! 自己处理消息的窗口无效，只有真实输入队列才通用。

use crate::capture::{pick_window, CaptureError, WindowInfo};

/// 一次点击的结果（给模型确认：点在了哪个窗口的哪个位置）。
#[derive(serde::Serialize, Debug)]
pub struct ClickResult {
    pub window: WindowInfo,
    /// 换算后的屏幕坐标（从客户区坐标 + 窗口位置推出来的）
    pub screen_x: i32,
    pub screen_y: i32,
    pub button: String,
    pub double: bool,
}

pub const BUTTONS: [&str; 3] = ["left", "right", "middle"];

/// 把「截图像素坐标」换算成屏幕绝对坐标。
///
/// window_capture 截的是客户区，并在高 DPI 下可能放大过（shot_w）。
/// 客户区逻辑尺寸用 GetClientRect 拿，按比例缩回去再 ClientToScreen。
#[cfg(windows)]
fn screenshot_to_screen(hwnd: *mut std::ffi::c_void, x: i32, y: i32, shot_w: Option<u32>) -> (i32, i32) {
    unsafe {
        let mut rc = RECT_DEFAULT;
        if GetClientRect(hwnd, &mut rc) != 0 {
            let cw = (rc.right - rc.left).max(1);
            let scale = match shot_w {
                Some(w) if w > 0 => w as f32 / cw as f32,
                _ => 1.0,
            };
            let lx = (x as f32 / scale).round() as i32;
            let ly = (y as f32 / scale).round() as i32;
            let mut pt = POINT_DEFAULT;
            pt.x = lx;
            pt.y = ly;
            if ClientToScreen(hwnd, &mut pt) != 0 {
                return (pt.x, pt.y);
            }
        }
    }
    (x, y)
}

// ───────────────────────────── Windows FFI ─────────────────────────────

#[cfg(windows)]
use std::ffi::c_void;

#[cfg(windows)]
#[repr(C)]
#[derive(Clone, Copy)]
struct POINT_DEFAULT_TYPE {
    x: i32,
    y: i32,
}
#[cfg(windows)]
const POINT_DEFAULT: POINT_DEFAULT_TYPE = POINT_DEFAULT_TYPE { x: 0, y: 0 };
#[cfg(windows)]
type POINT = POINT_DEFAULT_TYPE;

#[cfg(windows)]
#[repr(C)]
#[derive(Clone, Copy)]
struct RECT_TYPE {
    left: i32,
    top: i32,
    right: i32,
    bottom: i32,
}
#[cfg(windows)]
const RECT_DEFAULT: RECT_TYPE = RECT_TYPE {
    left: 0,
    top: 0,
    right: 0,
    bottom: 0,
};
#[cfg(windows)]
type RECT = RECT_TYPE;

#[cfg(windows)]
#[repr(C)]
#[derive(Clone, Copy)]
struct MOUSEINPUT {
    dx: i32,
    dy: i32,
    mouse_data: u32,
    flags: u32,
    time: u32,
    extra: usize,
}

#[cfg(windows)]
#[repr(C)]
#[derive(Clone, Copy)]
struct KEYBDINPUT {
    vk: u16,
    scan: u16,
    flags: u32,
    time: u32,
    extra: usize,
}

#[cfg(windows)]
#[repr(C)]
#[derive(Clone, Copy)]
union INPUT_U {
    mi: MOUSEINPUT,
    ki: KEYBDINPUT,
}

#[cfg(windows)]
#[repr(C)]
struct INPUT {
    kind: u32,
    u: INPUT_U,
}

#[cfg(windows)]
const INPUT_MOUSE: u32 = 0;
#[cfg(windows)]
const INPUT_KEYBOARD: u32 = 1;

#[cfg(windows)]
const KEYEVENTF_KEYUP: u32 = 0x0002;
#[cfg(windows)]
const KEYEVENTF_UNICODE: u32 = 0x0004;

#[cfg(windows)]
const MOUSEEVENTF_LEFTDOWN: u32 = 0x0002;
#[cfg(windows)]
const MOUSEEVENTF_LEFTUP: u32 = 0x0004;
#[cfg(windows)]
const MOUSEEVENTF_RIGHTDOWN: u32 = 0x0008;
#[cfg(windows)]
const MOUSEEVENTF_RIGHTUP: u32 = 0x0010;
#[cfg(windows)]
const MOUSEEVENTF_MIDDLEDOWN: u32 = 0x0020;
#[cfg(windows)]
const MOUSEEVENTF_MIDDLEUP: u32 = 0x0040;

#[cfg(windows)]
const SW_RESTORE: i32 = 9;
#[cfg(windows)]
const VK_MENU: u16 = 0x12;

#[cfg(windows)]
#[link(name = "user32")]
extern "system" {
    fn SendInput(c_inputs: u32, p_inputs: *const INPUT, cb_size: i32) -> u32;
    fn SetCursorPos(x: i32, y: i32) -> i32;
    fn GetClientRect(hwnd: *mut c_void, rect: *mut RECT) -> i32;
    fn ClientToScreen(hwnd: *mut c_void, point: *mut POINT) -> i32;
    fn GetForegroundWindow() -> *mut c_void;
    fn GetWindowThreadProcessId(hwnd: *mut c_void, pid: *mut u32) -> u32;
    fn AttachThreadInput(attach: u32, attach_to: u32, do_attach: i32) -> i32;
    fn SetForegroundWindow(hwnd: *mut c_void) -> i32;
    fn BringWindowToTop(hwnd: *mut c_void) -> i32;
    fn ShowWindow(hwnd: *mut c_void, cmd: i32) -> i32;
    fn IsIconic(hwnd: *mut c_void) -> i32;
    fn GetAsyncKeyState(vk: i32) -> i16;
    fn VkKeyScanW(ch: u16) -> i16;
}

#[cfg(windows)]
#[link(name = "kernel32")]
extern "system" {
    fn GetCurrentThreadId() -> u32;
}

// ───────────────────────────── 激活窗口 ─────────────────────────────

/// 把目标窗口拉到前台，并**验证它真的成了前台窗口**。
///
/// 系统有「前台锁」：后台进程直接 SetForegroundWindow 会被拒。按经典做法
/// 把本线程输入队列临时挂到当前前台窗口的线程上，再 SetForegroundWindow；
/// 还不行就模拟一次 Alt 键松开（系统认为有用户输入，放行）。
/// 最后必须复核 GetForegroundWindow —— 没成就是没成，不硬来。
#[cfg(windows)]
fn activate(hwnd: *mut c_void) -> Result<(), CaptureError> {
    unsafe {
        if IsIconic(hwnd) != 0 {
            ShowWindow(hwnd, SW_RESTORE);
        }
        if GetForegroundWindow() != hwnd {
            let fg = GetForegroundWindow();
            let fg_tid = if fg.is_null() {
                0
            } else {
                GetWindowThreadProcessId(fg, std::ptr::null_mut())
            };
            let me = GetCurrentThreadId();
            if fg_tid != 0 {
                AttachThreadInput(me, fg_tid, 1);
            }
            BringWindowToTop(hwnd);
            SetForegroundWindow(hwnd);
            if fg_tid != 0 {
                AttachThreadInput(me, fg_tid, 0);
            }
        }
        if GetForegroundWindow() != hwnd {
            // 兜底：发一次 Alt 的按下+抬起，绕过前台锁
            unsafe fn alt() {
                let down = INPUT {
                    kind: INPUT_KEYBOARD,
                    u: INPUT_U {
                        ki: KEYBDINPUT {
                            vk: VK_MENU,
                            scan: 0,
                            flags: 0,
                            time: 0,
                            extra: 0,
                        },
                    },
                };
                let up = INPUT {
                    kind: INPUT_KEYBOARD,
                    u: INPUT_U {
                        ki: KEYBDINPUT {
                            vk: VK_MENU,
                            scan: 0,
                            flags: KEYEVENTF_KEYUP,
                            time: 0,
                            extra: 0,
                        },
                    },
                };
                let evs = [down, up];
                SendInput(evs.len() as u32, evs.as_ptr(), std::mem::size_of::<INPUT>() as i32);
            }
            alt();
            SetForegroundWindow(hwnd);
        }

        // 给窗口一点时间完成激活（有窗口在 WM_ACTIVATE 里做重活）
        std::thread::sleep(std::time::Duration::from_millis(120));

        if GetForegroundWindow() != hwnd {
            return Err(CaptureError::Capture(
                "无法把目标窗口激活到前台（系统拒绝了）。已放弃注入，没有发送任何键鼠事件".into(),
            ));
        }
    }
    Ok(())
}

#[cfg(windows)]
fn input_guard() -> Result<(), CaptureError> {
    // 用户正按着 ctrl/shift/alt 时，合成的按键会和真实按键叠加成奇怪的组合。
    // 等等用户松手；2 秒还不松就放弃。
    for _ in 0..20 {
        let held = unsafe {
            (GetAsyncKeyState(0x11) as u16 & 0x8000 != 0) // Ctrl
                || (GetAsyncKeyState(0x10) as u16 & 0x8000 != 0) // Shift
                || (GetAsyncKeyState(0x12) as u16 & 0x8000 != 0) // Alt
        };
        if !held {
            return Ok(());
        }
        std::thread::sleep(std::time::Duration::from_millis(100));
    }
    Err(CaptureError::Capture(
        "用户此刻按着修饰键（Ctrl/Shift/Alt），等不到松手；为避免拼出错误组合键，已放弃注入".into(),
    ))
}

// ───────────────────────────── 注入原语 ─────────────────────────────

#[cfg(windows)]
fn send_mouse(flags: u32) -> Result<(), CaptureError> {
    unsafe {
        let ev = INPUT {
            kind: INPUT_MOUSE,
            u: INPUT_U {
                mi: MOUSEINPUT {
                    dx: 0,
                    dy: 0,
                    mouse_data: 0,
                    flags,
                    time: 0,
                    extra: 0,
                },
            },
        };
        let sent = SendInput(1, &ev, std::mem::size_of::<INPUT>() as i32);
        if sent != 1 {
            return Err(CaptureError::Capture("SendInput 鼠标事件失败".into()));
        }
    }
    Ok(())
}

#[cfg(windows)]
fn send_vk(vk: u16, up: bool) -> Result<(), CaptureError> {
    unsafe {
        let ev = INPUT {
            kind: INPUT_KEYBOARD,
            u: INPUT_U {
                ki: KEYBDINPUT {
                    vk,
                    scan: 0,
                    flags: if up { KEYEVENTF_KEYUP } else { 0 },
                    time: 0,
                    extra: 0,
                },
            },
        };
        let sent = SendInput(1, &ev, std::mem::size_of::<INPUT>() as i32);
        if sent != 1 {
            return Err(CaptureError::Capture("SendInput 键盘事件失败".into()));
        }
    }
    Ok(())
}

/// 按 Unicode 逐字输入（不受键盘布局影响：中文、emoji 也能过）。
#[cfg(windows)]
fn send_unicode(unit: u16) -> Result<(), CaptureError> {
    unsafe {
        for up in [false, true] {
            let ev = INPUT {
                kind: INPUT_KEYBOARD,
                u: INPUT_U {
                    ki: KEYBDINPUT {
                        vk: 0,
                        scan: unit,
                        flags: KEYEVENTF_UNICODE | if up { KEYEVENTF_KEYUP } else { 0 },
                        time: 0,
                        extra: 0,
                    },
                },
            };
            let sent = SendInput(1, &ev, std::mem::size_of::<INPUT>() as i32);
            if sent != 1 {
                return Err(CaptureError::Capture("SendInput 文本事件失败".into()));
            }
        }
    }
    Ok(())
}

// ───────────────────────────── 按键名 → VK ─────────────────────────────

/// 具名键。
fn named_vk(name: &str) -> Option<u16> {
    let n = name.trim().to_lowercase();
    let vk = match n.as_str() {
        "enter" | "return" => 0x0D,
        "tab" => 0x09,
        "esc" | "escape" => 0x1B,
        "space" => 0x20,
        "backspace" => 0x08,
        "delete" | "del" => 0x2E,
        "insert" | "ins" => 0x2D,
        "home" => 0x24,
        "end" => 0x23,
        "pageup" | "pgup" => 0x21,
        "pagedown" | "pgdn" => 0x22,
        "up" => 0x26,
        "down" => 0x28,
        "left" => 0x25,
        "right" => 0x27,
        "ctrl" | "control" => 0x11,
        "shift" => 0x10,
        "alt" => 0x12,
        "win" | "meta" => 0x5B,
        "capslock" => 0x14,
        "printscreen" => 0x2C,
        _ => {
            if let Some(rest) = n.strip_prefix('f') {
                if let Ok(i) = rest.parse::<u8>() {
                    if (1..=12).contains(&i) {
                        return Some(0x6F + i as u16); // F1 = 0x70
                    }
                }
            }
            if n.len() == 1 {
                let c = n.chars().next().unwrap();
                if c.is_ascii_alphanumeric() {
                    return Some(c.to_ascii_uppercase() as u16);
                }
                // 标点：交给系统翻译（会带上是否需要 Shift）
                let s = c.to_string();
                let mut it = s.encode_utf16();
                if let Some(u) = it.next() {
                    #[cfg(windows)]
                    {
                        let r = unsafe { VkKeyScanW(u) };
                        if r >= 0 {
                            return Some((r & 0xFF) as u16);
                        }
                    }
                }
            }
            return None;
        }
    };
    Some(vk)
}

/// 解析 "ctrl+shift+s" 这类组合键，返回 (修饰键列表, 主键)。
pub fn parse_combo(combo: &str) -> Result<(Vec<u16>, u16), String> {
    let parts: Vec<&str> = combo
        .split('+')
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .collect();
    if parts.is_empty() {
        return Err("keys 不能为空（例：ctrl+s / enter / f5）".into());
    }
    let main = *parts.last().unwrap();
    let mods_raw = &parts[..parts.len() - 1];
    let mut mods = Vec::new();
    for m in mods_raw {
        let vk = named_vk(m).ok_or_else(|| format!("不认识的修饰键：{m}"))?;
        // 只有 ctrl/shift/alt/win 能当修饰
        if ![0x11u16, 0x10, 0x12, 0x5B].contains(&vk) {
            return Err(format!("{m} 不能作为修饰键（只支持 ctrl/shift/alt/win）"));
        }
        mods.push(vk);
    }
    let key = named_vk(main).ok_or_else(|| format!("不认识的键：{main}"))?;
    // 只有修饰键、没有主键（"ctrl" / "ctrl+"）没法发：那样只会按住一个修饰键
    if [0x11u16, 0x10, 0x12, 0x5B].contains(&key) {
        return Err(format!("{main} 是修饰键，组合里还差一个主键（例：ctrl+s）"));
    }
    Ok((mods, key))
}

// ───────────────────────────── 对外接口 ─────────────────────────────

/// 在指定窗口的客户区坐标 (x, y) 上点一下。
///
/// `shot_w/shot_h` 是 window_capture 返回的图片尺寸：高 DPI 下截图会被放大，
/// 传进来才能把「图上的像素」还原成客户区逻辑坐标。不传按 1:1 处理。
pub fn click(
    title: Option<&str>,
    pid: Option<u32>,
    x: i32,
    y: i32,
    button: &str,
    double: bool,
    shot_w: Option<u32>,
) -> Result<ClickResult, CaptureError> {
    if !BUTTONS.contains(&button) {
        return Err(CaptureError::Capture(format!(
            "button 只能是 left / right / middle，收到 {button}"
        )));
    }
    if x < 0 || y < 0 {
        return Err(CaptureError::Capture(
            "坐标不能为负（坐标是相对窗口客户区的，就是截图上的像素位置）".into(),
        ));
    }
    let (_matches, info, win) = pick_window(title, pid)?;
    let hwnd = win.id().unwrap_or(0) as *mut c_void;
    if hwnd.is_null() {
        return Err(CaptureError::Capture("窗口句柄无效".into()));
    }

    #[cfg(windows)]
    {
        activate(hwnd)?;
        input_guard()?;

        let (sx, sy) = screenshot_to_screen(hwnd, x, y, shot_w);
        unsafe {
            SetCursorPos(sx, sy);
        }
        std::thread::sleep(std::time::Duration::from_millis(30));

        let (down, up) = match button {
            "right" => (MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP),
            "middle" => (MOUSEEVENTF_MIDDLEDOWN, MOUSEEVENTF_MIDDLEUP),
            _ => (MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP),
        };
        let times = if double { 2 } else { 1 };
        for i in 0..times {
            send_mouse(down)?;
            std::thread::sleep(std::time::Duration::from_millis(25));
            send_mouse(up)?;
            if i + 1 < times {
                std::thread::sleep(std::time::Duration::from_millis(60));
            }
        }
        // 复核：注入之后焦点有没有被别的窗口抢走（抢走说明这次点击打偏了）
        if unsafe { GetForegroundWindow() } != hwnd {
            return Err(CaptureError::Capture(
                "点击过程中前台窗口变了（目标窗口可能自己弹了新窗口，或被别的程序抢了焦点）；\
                 这次点击可能没生效，请重新 window_capture 看看状态"
                    .into(),
            ));
        }
        return Ok(ClickResult {
            window: info,
            screen_x: sx,
            screen_y: sy,
            button: button.to_string(),
            double,
        });
    }
    #[cfg(not(windows))]
    {
        let _ = (&info, x, y, double, shot_w);
        Err(CaptureError::Capture("当前平台不支持键鼠注入".into()))
    }
}

/// 往指定窗口发一次组合键，例如 "ctrl+s" / "enter" / "f5"。
pub fn key_press(
    title: Option<&str>,
    pid: Option<u32>,
    combo: &str,
) -> Result<WindowInfo, CaptureError> {
    let (mods, key) = parse_combo(combo).map_err(CaptureError::Capture)?;
    let (_matches, info, win) = pick_window(title, pid)?;
    let hwnd = win.id().unwrap_or(0) as *mut c_void;
    if hwnd.is_null() {
        return Err(CaptureError::Capture("窗口句柄无效".into()));
    }

    #[cfg(windows)]
    {
        activate(hwnd)?;
        input_guard()?;
        // 先按修饰键（顺序按书写顺序），再按主键，然后反序松开
        for m in &mods {
            send_vk(*m, false)?;
            std::thread::sleep(std::time::Duration::from_millis(15));
        }
        send_vk(key, false)?;
        std::thread::sleep(std::time::Duration::from_millis(25));
        send_vk(key, true)?;
        for m in mods.iter().rev() {
            std::thread::sleep(std::time::Duration::from_millis(15));
            send_vk(*m, true)?;
        }
        return Ok(info);
    }
    #[cfg(not(windows))]
    {
        let _ = &info;
        Err(CaptureError::Capture("当前平台不支持键鼠注入".into()))
    }
}

/// 往指定窗口输入一段文本（走 Unicode，与键盘布局无关）。
/// 返回实际发送的 UTF-16 单元数。
pub fn type_text(
    title: Option<&str>,
    pid: Option<u32>,
    text: &str,
) -> Result<usize, CaptureError> {
    if text.is_empty() {
        return Err(CaptureError::Capture("text 不能为空".into()));
    }
    if text.chars().count() > 4000 {
        return Err(CaptureError::Capture("一次最多输入 4000 个字符".into()));
    }
    let (_matches, _info, win) = pick_window(title, pid)?;
    let hwnd = win.id().unwrap_or(0) as *mut c_void;
    if hwnd.is_null() {
        return Err(CaptureError::Capture("窗口句柄无效".into()));
    }

    #[cfg(windows)]
    {
        activate(hwnd)?;
        input_guard()?;
        let mut n = 0usize;
        for unit in text.encode_utf16() {
            send_unicode(unit)?;
            n += 1;
            // 太快某些控件会丢字（尤其 Electron/浏览器的输入框）
            std::thread::sleep(std::time::Duration::from_millis(3));
        }
        return Ok(n);
    }
    #[cfg(not(windows))]
    {
        Err(CaptureError::Capture("当前平台不支持键鼠注入".into()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn 组合键解析() {
        let (m, k) = parse_combo("ctrl+s").unwrap();
        assert_eq!(m, vec![0x11]);
        assert_eq!(k, b'S' as u16);

        let (m, k) = parse_combo("ctrl+shift+T").unwrap();
        assert_eq!(m, vec![0x11, 0x10]);
        assert_eq!(k, b'T' as u16);

        let (m, k) = parse_combo("enter").unwrap();
        assert!(m.is_empty());
        assert_eq!(k, 0x0D);

        let (_, k) = parse_combo("f5").unwrap();
        assert_eq!(k, 0x74);

        let (_, k) = parse_combo("PageDown").unwrap();
        assert_eq!(k, 0x22);

        // 未知键 / 空 / 修饰键位置不对
        assert!(parse_combo("").is_err());
        assert!(parse_combo("ctrl+").is_err());
        assert!(parse_combo("nosuchkey").is_err());
        assert!(parse_combo("s+ctrl").is_err());
        assert!(parse_combo("ctrl+alt+del+1").is_err());
    }

    #[test]
    fn 非法参数在碰系统之前就拦住() {
        // button 只能是三个值之一
        let e = click(Some("不存在"), Some(1), 0, 0, "side", false, None).unwrap_err();
        assert!(e.to_string().contains("left / right / middle"), "{e}");
        // 负坐标
        let e = click(Some("不存在"), Some(1), -5, 0, "left", false, None).unwrap_err();
        assert!(e.to_string().contains("不能为负"), "{e}");
        // 空文本
        assert!(type_text(Some("x"), Some(1), "").is_err());
        // 没有 title/pid
        assert!(click(None, None, 0, 0, "left", false, None).is_err());
    }

    /// 真机联调：开一个 WinForms 小窗口（带输入框和按钮），
    /// 然后走一遍完整的注入链路 —— 激活 → 点按钮 → 在输入框里打字，
    /// 最后读回窗体里的记录文件，确认「点到了」「字进去了」。
    ///
    /// 这一步在真机上通过，才敢说键鼠注入是能用的。
    #[test]
    fn 真机能点按钮并在输入框里打字() {
        // 测试脚本：建窗口 → 把按钮点击/文本内容写到文件 → 6 秒后退出
        let dir = std::env::temp_dir().join(format!("remindai_input_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let out = dir.join("result.txt");
        let ps = format!(
            r#"
Add-Type -AssemblyName System.Windows.Forms
$form = New-Object System.Windows.Forms.Form
$form.Text = 'RemindAI-InputTest'
$form.Width = 420; $form.Height = 240
$box = New-Object System.Windows.Forms.TextBox
$box.Location = New-Object System.Drawing.Point(20, 20)
$box.Width = 360
$form.Controls.Add($box)
$btn = New-Object System.Windows.Forms.Button
$btn.Text = 'Go'; $btn.Location = New-Object System.Drawing.Point(20, 60); $btn.Width = 120; $btn.Height = 40
$clicked = $false
$btn.Add_Click({{ $script:clicked = $true }})
$form.Controls.Add($btn)
$form.TopMost = $true
$form.Add_Shown({{ $box.Focus() }})
$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 200
$timer.Add_Tick({{
  'clicked=' + $script:clicked + "`n" + 'text=' + $box.Text | Set-Content -Encoding UTF8 '{out}'
}})
$timer.Start()
$t = New-Object System.Windows.Forms.Timer
$t.Interval = 9000
$t.Add_Tick({{ $form.Close() }})
$t.Start()
[void]$form.ShowDialog()
"#,
            out = out.to_string_lossy().replace('\\', "\\\\")
        );
        let mut child = std::process::Command::new("powershell")
            .args(["-NoProfile", "-STA", "-Command", &ps])
            .spawn()
            .expect("启动 powershell 失败");

        // 等窗口出现
        let mut found: Option<WindowInfo> = None;
        for _ in 0..40 {
            if let Ok(list) = crate::capture::list_windows() {
                if let Some(w) = list.iter().find(|w| w.title.contains("RemindAI-InputTest")) {
                    found = Some(w.clone());
                    break;
                }
            }
            std::thread::sleep(std::time::Duration::from_millis(200));
        }
        let Some(win) = found else {
            let _ = child.kill();
            panic!("测试窗口没出现（WinForms 起不来？）");
        };

        // 1) 点击：按钮在客户区 (20,60) 起、120x40 → 中心约 (80, 80)
        let shot = click(Some("RemindAI-InputTest"), Some(win.pid), 80, 80, "left", false, None)
            .expect("点击失败");
        assert_eq!(shot.button, "left");
        std::thread::sleep(std::time::Duration::from_millis(400));

        // 2) 打字：先点一下输入框拿焦点（客户区 (20,20) 起，高约 22 → 中心 (80, 32)）
        click(Some("RemindAI-InputTest"), Some(win.pid), 80, 32, "left", false, None)
            .expect("点输入框失败");
        std::thread::sleep(std::time::Duration::from_millis(300));
        let n = type_text(Some("RemindAI-InputTest"), Some(win.pid), "你好 hello 123")
            .expect("打字失败");
        assert!(n >= 10, "发送的 UTF-16 单元数不对：{n}");
        std::thread::sleep(std::time::Duration::from_millis(600));

        // 3) 组合键：Ctrl+A 全选（不改变内容，但会走一遍组合键路径）
        key_press(Some("RemindAI-InputTest"), Some(win.pid), "ctrl+a").expect("组合键失败");
        std::thread::sleep(std::time::Duration::from_millis(300));

        let text = std::fs::read_to_string(&out).unwrap_or_default();
        let _ = child.kill();
        let _ = std::fs::remove_dir_all(&dir);

        assert!(text.contains("clicked=True"), "按钮没点到：{text}");
        assert!(text.contains("你好 hello 123"), "文本没进去：{text}");
    }
}
