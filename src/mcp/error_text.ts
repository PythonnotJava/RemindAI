// MCP 报错的"人话"翻译。
//
// 真实报错长这样：
//   MCP 服务返回 HTTP 401：{"request_id":"…","code":"InvalidApiKey",…}
//   MCP 服务返回 HTTP 404：Not Found
//   spawn amap-maps: program not found
// 用户需要知道的是"Key 不对 / 地址错了 / 命令没装 / 超时"，而不是原始 JSON。

export type McpErrorKind = 'auth' | 'notfound' | 'network' | 'timeout' | 'spawn' | 'protocol' | 'other';

export interface McpErrorInfo {
  kind: McpErrorKind;
  /** 剥掉外壳后剩下的原文，给"详情"看 */
  detail: string;
}

export function describeMcpError(raw: string): McpErrorInfo {
  const detail = (raw ?? '').trim();
  const s = detail.toLowerCase();

  if (/invalidapikey|invalid api key|401|403|unauthorized|forbidden|认证|无权限/.test(s)) {
    return { kind: 'auth', detail };
  }
  // 先判"命令没装"：它本身也带 not found，先让 notfound 匹配就永远分流不到这里
  if (/program not found|enoent|no such file|cannot find|不是内部或外部命令|系统找不到/.test(s)) {
    return { kind: 'spawn', detail };
  }
  if (/\b404\b|endpoint not found|接口不存在|not found/.test(s)) {
    return { kind: 'notfound', detail };
  }
  if (/timeout|timed out|etimedout|超时/.test(s)) {
    return { kind: 'timeout', detail };
  }
  if (/econnrefused|connection refused|dns|enotfound|tls|socket|连接被拒绝|无法连接/.test(s)) {
    return { kind: 'network', detail };
  }
  if (/json|parse|protocol|initialize|握手|无法解析/.test(s)) {
    return { kind: 'protocol', detail };
  }
  return { kind: 'other', detail };
}
