// 结构化日志：写进 SQLite，日志页按天查看，实时跟进。
//
// 和 core/debug.ts 的分工：
//   dbg()  —— 调试流水，进控制台（开调试模式时）+ 日志表
//   log()  —— 有语义的业务事件（启动、连接、任务开始/结束），一律进日志表
//
// 两者都走 log_event / debug_log，失败一律吞掉：记日志本身不能影响主流程。

import { call } from '@/ui/api';

export type LogLevel = 'info' | 'warn' | 'error' | 'debug';

export function log(level: LogLevel, scope: string, message: string): void {
  void call<boolean>('log_event', { level, scope, message }).catch(() => undefined);
}

export const logInfo = (scope: string, message: string) => log('info', scope, message);
export const logError = (scope: string, message: string) => log('error', scope, message);
