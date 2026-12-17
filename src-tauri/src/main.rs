// Windows 下隐藏控制台窗口（release 构建时生效）
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    remindai_v2_lib::run()
}
