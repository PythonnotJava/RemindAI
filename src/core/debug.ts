// 调试日志。
//
// 只在「调试模式」打开时转发到 Rust 控制台。关着的时候是一次本地判断，
// 不产生 IPC 开销。

import { call } from '@/ui/api';

let enabled = false;

/** 由 App 在设置变化时调用 */
export function setDebugEnabled(v: boolean): void {
  enabled = v;
}

/** 打印一条调试日志 */
export function dbg(scope: string, message: string): void {
  if (!enabled) return;
  void call('debug_log', { msg: `[${scope}] ${message}` }).catch(() => undefined);
}
