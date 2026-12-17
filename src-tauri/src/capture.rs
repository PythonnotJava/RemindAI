//! 区域截图。
//!
//! V1 用 Flutter 的 RepaintBoundary——那只能截应用自己的窗口内容，
//! 截不到桌面上的其他程序。V2 用系统级抓屏（xcap），能力更接近真实截图工具。
//!
//! 分工：
//! - Rust：抓整个屏幕 → PNG → base64 交给前端
//! - 前端：全屏展示 + 拖选区域 + 标注（画笔/矩形/箭头/文字）+ 保存
//!
//! 为什么把标注放前端：Canvas 2D 画这些东西是最直接的，
//! 在 Rust 里重画一遍没有收益。

use base64::Engine;
use serde::Serialize;

#[derive(Serialize, Debug)]
pub struct ScreenCapture {
    /// PNG 的 base64（不含 data: 前缀）
    pub png_base64: String,
    pub width: u32,
    pub height: u32,
    /// 缩放比例（高分屏下 width 是物理像素，逻辑尺寸要除以它）
    pub scale_factor: f32,
}

#[derive(Debug, thiserror::Error)]
pub enum CaptureError {
    #[error("没有找到可用的显示器")]
    NoMonitor,
    #[error("抓屏失败：{0}")]
    Capture(String),
    #[error("编码失败：{0}")]
    Encode(String),
}

impl Serialize for CaptureError {
    fn serialize<S: serde::Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        s.serialize_str(&self.to_string())
    }
}

#[derive(Serialize, Debug)]
pub struct MonitorInfo {
    pub index: usize,
    pub name: String,
    pub width: u32,
    pub height: u32,
    /// 该显示器在虚拟桌面中的左上角坐标（拼图用）
    pub x: i32,
    pub y: i32,
    pub scale_factor: f32,
    pub is_primary: bool,
}

/// 列出所有显示器。
pub fn list_monitors() -> Result<Vec<MonitorInfo>, CaptureError> {
    let monitors = xcap::Monitor::all().map_err(|e| CaptureError::Capture(e.to_string()))?;
    let mut out = Vec::new();
    for (i, m) in monitors.iter().enumerate() {
        out.push(MonitorInfo {
            index: i,
            name: m.name().unwrap_or_else(|_| format!("显示器 {i}")),
            width: m.width().unwrap_or(0),
            height: m.height().unwrap_or(0),
            x: m.x().unwrap_or(0),
            y: m.y().unwrap_or(0),
            scale_factor: m.scale_factor().unwrap_or(1.0),
            is_primary: m.is_primary().unwrap_or(false),
        });
    }
    Ok(out)
}

/// 抓指定显示器；index 为 None 时抓主屏。
pub fn capture_monitor(index: Option<usize>) -> Result<ScreenCapture, CaptureError> {
    let monitors = xcap::Monitor::all().map_err(|e| CaptureError::Capture(e.to_string()))?;
    if monitors.is_empty() {
        return Err(CaptureError::NoMonitor);
    }

    let monitor = match index {
        Some(i) if i < monitors.len() => monitors
            .into_iter()
            .nth(i)
            .ok_or(CaptureError::NoMonitor)?,
        _ => monitors
            .into_iter()
            .find(|m| m.is_primary().unwrap_or(false))
            .or_else(|| xcap::Monitor::all().ok().and_then(|v| v.into_iter().next()))
            .ok_or(CaptureError::NoMonitor)?,
    };

    let scale = monitor.scale_factor().unwrap_or(1.0);
    let image = monitor
        .capture_image()
        .map_err(|e| CaptureError::Capture(e.to_string()))?;

    let width = image.width();
    let height = image.height();

    let mut buf: Vec<u8> = Vec::new();
    {
        use image::ImageEncoder;
        let encoder = image::codecs::png::PngEncoder::new(&mut buf);
        encoder
            .write_image(
                image.as_raw(),
                width,
                height,
                image::ExtendedColorType::Rgba8,
            )
            .map_err(|e| CaptureError::Encode(e.to_string()))?;
    }

    let b64 = base64::engine::general_purpose::STANDARD.encode(&buf);

    Ok(ScreenCapture {
        png_base64: b64,
        width,
        height,
        scale_factor: scale,
    })
}

/// 把从屏幕抓到的图按区域裁切，再编码成 PNG base64。
///
/// 前端也会做裁切（用 canvas），但保存时走这条路径可以保证
/// 拿到的是原始分辨率的图，不受前端 canvas 缩放影响。
/// 目前只有测试在用它（前端自己的 canvas 裁剪已经够用），先留着：
/// 将来要在保存路径上做原始分辨率裁剪时不用重写。
#[allow(dead_code)]
pub fn crop_png_base64(
    png_base64: &str,
    x: u32,
    y: u32,
    w: u32,
    h: u32,
) -> Result<ScreenCapture, CaptureError> {
    let raw = base64::engine::general_purpose::STANDARD
        .decode(png_base64)
        .map_err(|e| CaptureError::Encode(format!("base64 解码失败：{e}")))?;

    let img = image::load_from_memory(&raw)
        .map_err(|e| CaptureError::Encode(format!("PNG 解析失败：{e}")))?;

    let (iw, ih) = (img.width(), img.height());
    let cw = w.min(iw.saturating_sub(x)).max(1);
    let ch = h.min(ih.saturating_sub(y)).max(1);

    let cropped = img.crop_imm(x.min(iw.saturating_sub(1)), y.min(ih.saturating_sub(1)), cw, ch);
    let rgba = cropped.to_rgba8();

    let mut buf: Vec<u8> = Vec::new();
    {
        use image::ImageEncoder;
        let encoder = image::codecs::png::PngEncoder::new(&mut buf);
        encoder
            .write_image(rgba.as_raw(), cw, ch, image::ExtendedColorType::Rgba8)
            .map_err(|e| CaptureError::Encode(e.to_string()))?;
    }

    Ok(ScreenCapture {
        png_base64: base64::engine::general_purpose::STANDARD.encode(&buf),
        width: cw,
        height: ch,
        scale_factor: 1.0,
    })
}

/// 把 base64 PNG 写到文件
pub fn save_png_base64(png_base64: &str, out_path: &str) -> Result<u64, CaptureError> {
    let raw = base64::engine::general_purpose::STANDARD
        .decode(png_base64)
        .map_err(|e| CaptureError::Encode(format!("base64 解码失败：{e}")))?;

    if let Some(parent) = std::path::Path::new(out_path).parent() {
        if !parent.as_os_str().is_empty() {
            std::fs::create_dir_all(parent)
                .map_err(|e| CaptureError::Encode(e.to_string()))?;
        }
    }

    std::fs::write(out_path, &raw).map_err(|e| CaptureError::Encode(e.to_string()))?;
    Ok(raw.len() as u64)
}

// ───────────────────── 窗口级抓取（给 Agent 自测用） ─────────────────────
//
// 上面的 monitor 抓的是整个屏幕，是给「区域截图」功能用的；
// 这里抓的是**单个窗口** —— Agent 写完一个桌面程序之后，要能自己看出它长什么样：
// 有没有白屏、是不是报错页、布局有没有崩。没有这个能力，Agent 只能"猜"。

/// 一个可见窗口。
#[derive(Serialize, Debug, Clone)]
pub struct WindowInfo {
    pub id: u32,
    pub pid: u32,
    pub title: String,
    pub app_name: String,
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
    pub minimized: bool,
    pub focused: bool,
}

/// 列出所有窗口（含最小化的，`minimized` 标记出来）。
///
/// 排序：点亮的在前，其余按面积从大到小 —— Agent 想找"刚启动的那个主窗口"时，
/// 这个顺序基本就是它需要的顺序。
pub fn list_windows() -> Result<Vec<WindowInfo>, CaptureError> {
    let windows = xcap::Window::all().map_err(|e| CaptureError::Capture(e.to_string()))?;
    let mut out: Vec<WindowInfo> = windows
        .iter()
        .map(|w| WindowInfo {
            id: w.id().unwrap_or(0),
            pid: w.pid().unwrap_or(0),
            title: w.title().unwrap_or_default(),
            app_name: w.app_name().unwrap_or_default(),
            x: w.x().unwrap_or(0),
            y: w.y().unwrap_or(0),
            width: w.width().unwrap_or(0),
            height: w.height().unwrap_or(0),
            minimized: w.is_minimized().unwrap_or(false),
            focused: w.is_focused().unwrap_or(false),
        })
        // 没标题又没进程名的基本是系统隐形窗口，列出来只是噪音
        .filter(|w| !w.title.trim().is_empty() || !w.app_name.trim().is_empty())
        .collect();
    out.sort_by(|a, b| {
        b.focused
            .cmp(&a.focused)
            .then_with(|| (b.width as u64 * b.height as u64).cmp(&(a.width as u64 * a.height as u64)))
    });
    Ok(out)
}

/// 一次窗口抓取的结果。
#[derive(Serialize, Debug)]
pub struct WindowShot {
    /// 抓到的那个窗口（Agent 需要确认自己抓对了）
    pub window: WindowInfo,
    /// 按条件命中的窗口数量：>1 说明条件太宽，抓的未必是想要的那个
    pub matches: usize,
    pub width: u32,
    pub height: u32,
    /// 落盘后的绝对路径
    pub path: String,
    pub bytes: u64,
    /// 抓到的是一张纯色图（全黑/全白）——多半是窗口内容没渲染出来，
    /// 例如全屏独占、硬件加速直绘、或刚启动还没画第一帧
    pub flat: bool,
}

/// 抓到的图是不是"一片纯色"。
///
/// 抽样比全量便宜（大图几百万像素），够判断了：如果抽样到的颜色不超过 2 种，
/// 这张图对「看界面」这件事没有信息量，应该当成「没抓到内容」来提示。
pub fn is_flat_image(image: &image::RgbaImage) -> bool {
    let (w, h) = (image.width(), image.height());
    if w == 0 || h == 0 {
        return true;
    }
    let step_x = (w / 40).max(1);
    let step_y = (h / 40).max(1);
    let mut first: Option<[u8; 3]> = None;
    let mut colors = 0usize;
    let mut y = 0;
    while y < h {
        let mut x = 0;
        while x < w {
            let p = image.get_pixel(x, y);
            let rgb = [p[0], p[1], p[2]];
            match first {
                None => {
                    first = Some(rgb);
                    colors = 1;
                }
                Some(f) => {
                    // 给一点容差：压缩/渐变背景下同色系的细微差别不算"有内容"
                    let near = (f[0] as i32 - rgb[0] as i32).abs() <= 4
                        && (f[1] as i32 - rgb[1] as i32).abs() <= 4
                        && (f[2] as i32 - rgb[2] as i32).abs() <= 4;
                    if !near {
                        colors += 1;
                        if colors > 2 {
                            return false;
                        }
                    }
                }
            }
            x += step_x;
        }
        y += step_y;
    }
    colors <= 2
}

fn encode_png(image: &image::RgbaImage) -> Result<Vec<u8>, CaptureError> {
    let mut buf: Vec<u8> = Vec::new();
    use image::ImageEncoder;
    let encoder = image::codecs::png::PngEncoder::new(&mut buf);
    encoder
        .write_image(
            image.as_raw(),
            image.width(),
            image.height(),
            image::ExtendedColorType::Rgba8,
        )
        .map_err(|e| CaptureError::Encode(e.to_string()))?;
    Ok(buf)
}

/// 按 `title` 子串（不区分大小写）和/或 `pid` 选窗口并抓图存盘。
///
/// 选择规则：pid 优先（最准）；给了 title 就按子串匹配，多个命中时优先
/// 「没最小化 + 面积最大」的那个，并把命中数一起返回，让调用方知道条件是否太宽。
pub fn capture_window_to_file(
    title: Option<&str>,
    pid: Option<u32>,
    out_path: &str,
) -> Result<WindowShot, CaptureError> {
    let (matches, info, win) = pick_window(title, pid)?;

    // 最小化的窗口抓不了。
    //
    // Windows 会把最小化窗口缩成一个 160x28 的占位矩形，xcap 的 PrintWindow
    // 拿到的就是这一小块（不是黑图，是一张看着像界面的废图）。不提前拦住的话，
    // 模型会把废图当成"界面就是这样"，得出完全错误的结论。
    if info.minimized {
        return Err(CaptureError::Capture(format!(
            "窗口「{}」(pid {}) 处于最小化状态，抓不到内容。先还原它（window_restore），或改用 screen_capture",
            info.title, info.pid
        )));
    }

    let image = win
        .capture_image()
        .map_err(|e| CaptureError::Capture(e.to_string()))?;
    let png = encode_png(&image)?;

    let path = std::path::Path::new(out_path);
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            std::fs::create_dir_all(parent).map_err(|e| CaptureError::Encode(e.to_string()))?;
        }
    }
    std::fs::write(path, &png).map_err(|e| CaptureError::Encode(e.to_string()))?;

    Ok(WindowShot {
        width: image.width(),
        height: image.height(),
        path: out_path.to_string(),
        bytes: png.len() as u64,
        flat: is_flat_image(&image),
        matches,
        window: info,
    })
}

/// 按条件挑窗口：pid 最准；否则按 title 子串（同时匹配标题与进程名）。
/// 多个命中时优先「没最小化 + 面积最大 + 有焦点」的那个。
pub(crate) fn pick_window(
    title: Option<&str>,
    pid: Option<u32>,
) -> Result<(usize, WindowInfo, xcap::Window), CaptureError> {
    let needle = title.map(|t| t.trim().to_lowercase()).filter(|t| !t.is_empty());
    if pid.is_none() && needle.is_none() {
        return Err(CaptureError::Capture(
            "必须给 title 或 pid 之一（用 window_list 先看看有哪些窗口）".into(),
        ));
    }

    let windows = xcap::Window::all().map_err(|e| CaptureError::Capture(e.to_string()))?;
    let mut picked: Vec<(WindowInfo, xcap::Window)> = Vec::new();
    for w in windows {
        let info = WindowInfo {
            id: w.id().unwrap_or(0),
            pid: w.pid().unwrap_or(0),
            title: w.title().unwrap_or_default(),
            app_name: w.app_name().unwrap_or_default(),
            x: w.x().unwrap_or(0),
            y: w.y().unwrap_or(0),
            width: w.width().unwrap_or(0),
            height: w.height().unwrap_or(0),
            minimized: w.is_minimized().unwrap_or(false),
            focused: w.is_focused().unwrap_or(false),
        };
        if let Some(p) = pid {
            if info.pid != p {
                continue;
            }
        }
        if let Some(n) = &needle {
            let hay = format!("{} {}", info.title, info.app_name).to_lowercase();
            if !hay.contains(n.as_str()) {
                continue;
            }
        }
        picked.push((info, w));
    }

    if picked.is_empty() {
        return Err(CaptureError::Capture(format!(
            "没找到匹配的窗口（title={:?} pid={:?}）",
            title, pid
        )));
    }

    let matches = picked.len();
    // 优先：未最小化 → 面积大 → 有焦点
    picked.sort_by(|a, b| {
        a.0.minimized
            .cmp(&b.0.minimized)
            .then_with(|| {
                (b.0.width as u64 * b.0.height as u64).cmp(&(a.0.width as u64 * a.0.height as u64))
            })
            .then_with(|| b.0.focused.cmp(&a.0.focused))
    });
    let (info, win) = picked.swap_remove(0);
    Ok((matches, info, win))
}

/// 还原一个最小化的窗口（并尽量把它拉到前台）。
///
/// Agent 抓不到最小化窗口时用这个先还原 —— 否则它只能去 `shell_exec` 里
/// 手写 PowerShell + P/Invoke，又慢又容易写错。
pub fn restore_window(title: Option<&str>, pid: Option<u32>) -> Result<WindowInfo, CaptureError> {
    let (_matches, info, win) = pick_window(title, pid)?;
    #[cfg(windows)]
    {
        const SW_RESTORE: i32 = 9;
        let hwnd = win.id().unwrap_or(0) as *mut std::ffi::c_void;
        if hwnd.is_null() {
            return Err(CaptureError::Capture("窗口句柄无效".into()));
        }
        unsafe {
            ShowWindow(hwnd, SW_RESTORE);
            // 系统经常拒绝 SetForegroundWindow，失败不算错（还原本身已经生效）
            let _ = SetForegroundWindow(hwnd);
        }
    }
    #[cfg(not(windows))]
    {
        let _ = &win;
    }
    Ok(info)
}

#[cfg(windows)]
#[link(name = "user32")]
extern "system" {
    fn ShowWindow(hwnd: *mut std::ffi::c_void, n_cmd_show: i32) -> i32;
    fn SetForegroundWindow(hwnd: *mut std::ffi::c_void) -> i32;
}

// 关窗 / 读窗口文字要用的那几个 Win32 API。
#[cfg(windows)]
#[link(name = "user32")]
extern "system" {
    fn PostMessageW(hwnd: *mut std::ffi::c_void, msg: u32, w: usize, l: isize) -> i32;
    fn IsWindow(hwnd: *mut std::ffi::c_void) -> i32;
    fn GetWindowTextW(hwnd: *mut std::ffi::c_void, buf: *mut u16, max: i32) -> i32;
    fn EnumChildWindows(
        hwnd: *mut std::ffi::c_void,
        cb: Option<unsafe extern "system" fn(*mut std::ffi::c_void, isize) -> i32>,
        lparam: isize,
    ) -> i32;
}

/// 关掉一个窗口之后交给 Agent 的结果。
#[derive(Serialize, Debug)]
pub struct CloseOutcome {
    pub window: WindowInfo,
    /// 命中多少窗口（>1 说明条件太宽，关的未必是它想关的那个）
    pub matches: usize,
    /// 窗口是不是真的消失了
    pub closed: bool,
    pub waited_ms: u64,
    /// 没关掉时给下一步的提示
    pub hint: Option<String>,
}

/// 关掉一个窗口：发 WM_CLOSE（等于点了右上角的 X —— 是"请求关闭"，不是杀进程）。
///
/// 为什么不用 key_press("alt+f4")：那要先激活窗口、要抢焦点、还可能被
/// 「用户此刻按着修饰键就放弃注入」的保护挡掉；WM_CLOSE 不需要前台，
/// 对报错弹窗最省事，也不会误伤别的窗口（只发给选中的那个 hwnd）。
/// 应用可以拦下 WM_CLOSE（比如弹「是否保存」），所以这里等一会儿再看它在不在，
/// 没关掉就如实报「没关掉」并给出下一步建议。
pub fn close_window(title: Option<&str>, pid: Option<u32>) -> Result<CloseOutcome, CaptureError> {
    let (matches, info, win) = pick_window(title, pid)?;
    #[cfg(windows)]
    {
        const WM_CLOSE: u32 = 0x0010;
        let hwnd = win.id().unwrap_or(0) as *mut std::ffi::c_void;
        if hwnd.is_null() {
            return Err(CaptureError::Capture("窗口句柄无效".into()));
        }
        let posted = unsafe { PostMessageW(hwnd, WM_CLOSE, 0, 0) };
        if posted == 0 {
            return Err(CaptureError::Capture(format!(
                "发送 WM_CLOSE 失败：窗口「{}」(pid {}) 可能属于更高权限的进程（以管理员身份运行的窗口，普通权限关不掉）",
                info.title, info.pid
            )));
        }
        let start = std::time::Instant::now();
        let mut closed = false;
        while start.elapsed().as_millis() < 1500 {
            if unsafe { IsWindow(hwnd) } == 0 {
                closed = true;
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(50));
        }
        let waited_ms = start.elapsed().as_millis() as u64;
        let hint = if closed {
            None
        } else {
            Some(
                "发了 WM_CLOSE 但窗口还在：可能它在等确认（先 window_text / window_capture 看它在问什么，再 key_press enter 或 esc），或者被更高权限的进程拦住了"
                    .to_string(),
            )
        };
        return Ok(CloseOutcome {
            window: info,
            matches,
            closed,
            waited_ms,
            hint,
        });
    }
    #[cfg(not(windows))]
    {
        let _ = &win;
        Err(CaptureError::Capture("当前平台暂不支持关闭窗口".into()))
    }
}

/// `window_text` 的结果。
#[derive(Serialize, Debug)]
pub struct WindowTextOut {
    pub window: WindowInfo,
    pub matches: usize,
    /// 窗口自己的标题
    pub title: String,
    /// 子控件个数（EnumChildWindows 数出来的）
    pub children: usize,
    /// 读到的文字：窗口标题 + 各子控件文本（MessageBox 的正文就是一个 STATIC 控件）
    pub texts: Vec<String>,
}

#[cfg(windows)]
fn read_window_text(hwnd: *mut std::ffi::c_void) -> Option<String> {
    let mut buf = [0u16; 1024];
    let n = unsafe { GetWindowTextW(hwnd, buf.as_mut_ptr(), buf.len() as i32) };
    if n <= 0 {
        return None;
    }
    let s = String::from_utf16_lossy(&buf[..n as usize])
        .trim()
        .to_string();
    if s.is_empty() {
        None
    } else {
        Some(s)
    }
}

#[cfg(windows)]
struct TextCollect {
    count: usize,
    texts: Vec<String>,
}

#[cfg(windows)]
unsafe extern "system" fn enum_child_text(hwnd: *mut std::ffi::c_void, lparam: isize) -> i32 {
    unsafe {
        let acc = &mut *(lparam as *mut TextCollect);
        acc.count += 1;
        if acc.texts.len() < 60 {
            if let Some(t) = read_window_text(hwnd) {
                if t.chars().count() <= 400 && !acc.texts.iter().any(|x| x == &t) {
                    acc.texts.push(t);
                }
            }
        }
    }
    1
}

/// 读一个窗口里的文字（给「弹窗到底报的什么错」用）。
///
/// 为什么需要它：window_capture 出来的图是给**用户**看的卡片，模型拿不到像素
/// （除非模型支持图片）。而错误弹窗里最关键的就是那行文字（「应用程序错误 0xc000007b」）。
/// 这里用 GetWindowText 挨个读子控件 —— 标准 MessageBox 的正文和按钮文字都是子控件。
/// 自绘 UI / Chromium 内部文本读不到，那就返回空数组，由调用方如实说明。
pub fn window_text(title: Option<&str>, pid: Option<u32>) -> Result<WindowTextOut, CaptureError> {
    let (matches, info, win) = pick_window(title, pid)?;
    #[cfg(windows)]
    {
        let hwnd = win.id().unwrap_or(0) as *mut std::ffi::c_void;
        if hwnd.is_null() {
            return Err(CaptureError::Capture("窗口句柄无效".into()));
        }
        let mut acc = TextCollect {
            count: 0,
            texts: Vec::new(),
        };
        let own = read_window_text(hwnd).unwrap_or_default();
        if own.is_empty() {
            acc.texts.push(info.title.clone());
        } else {
            acc.texts.push(own);
        }
        unsafe {
            EnumChildWindows(hwnd, Some(enum_child_text), &mut acc as *mut TextCollect as isize);
        }
        return Ok(WindowTextOut {
            window: info,
            matches,
            title: win.title().unwrap_or_default(),
            children: acc.count,
            texts: acc.texts,
        });
    }
    #[cfg(not(windows))]
    {
        let _ = &win;
        Err(CaptureError::Capture("当前平台暂不支持读取窗口文字".into()))
    }
}

/// 抓整屏并直接落盘（不经 base64，省一次大字符串过桥）。
pub fn capture_screen_to_file(
    monitor_index: Option<usize>,
    out_path: &str,
) -> Result<WindowShot, CaptureError> {
    let shot = capture_monitor(monitor_index)?;
    let raw = base64::engine::general_purpose::STANDARD
        .decode(&shot.png_base64)
        .map_err(|e| CaptureError::Encode(format!("base64 解码失败：{e}")))?;
    if let Some(parent) = std::path::Path::new(out_path).parent() {
        if !parent.as_os_str().is_empty() {
            std::fs::create_dir_all(parent).map_err(|e| CaptureError::Encode(e.to_string()))?;
        }
    }
    std::fs::write(out_path, &raw).map_err(|e| CaptureError::Encode(e.to_string()))?;
    Ok(WindowShot {
        window: WindowInfo {
            id: 0,
            pid: 0,
            title: format!("显示器 {}", monitor_index.map(|i| i.to_string()).unwrap_or_else(|| "主屏".into())),
            app_name: String::new(),
            x: 0,
            y: 0,
            width: shot.width,
            height: shot.height,
            minimized: false,
            focused: false,
        },
        matches: 1,
        width: shot.width,
        height: shot.height,
        path: out_path.to_string(),
        bytes: raw.len() as u64,
        // 整屏抓取不判纯色：桌面本来就是用户要看的，纯不纯由模型自己判断
        flat: false,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn crop_then_save_roundtrip() {
        // 造一张 10x10 的纯色 PNG，裁 4x4 再存盘
        use image::ImageEncoder;
        let mut buf: Vec<u8> = Vec::new();
        {
            let rgba = image::RgbaImage::from_pixel(10, 10, image::Rgba([120, 30, 200, 255]));
            let enc = image::codecs::png::PngEncoder::new(&mut buf);
            enc.write_image(rgba.as_raw(), 10, 10, image::ExtendedColorType::Rgba8)
                .unwrap();
        }
        let b64 = base64::engine::general_purpose::STANDARD.encode(&buf);

        let cropped = crop_png_base64(&b64, 2, 2, 4, 4).unwrap();
        assert_eq!(cropped.width, 4);
        assert_eq!(cropped.height, 4);

        let dir = std::env::temp_dir().join(format!("remindai_shot_{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let out = dir.join("shot.png");
        let n = save_png_base64(&cropped.png_base64, &out.to_string_lossy()).unwrap();
        assert!(n > 0);
        assert!(out.exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn crop_clamps_to_image_bounds() {
        use image::ImageEncoder;
        let mut buf: Vec<u8> = Vec::new();
        {
            let rgba = image::RgbaImage::from_pixel(8, 8, image::Rgba([0, 0, 0, 255]));
            let enc = image::codecs::png::PngEncoder::new(&mut buf);
            enc.write_image(rgba.as_raw(), 8, 8, image::ExtendedColorType::Rgba8)
                .unwrap();
        }
        let b64 = base64::engine::general_purpose::STANDARD.encode(&buf);
        // 请求超出边界的区域，应被夹到图内而不是 panic
        let out = crop_png_base64(&b64, 6, 6, 100, 100).unwrap();
        assert!(out.width <= 8);
        assert!(out.height <= 8);
    }

    #[test]
    fn bad_base64_reports_error() {
        assert!(crop_png_base64("not-base64!!!", 0, 0, 1, 1).is_err());
    }

    /// 真机联调：列出窗口 → 抓其中一个落盘。
    ///
    /// 这是「Agent 能看见自己写的程序」这条链路的底线验证：
    /// 走的是应用里真正会执行的函数（xcap 的窗口 API），不是另写一套。
    #[test]
    fn 真机能列出窗口并抓图落盘() {
        let windows = list_windows().expect("列窗口失败");
        if windows.is_empty() {
            eprintln!("跳过：当前桌面上没有可见窗口");
            return;
        }
        // 优先抓本应用自己的窗口（跑测试时它大概率开着），否则抓最大的那个
        let pick = windows
            .iter()
            .find(|w| w.title.contains("RemindAI") && !w.minimized)
            .or_else(|| windows.iter().find(|w| !w.minimized))
            .cloned();
        let Some(pick) = pick else {
            eprintln!("跳过：当前桌面上的窗口都是最小化的");
            return;
        };

        let dir = std::env::temp_dir().join(format!("remindai_win_{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let out = dir.join("window.png");

        let shot = capture_window_to_file(Some(&pick.title), Some(pick.pid), &out.to_string_lossy())
            .expect("抓窗口失败");
        assert!(shot.width > 0 && shot.height > 0, "抓出来的图尺寸为 0");
        assert!(shot.bytes > 0);
        assert!(out.exists(), "文件没落盘");
        eprintln!(
            "抓到窗口「{}」({}x{}, {} 字节, 命中 {} 个, 纯色={})",
            shot.window.title, shot.width, shot.height, shot.bytes, shot.matches, shot.flat
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn 抓窗口必须给条件() {
        let out = std::env::temp_dir().join("remindai_should_not_exist.png");
        let err = capture_window_to_file(None, None, &out.to_string_lossy()).unwrap_err();
        assert!(err.to_string().contains("title 或 pid"));
    }

    #[test]
    fn 纯色图判定() {
        // 全黑：纯色 → 判为"没内容"
        let black = image::RgbaImage::from_pixel(64, 64, image::Rgba([0, 0, 0, 255]));
        assert!(is_flat_image(&black));
        // 纯白同理
        let white = image::RgbaImage::from_pixel(64, 64, image::Rgba([255, 255, 255, 255]));
        assert!(is_flat_image(&white));
        // 有内容的图（左上角一块异色）→ 不是纯色
        let mut img = image::RgbaImage::from_pixel(64, 64, image::Rgba([240, 240, 240, 255]));
        for x in 0..16 {
            for y in 0..16 {
                img.put_pixel(x, y, image::Rgba([20, 40, 200, 255]));
            }
        }
        assert!(!is_flat_image(&img));
        // 尺寸为 0 的图按"没内容"处理
        assert!(is_flat_image(&image::RgbaImage::new(0, 0)));
    }
}
