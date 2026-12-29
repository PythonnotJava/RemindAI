// 把上游抛上来的原始错误，翻译成"人话"。
//
// 为什么要单独做：真实报错长这样 ——
//   请求失败：https://xxx/v1/chat/completions: Connection Failed:
//   tls connection init failed: unexpected end of file
// 用户看到的应该是"连接断了，已重试 3 次，点重试再来一次"，
// 而不是一坨 URL 加英文。分类只做一次，UI 只管按 kind 取文案。

export type LlmErrorKind =
  | 'network'
  | 'interrupted'
  | 'auth'
  | 'rate'
  | 'context'
  | 'timeout'
  | 'server'
  | 'stalled'
  | 'other';

export interface LlmErrorInfo {
  kind: LlmErrorKind;
  /** 去掉噪音前缀后的原始信息，给"详情"用 */
  detail: string;
}

/** 各家的报错前缀五花八门，统一剥掉 URL 和"请求失败"这类壳 */
function stripNoise(message: string): string {
  return message
    .replace(/^请求失败[:：]\s*/, '')
    .replace(/https?:\/\/\S+?:\s*/, '')
    .replace(/^(Error|TypeError):\s*/, '')
    .trim();
}

export function classifyLlmError(raw: string): LlmErrorInfo {
  const detail = stripNoise(raw ?? '');
  const s = detail.toLowerCase();
  if (/没有进展|空回复|stall_retry|已自动重试/.test(detail)) {
    return { kind: 'stalled', detail };
  }
  if (/timeout|timed out|etimedout|deadline|连接超时|网关超时|504/.test(s)) {
    return { kind: 'timeout', detail };
  }
  if (/读取响应失败|close_notify|响应传输中断/.test(s)) return { kind: 'interrupted', detail };


  if (/tls|ssl|certificate|connection (failed|reset|refused|aborted|closed)|econnreset|econnrefused|enotfound|dns|unexpected end of file|socket hang up|failed to fetch|network ?error|网络/.test(s)) {
    return { kind: 'network', detail };
  }
  if (/invalid ?api ?key|unauthorized|invalid_api_key|authentication|401|403|权限|鉴权/.test(s)) {
    return { kind: 'auth', detail };
  }
  if (/rate ?limit|too many requests|429|配额|限流/.test(s)) {
    return { kind: 'rate', detail };
  }
  if (/context (length|window)|maximum context|too many tokens|prompt is too long|上下文/.test(s)) {
    return { kind: 'context', detail };
  }
  if (/\b5\d\d\b|internal server|bad gateway|service unavailable|502|503/.test(s)) {
    return { kind: 'server', detail };
  }
  return { kind: 'other', detail };
}
