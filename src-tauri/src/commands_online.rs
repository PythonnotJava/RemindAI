//! 在线访问的命令。

use crate::commands_memory::{err, ok, Env};
use crate::online::{OnlineConfig, OnlinePush, OnlineServer, OnlineStatus};
use std::sync::Mutex;
use tauri::{AppHandle, State};

pub struct OnlineState(pub Mutex<OnlineServer>);

#[tauri::command]
pub fn online_start(
    state: State<'_, OnlineState>,
    app_state: State<'_, crate::AppState>,
    app: AppHandle,
    config: OnlineConfig,
) -> Env<OnlineStatus> {
    // 沙盒目录与模型卡路径都从数据根推导，不让前端传 ——
    // 少一个前端传错就白屏的机会，也避免页面能左右沙盒位置。
    let root = crate::root_of(&app_state);
    let sandbox_root = root.join("online-visitors");
    let cards_path = root.join("model_cards.json");

    let mut srv = match state.0.lock() {
        Ok(g) => g,
        Err(e) => return err(format!("状态锁中毒：{e}")),
    };
    let result = srv.start(config, Some(app.clone()), sandbox_root, Some(cards_path));
    drop(srv);
    crate::emit_server_changed(&app);
    match result {
        Ok(v) => ok(v),
        Err(e) => err(e),
    }
}

#[tauri::command]
pub fn online_stop(state: State<'_, OnlineState>, app: AppHandle) -> Env<OnlineStatus> {
    let mut srv = match state.0.lock() {
        Ok(g) => g,
        Err(e) => return err(format!("状态锁中毒：{e}")),
    };
    srv.stop();
    let st = srv.status();
    drop(srv);
    crate::emit_server_changed(&app);
    ok(st)
}

#[tauri::command]
pub fn online_status(state: State<'_, OnlineState>) -> Env<OnlineStatus> {
    let srv = match state.0.lock() {
        Ok(g) => g,
        Err(e) => return err(format!("状态锁中毒：{e}")),
    };
    ok(srv.status())
}

/// 前端把 Agent 产生的事件回推给在线服务。
#[tauri::command]
pub fn online_push(
    state: State<'_, OnlineState>,
    request_id: String,
    event: OnlinePush,
) -> Env<bool> {
    let srv = match state.0.lock() {
        Ok(g) => g,
        Err(e) => return err(format!("状态锁中毒：{e}")),
    };
    ok(srv.push(&request_id, event))
}
