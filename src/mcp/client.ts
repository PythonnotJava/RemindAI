// MCP 的工具定义与命名空间规则（TS 侧只剩这些）。
//
// 三种传输（stdio / sse / http）全部在 Rust：这个 WebView2 拿不到外部网络，
// 早先 TS 里用 fetch 直连 sse/http 在真实环境里必然失败。
// 这里只保留「工具长什么样」和「工具名怎么去冲突」。
//
// 命名空间规则（V1 沿用）：不同服务器可能有同名工具，直接暴露会让模型调错
// 服务器。规则是默认用原名，**只有冲突时**才改写 `mcp__<server>__<tool>`。

export type McpTransport = 'stdio' | 'sse' | 'http';

export interface McpServerConfig {
  id: string;
  name: string;
  transport: McpTransport;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  url?: string;
  headers?: Record<string, string>;
  enabled: boolean;
}

/**
 * 工具注解（MCP 规范的 behavioral hints）。
 *
 * 注意：规范里**缺省的语义是悲观的**——没写 destructiveHint 不等于「不破坏」。
 * 所以这里全部可选，取用时必须自带默认值，别假设缺省 = 安全。
 */
export interface McpToolAnnotations {
  title?: string;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

export interface McpToolDef {
  name: string;
  /** 人可读名（协议 title 字段），可能没有 */
  title?: string;
  description: string;
  input_schema: unknown;
  annotations?: McpToolAnnotations;
  /** 服务器握手时给的 instructions（服务器级用途说明） */
  serverInstructions?: string;
}
const NAMESPACE_PREFIX = 'mcp__';

/**
 * 把工具名做命名空间化。
 *
 * @param servers 每台服务器的工具名列表
 * @returns 暴露名 → { serverId, toolName }
 */
export function buildToolNamespace(
  servers: Array<{ id: string; tools: McpToolDef[] }>,
  builtinNames: Set<string>,
): Map<string, { serverId: string; toolName: string }> {
  const routes = new Map<string, { serverId: string; toolName: string }>();

  // 先统计每个工具名出现在几台服务器上
  const count = new Map<string, number>();
  for (const s of servers) {
    for (const t of s.tools) {
      count.set(t.name, (count.get(t.name) ?? 0) + 1);
    }
  }

  for (const s of servers) {
    for (const t of s.tools) {
      const duplicated = (count.get(t.name) ?? 0) > 1;
      const conflictsWithBuiltin = builtinNames.has(t.name);
      const exposed =
        duplicated || conflictsWithBuiltin
          ? `${NAMESPACE_PREFIX}${sanitizeId(s.id)}__${t.name}`
          : t.name;

      // 极端情况：两台服务器的 id 归一后相同，再兜一层
      if (routes.has(exposed)) {
        routes.set(`${NAMESPACE_PREFIX}${sanitizeId(s.id)}__${t.name}_${routes.size}`, {
          serverId: s.id,
          toolName: t.name,
        });
      } else {
        routes.set(exposed, { serverId: s.id, toolName: t.name });
      }
    }
  }

  return routes;
}

function sanitizeId(id: string): string {
  return id.replace(/[^A-Za-z0-9_-]/g, '_');
}
