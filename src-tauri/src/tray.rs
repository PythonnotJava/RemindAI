//! 系统托盘。
//!
//! 菜单里除了显示/隐藏/退出，还有两个**复选**：
//! 对外 API 服务、在线服务。用户不用打开主窗口就能看到它们是否在跑。
//!
//! 勾选状态由前端同步（`tray_set_checks`），因为服务配置归前端管；
//! 点击只发事件，实际启停仍由前端执行 —— 这里不持有业务逻辑。

use std::sync::Mutex;
use tauri::menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::TrayIconBuilder;
use tauri::{AppHandle, Emitter, Manager};

/// 托盘菜单里需要改勾选状态的两项
pub struct TrayState {
    pub api_item: Mutex<Option<CheckMenuItem<tauri::Wry>>>,
    pub online_item: Mutex<Option<CheckMenuItem<tauri::Wry>>>,
}

impl Default for TrayState {
    fn default() -> Self {
        Self::new()
    }
}

impl TrayState {
    pub fn new() -> Self {
        Self {
            api_item: Mutex::new(None),
            online_item: Mutex::new(None),
        }
    }
}

pub fn setup(app: &AppHandle) -> tauri::Result<()> {
    let show = MenuItem::with_id(app, "show", "显示主窗口", true, None::<&str>)?;
    let hide = MenuItem::with_id(app, "hide", "隐藏到托盘", true, None::<&str>)?;
    let sep1 = PredefinedMenuItem::separator(app)?;

    let api_item = CheckMenuItem::with_id(
        app,
        "toggle_api",
        "对外 API 服务",
        true,
        false,
        None::<&str>,
    )?;
    let online_item = CheckMenuItem::with_id(
        app,
        "toggle_online",
        "在线服务",
        true,
        false,
        None::<&str>,
    )?;
    let sep2 = PredefinedMenuItem::separator(app)?;
    let quit = MenuItem::with_id(app, "quit", "退出 RemindAI", true, None::<&str>)?;

    let menu = Menu::with_items(
        app,
        &[&show, &hide, &sep1, &api_item, &online_item, &sep2, &quit],
    )?;

    // 存起来，供 tray_set_checks 更新
    if let Some(state) = app.try_state::<TrayState>() {
        *state.api_item.lock().unwrap() = Some(api_item.clone());
        *state.online_item.lock().unwrap() = Some(online_item.clone());
    }

    let mut builder = TrayIconBuilder::with_id("main-tray")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .tooltip("RemindAI");

    if let Ok(icon) = tauri::image::Image::from_bytes(include_bytes!("../icons/tray.ico")) {
        builder = builder.icon(icon);
    } else if let Some(icon) = app.default_window_icon() {
        builder = builder.icon(icon.clone());
    }

    builder
        .on_menu_event(|app, event| match event.id().as_ref() {
            "show" => {
                if let Some(w) = app.get_webview_window("main") {
                    let _ = w.show();
                    let _ = w.unminimize();
                    let _ = w.set_focus();
                }
            }
            "hide" => {
                if let Some(w) = app.get_webview_window("main") {
                    let _ = w.hide();
                }
            }
            other @ ("toggle_api" | "toggle_online") => {
                // 实际启停交给前端：服务配置在它手里。
                // 必须带上 id，否则前端不知道用户点的是哪一个。
                let _ = app.emit("tray://action", other.to_string());
            }
            "quit" => {
                // 和前端「退出」走同一条清理路径，避免留下孤儿 MCP 进程
                crate::shutdown_resources(app);
                app.exit(0);
            }
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let tauri::tray::TrayIconEvent::Click {
                button: tauri::tray::MouseButton::Left,
                button_state: tauri::tray::MouseButtonState::Up,
                ..
            } = event
            {
                let app = tray.app_handle();
                if let Some(w) = app.get_webview_window("main") {
                    let _ = w.show();
                    let _ = w.unminimize();
                    let _ = w.set_focus();
                }
            }
        })
        .build(app)?;

    Ok(())
}

/// 前端同步服务的运行状态到托盘勾选
#[tauri::command]
pub fn tray_set_checks(app: AppHandle, api: bool, online: bool) -> Result<bool, String> {
    let state = app
        .try_state::<TrayState>()
        .ok_or_else(|| "托盘状态未初始化".to_string())?;
    if let Some(item) = state.api_item.lock().unwrap().as_ref() {
        let _ = item.set_checked(api);
    }
    if let Some(item) = state.online_item.lock().unwrap().as_ref() {
        let _ = item.set_checked(online);
    }
    Ok(true)
}
