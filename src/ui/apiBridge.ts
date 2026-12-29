// API 服务的 Agent 桥（前端侧）。
//
// 数据流：HTTP 客户端 → Rust → `api://chat` 事件 → 这里跑 AgentLoop → `api_push` → Rust → HTTP 响应
//
// 和「在线访问」的区别：在线访问是长连接、逐 token 推给浏览器；
// API 服务是一次请求一次完整响应，所以这里只在最后推一次 Done，
// 但 token 仍然照推（Rust 侧会把它们拼起来，作为 Done 缺失时的兜底）。

import { useEffect, useRef } from 'react';
import { listen } from '@tauri-apps/api/event';
import { invoke } from '@tauri-apps/api/core';
import { useApp } from '@/state/store';
import { backgroundRecovery } from '@/agent/network_recovery';
import { runAgent } from '@/agent/loop';
import {
  compactMessages,
  summarizeWithModel,
  type CompactResult,
} from '@/agent/context';
import { buildDynamicTools } from '@/agent/dynamic_tools';
import { createBuiltinRegistry } from '@/agent/tools';
import { memoryScope } from '@/memory/memory_api';
import { recallMemory } from '@/memory/memory_api';
import type { EmbeddingConfig } from '@/memory/embedding';
import { embeddingConfigFrom } from '@/memory/embedding_card';
import type { WireMessage } from '@/llm/types';
import type { McpConnectionSnapshot } from '@/agent/dynamic_tools';
import type { McpServerPersisted } from '@/core/types';

interface AgentOptions {
  memory_mode: string;
  enable_search: boolean;
  skill_names: string[];
  mcp_server_ids: string[];
}

interface ApiChatRequest {
  request_id: string;
  messages: WireMessage[];
  options: AgentOptions;
}

async function push(requestId: string, event: Record<string, unknown>): Promise<void> {
  try {
    await invoke('api_push', { requestId, event });
  } catch {
    // 客户端可能已断开
  }
}

/** 把客户端发来的消息规整成我们内部的 WireMessage */
function sanitizeMessages(raw: unknown): WireMessage[] {
  if (!Array.isArray(raw)) return [];
  const out: WireMessage[] = [];
  for (const m of raw) {
    if (!m || typeof m !== 'object') continue;
    const rec = m as Record<string, unknown>;
    const role = rec.role;
    if (role !== 'system' && role !== 'user' && role !== 'assistant' && role !== 'tool') continue;
    const content = typeof rec.content === 'string' ? rec.content : JSON.stringify(rec.content ?? '');
    out.push({ role, content } as WireMessage);
  }
  return out;
}

export function useApiBridge(): void {
  const stateRef = useRef(useApp.getState());

  useEffect(() => {
    const unsub = useApp.subscribe((s) => {
      stateRef.current = s;
    });
    return unsub;
  }, []);

  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | null = null;

    void (async () => {
      unlisten = await listen<ApiChatRequest>('api://chat', (ev) => {
        void handle(ev.payload, stateRef.current);
      });
      if (disposed) unlisten?.();
    })();

    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);
}

/** 供 buildDynamicTools 用的 MCP 依赖，附带本次临时连上的 id 便于收尾 */
type McpDeps = {
  connections: McpConnectionSnapshot[];
  exposedNames: Map<string, { serverId: string; toolName: string }>;
  serverIds: string[];
  connectedIds: string[];
};

/** 按 id 列表连接 stdio 型 MCP 服务器 */
async function connectMcp(
  saved: McpServerPersisted[],
  ids: string[],
): Promise<McpDeps | undefined> {
  if (ids.length === 0) return undefined;

  const connections: McpConnectionSnapshot[] = [];
  const exposedNames = new Map<string, { serverId: string; toolName: string }>();
  const connectedIds: string[] = [];

  for (const id of ids) {
    const cfg = saved.find((s) => s.id === id);
    if (!cfg || !cfg.enabled) continue;
    if (cfg.transport !== 'stdio') continue; // 远程传输在桥接里暂不支持

    try {
      const res = await invoke<{
        ok: boolean;
        data: {
          tools: Array<{
            name: string;
            description?: string;
            input_schema?: Record<string, unknown>;
            inputSchema?: Record<string, unknown>;
          }>;
        } | null;
        error: string | null;
      }>('mcp_connect_stdio', { config: cfg });
      if (!res.ok || !res.data) continue;

      connectedIds.push(id);
      connections.push({
        serverId: id,
        serverName: cfg.name || id,
        tools: res.data.tools.map((t) => ({
          name: t.name,
          description: t.description ?? '',
          input_schema: t.input_schema ?? t.inputSchema ?? { type: 'object', properties: {} },
        })),
        call: async (toolName, args) => {
          const r = await invoke<{ ok: boolean; data: string | null; error: string | null }>(
            'mcp_call_tool',
            { serverId: id, toolName, arguments: args },
          );
          if (!r.ok) throw new Error(r.error ?? 'MCP 调用失败');
          return r.data ?? '';
        },
      });
      for (const t of res.data.tools) {
        exposedNames.set(`mcp__${id}__${t.name}`, { serverId: id, toolName: t.name });
      }
    } catch {
      // 单台连不上不影响其它服务器
    }
  }

  if (connections.length === 0) return undefined;
  return { connections, exposedNames, serverIds: ids, connectedIds };
}

async function handle(
  req: ApiChatRequest,
  state: ReturnType<typeof useApp.getState>,
): Promise<void> {
  const { modelCards, settings, workspaces, activeWorkspaceId } = state;
  const opts = req.options ?? {
    memory_mode: 'none',
    enable_search: false,
    skill_names: [],
    mcp_server_ids: [],
  };

  const card = modelCards.find((c) => c.isDefault) ?? modelCards[0];
  if (!card) {
    await push(req.request_id, { kind: 'error', message: '还没有配置模型卡' });
    return;
  }

  const workspace = workspaces.find((w) => w.id === activeWorkspaceId) ?? workspaces[0];
  if (!workspace) {
    await push(req.request_id, { kind: 'error', message: '还没有导入工作区' });
    return;
  }

  // 向量化用模型卡里那张嵌入卡，不再读设置页的旧配置
  const embedding: EmbeddingConfig | null = embeddingConfigFrom(
      modelCards,
      settings.embedding.embeddingCardId,
    );

  // 记忆档位：none 不注入；isolated / shared 都按当前工作区召回
  // （V2 的记忆本来就按工作区隔离，shared 只是允许跨会话共享同一份）
  const useMemory = opts.memory_mode !== 'none' && embedding !== null;

  // MCP：按客户端被授权的服务器列表临时连上，用完断开。
  // 不复用桌面端页面里的连接 —— 那些连接的生命周期属于 UI，
  // 这里的请求随时可能来，按需连更可控。
  const mcpDeps = await connectMcp(
    settings.mcpServers,
    opts.mcp_server_ids,
  );

  const registry = createBuiltinRegistry();
  const dyn = buildDynamicTools({
    memory: useMemory
      ? {
          scope: memoryScope(workspace.id),
          embedding: embedding!,
          storeEnabled: settings.embedding.memoryStore,
          recallEnabled: true,
        }
      : undefined,
    search: opts.enable_search ? { config: settings.search } : undefined,
    // 只注册被勾选的 MCP 服务器 —— 客户端不应该拿到没授权的工具
    mcp: mcpDeps,
  });
  for (const tool of dyn) registry.register(tool);

  const messages = sanitizeMessages(req.messages);

  // 技能：把选中的技能正文注入 system
  if (opts.skill_names.length > 0) {
    const blocks: string[] = [];
    for (const name of opts.skill_names) {
      try {
        const body = await invoke<{ ok: boolean; data: string | null; error: string | null }>(
          'read_skill_body',
          { workspace: workspace.path, name },
        );
        if (body.ok && body.data) blocks.push(`## 技能：${name}\n${body.data.slice(0, 8000)}`);
      } catch {
        // 单个技能读不到不影响整体
      }
    }
    if (blocks.length > 0) {
      messages.unshift({ role: 'system', content: blocks.join('\n\n') });
    }
  }

  // 记忆召回：注入到 system
  if (useMemory) {
    const lastUser = [...messages].reverse().find((m) => m.role === 'user');
    if (lastUser && typeof lastUser.content === 'string') {
      try {
        const hits = await recallMemory(memoryScope(workspace.id), lastUser.content, embedding!, 5);
        if (hits.length > 0) {
          messages.unshift({
            role: 'system',
            content: `[自动召回的相关记忆]\n${hits.map((h) => `- ${h.text}`).join('\n')}`,
          });
        }
      } catch {
        // 召回失败不阻断
      }
    }
  }

  const ac = new AbortController();
  let acc = '';

  try {
    for await (const ev of runAgent(
      {
        networkRecovery: backgroundRecovery('api:' + req.request_id, () => useApp.getState().settings.networkRecovery !== false),
        protocol: card.protocol,
        baseUrl: card.baseUrl,
        apiKey: card.apiKey,
        modelId: card.modelId,
        maxOutputTokens: card.maxOutputTokens || 8192,
        systemPrompt:
          '你是通过 API 被调用的 RemindAI Agent。你可以使用工具操作工作区文件。回答简洁。',
        tools: registry.definitions(),
        contextWindow: card.contextWindow || 128_000,
        // 服务侧的会话同样会越来越长：超窗口时压一下，别让请求直接失败
        compact: async (msgs, targetTokens): Promise<CompactResult> => {
          const fidelity = settings.compactionFidelity ?? 'balanced';
          return compactMessages(msgs, {
            fidelity,
            targetTokens,
            summarize: (head, fid) =>
              summarizeWithModel(
                {
                  protocol: card.protocol,
                  baseUrl: card.baseUrl,
                  apiKey: card.apiKey,
                  modelId: card.modelId,
                  contextWindow: card.contextWindow,
                  maxOutputTokens: card.maxOutputTokens,
                  networkRecovery: useApp.getState().settings.networkRecovery,
                },
                head,
                fid,
                ac.signal,
              ),
          });
        },
        executeTool: async (name, args, signal) => {
          const res = await registry.execute(name, args, {
            workspacePath: workspace.path,
            sessionId: `api:${req.request_id}`,
            signal,
          });
          return { ok: res.ok, content: res.content };
        },
        // 手动模式也管这条通道。
        //
        // 以前这里不传 needsApproval → 需要确认的工具（写/删/执行）静默全放行，
        // manual 等于被绕过。现在：manual 下要审批，而没人点确认条 → 默认拒绝
        // （失败即关闭）；设置里勾了「无人值守通道自动批准」才自动放行。
        needsApproval: (name) =>
          settings.permissionMode === 'manual' && registry.requiresApproval(name),
        requestApproval: async () => settings.headlessAutoApprove === true,
        budget: { maxTurns: 20, maxToolCalls: 60 },
      },
      messages,
      { signal: ac.signal, autoExtend: true },
    )) {
      if (ev.type === 'token') {
        acc += ev.text;
        await push(req.request_id, { kind: 'token', text: ev.text });
      } else if (ev.type === 'done') {
        await push(req.request_id, {
          kind: 'done',
          text: ev.finalText || acc,
          finish_reason: ev.reason === 'completed' ? 'stop' : ev.reason,
        });
        return;
      } else if (ev.type === 'error') {
        await push(req.request_id, { kind: 'error', message: ev.message });
        return;
      }
    }

    // 循环结束但没收到 done：用累积文本兜底
    await push(req.request_id, { kind: 'done', text: acc, finish_reason: 'stop' });
  } catch (e) {
    await push(req.request_id, {
      kind: 'error',
      message: e instanceof Error ? e.message : String(e),
    });
  } finally {
    for (const id of mcpDeps?.connectedIds ?? []) {
      await invoke('mcp_disconnect', { serverId: id }).catch(() => undefined);
    }
  }
}
