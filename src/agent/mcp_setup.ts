// MCP 装配：桌面端和在线访客共用一份。
//
// 之前这段逻辑只写在 ChatPage 里，在线服务那边完全没有 MCP 能力。
// 抄一份过去就会走样（改一边忘一边），所以抽成模块两边都调。

import { call, callForeground } from '@/ui/api';
import { dbg } from '@/core/debug';
import { buildToolNamespace, type McpToolDef } from '@/mcp/client';
import {
  createMcpActivateTool,
  createMcpTools,
  type McpConnectionSnapshot,
} from '@/agent/dynamic_tools';
import type { ToolRegistry } from '@/agent/tools';

export interface McpServerLike {
  id: string;
  name?: string;
}

export interface SetupMcpOptions {
  /** 当前已连接（进程活着）的服务器 id */
  connectedIds: string[];
  /** 用于取展示名 */
  servers: McpServerLike[];
  /** 工具注册进去 */
  registry: ToolRegistry;
  /**
   * 只暴露只读工具。
   *
   * 在线访客没有「点确认」的人，破坏性工具（写文件、删数据、发请求）
   * 一旦注册就等于默认同意执行。所以访客走这个开关时只留
   * annotations.readOnlyHint === true 的工具。
   */
  readOnlyOnly?: boolean;
  /**
   * 本会话已经激活过的服务器（调用方持有，跨消息存活）。
   *
   * 之前 active 是 setupMcp 内部的局部 Set，每条用户消息都重建 ——
   * 于是"激活"只管一轮，用户第二句话又得重新 mcp_activate 一次，
   * 既多一次模型往返，也让激活这件事看起来没生效。
   */
  activeServers?: Set<string>;
  /** 某台服务器刚刚被激活（ChatPage 用它记激活轮次，做闲置超时） */
  onActivate?: (serverId: string) => void;
}

/**
 * 只留下明确声明只读的工具。
 *
 * 协议里 annotations 缺省时的语义是「按最坏情况假设」，
 * 所以没写 readOnlyHint 的一律不放行。
 */
export function filterReadOnlyTools<T extends { annotations?: { readOnlyHint?: boolean } }>(
  tools: T[],
): T[] {
  return tools.filter((t) => t.annotations?.readOnlyHint === true);
}

export interface McpSetupResult {
  conns: McpConnectionSnapshot[];
  /** 供系统提示词使用的紧凑目录 */
  catalog: string;
  /** 暴露名 → { serverId, toolName }，用于反查「这个工具属于哪台服务器」 */
  exposedNames: Map<string, { serverId: string; toolName: string }>;
}

/**
 * 读取所有已连接服务器的工具，注册 `mcp_activate`（按需引入），
 * 返回目录文本。服务器自己在 serverInfo.instructions 里写的说明优先。
 */
export async function setupMcp(opts: SetupMcpOptions): Promise<McpSetupResult> {
  const { connectedIds, servers, registry, readOnlyOnly = false } = opts;
  const active = opts.activeServers ?? new Set<string>();
  const empty: McpSetupResult = { conns: [], catalog: '', exposedNames: new Map() };
  if (connectedIds.length === 0) return empty;

  const loaded: Array<{ id: string; name: string; tools: McpToolDef[]; instructions: string }> = [];

  for (const id of connectedIds) {
    try {
      const raw = await call<McpToolDef[]>('mcp_refresh_tools', { serverId: id });
      const cfg = servers.find((m) => m.id === id);

      // 协议标准字段：服务器自己写的用法说明，比我们从工具名猜准得多
      let instructions = '';
      try {
        const info = await call<{ serverInfo?: { name?: string; instructions?: string } }>(
          'mcp_server_info',
          { serverId: id },
        );
        instructions = info?.serverInfo?.instructions ?? '';
      } catch {
        /* 老服务器可能没有这个字段 */
      }

      let tools = raw ?? [];
      if (readOnlyOnly) {
        tools = filterReadOnlyTools(tools);
      }

      loaded.push({ id, name: cfg?.name ?? id, tools, instructions });
      dbg('mcp', `已连接 ${cfg?.name ?? id}：${tools.length} 个工具`);
    } catch (e) {
      dbg('mcp', `读取 ${id} 的工具失败：${e instanceof Error ? e.message : String(e)}`);
    }
  }

  const usable = loaded.filter((s) => s.tools.length > 0);
  if (usable.length === 0) return empty;

  const builtinNames = new Set(registry.definitions().map((d) => d.name));
  for (const name of ['mcp_activate', 'plugin_test_install', 'mcp_test_install']) builtinNames.add(name);
  for (const server of usable) {
    for (const tool of server.tools) if (tool.name.startsWith('plugin__')) builtinNames.add(tool.name);
  }
  const exposedNames = buildToolNamespace(usable, builtinNames);

  const conns: McpConnectionSnapshot[] = usable.map((sv) => ({
    serverId: sv.id,
    serverName: sv.name,
    tools: sv.tools,
    call: (toolName, args, signal) =>
      callForeground<string>('mcp_call_tool', { serverId: sv.id, toolName, arguments: args }, signal),
  }));

  // 目录只放名字和一句话，避免把全部 schema 塞进上下文
  const lines = usable.map((sv) => {
    const brief = sv.instructions.trim();
    const mark = active.has(sv.id) ? '已激活' : '未激活';
    const head = brief
      ? `${sv.name}（${sv.tools.length} 个工具 · ${mark}）— ${brief.replace(/\s+/g, ' ').slice(0, 200)}`
      : `${sv.name}（${sv.tools.length} 个工具 · ${mark}）`;
    // 已激活的不再重复列工具名（它们已经出现在你的工具列表里了）
    return active.has(sv.id)
      ? `- ${head}`
      : `- ${head}\n  工具：${sv.tools.map((t) => t.name).join(', ')}`;
  });

  const catalog =
    '可用的 MCP 服务器（工具需要显式引入才能调用）：\n' +
    lines.join('\n') +
    '\n如果本轮确实需要它们提供的能力，先调用 mcp_activate 说明用哪台；否则不要为了凑工具而调用。';

  // 本会话已激活过的：这一轮直接把工具注册上，不用模型再喊一次
  for (const sv of usable) {
    if (!active.has(sv.id)) continue;
    const conn = conns.find((c) => c.serverId === sv.id);
    if (conn) {
      for (const t of createMcpTools([conn], exposedNames)) registry.register(t);
    }
  }

  registry.register(
    createMcpActivateTool(
      conns,
      (serverId) => {
        // onActivate can mutate the same Set. Capture activation state first.
        const already = active.has(serverId);
        active.add(serverId);
        opts.onActivate?.(serverId);
        if (already) return;
        const only = conns.filter((c) => c.serverId === serverId);
        for (const t of createMcpTools(only, exposedNames, [serverId])) {
          registry.register(t);
        }
      },
      (serverId) => active.has(serverId),
    ),
  );

  return {
    exposedNames, conns, catalog };
}
