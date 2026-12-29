// 在线访问的前端桥接。
//
// 数据流（关键设计）：
//   浏览器 → WS → Rust → Tauri 事件 → **这里跑 AgentLoop** → online_push → Rust → WS → 浏览器
//
// 为什么不在 Rust 里实现一遍 Agent：那会变成两套需要同步维护的逻辑，
// 而且浏览器端就永远用不到工具、记忆、技能。走事件桥虽然多一跳，
// 但浏览器拿到的是和桌面端**完全同一个** Agent。

import { useEffect, useRef } from 'react';
import { listen } from '@tauri-apps/api/event';
import { invoke } from '@tauri-apps/api/core';
import { call } from '@/ui/api';
import { useApp } from '@/state/store';
import { backgroundRecovery } from '@/agent/network_recovery';
import { runAgent } from '@/agent/loop';
import {
  compactMessages,
  summarizeWithModel,
  type CompactResult,
} from '@/agent/context';
import { createOnlineRegistry } from '@/agent/tools';
import { setupMcp } from '@/agent/mcp_setup';
import { onlineSystemPrompt } from '@/agent/online_tools';
import { logInfo } from '@/core/log';
import type { WireMessage } from '@/llm/types';

interface OnlineAttachment {
  name: string;
  content: string;
}

/** Rust 侧算出来的访客策略 */
export interface OnlinePolicy {
  ip: string;
  allow_mcp: boolean;
  allow_skills: boolean;
  read_only: boolean;
}

export interface OnlineChatRequest {
  request_id: string;
  text: string;
  attachments: OnlineAttachment[];
  /** 访客专属沙盒目录（绝对的） */
  sandbox: string;
  policy: OnlinePolicy;
  /** 浏览器选中的模型 */
  model: string;
  /** 访客自带的模型（有则优先用它的端点与密钥） */
  self_model?: {
    id: string;
    name: string;
    model_id: string;
    base_url: string;
    api_key: string;
    protocol: string;
  } | null;
}

/** 推一个事件回 Rust；失败不打断 Agent */
async function push(requestId: string, event: Record<string, unknown>): Promise<void> {
  try {
    await invoke('online_push', { requestId, event });
  } catch {
    // 浏览器可能已经断开，忽略
  }
}

export function useOnlineBridge(): void {
  // 用 ref 持有最新状态，避免 effect 因依赖变化反复重订阅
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
      unlisten = await listen<OnlineChatRequest>('online://chat', (ev) => {
        void handleRequest(ev.payload, stateRef.current);
      });
      if (disposed) unlisten?.();
    })();

    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);
}

/**
 * 处理一次访客请求。
 *
 * 导出是为了能被测试直接调用 —— 这是「访客能不能碰到宿主文件」那条
 * 安全线的落点，比隔着界面点更值得钉死。
 */
export async function handleRequest(
  req: OnlineChatRequest,
  state: ReturnType<typeof useApp.getState>,
): Promise<void> {
  const { modelCards } = state;

  // 模型来源有两处：
  //   1. 访客自己带的（用他自己的密钥，花他自己的钱）—— 优先
  //   2. 宿主配置的模型卡
  //
  // self_model 由 Rust 侧从「这个 IP 的配置文件」里查出来再传下来，
  // 不接受浏览器临时塞地址，避免被拿来当跳板。
  const self = req.self_model ?? null;
  const card = self
    ? {
        protocol: (self.protocol as 'openai' | 'anthropic') || 'openai',
        baseUrl: self.base_url,
        apiKey: self.api_key,
        modelId: self.model_id,
        maxOutputTokens: 8192,
        contextWindow: 128_000,
      }
    : ((req.model ? modelCards.find((c) => c.modelId === req.model) : null) ??
      modelCards.find((c) => c.isDefault) ??
      modelCards[0]);
  if (!card) {
    await push(req.request_id, {
      kind: 'error',
      message: '还没有可用模型：请在页面里填入你自己的模型，或让管理员配置模型卡',
    });
    return;
  }

  // ⚠️ 这里**不能**用宿主自己的工作区。
  //
  // 之前访客直接跑在 `workspaces[0]`（用户自己的项目目录）上，
  // 一个远程浏览器就能读写真实文件 —— 即使是本机测试也不该这样。
  // 现在工作区固定为 Rust 侧为这个 IP 建的沙盒目录，
  // 文件工具的越界检查也以它为根，动不到宿主。
  const sandbox = req.sandbox;
  if (!sandbox) {
    await push(req.request_id, {
      kind: 'error',
      message: '服务端没有下发沙盒目录，拒绝执行（请重启在线服务）',
    });
    return;
  }
  const readonly = req.policy?.read_only !== false;
  logInfo(
    'online',
    `访客 ${req.policy?.ip ?? '?'} 请求：模型=${req.model || '(默认)'} 只读=${readonly} ` +
      `技能=${req.policy?.allow_skills === true} MCP=${req.policy?.allow_mcp === true}`,
  );

  // 只给文件类工具；shell/python/js 一律不给（远程执行 = 把机器交出去）。
  //
  // 记忆与联网搜索也不给：前者是宿主的私有数据，后者花宿主的钱，
  // 访客都不该默认享有。
  const registry = createOnlineRegistry(readonly, req.policy?.allow_skills === true);

  // 访客的 MCP：只给只读工具。
  //
  // 在线会话没有人能点「确认执行」，破坏性工具注册进去就等于默认放行，
  // 所以这里按 annotations.readOnlyHint 过滤，缺省（没声明）视作不安全。
  const mcpCatalog = await buildVisitorMcp(registry, req.policy?.allow_mcp === true);

  // 附件作为上下文附在消息里
  const attachmentBlock = req.attachments.length
    ? `\n\n## 用户上传的文件\n${req.attachments
        .map((a) => `### ${a.name}\n\`\`\`\n${a.content.slice(0, 40_000)}\n\`\`\``)
        .join('\n\n')}`
    : '';

  const systemPrompt = onlineSystemPrompt(sandbox, readonly, mcpCatalog);

  // system 由 runAgent 统一注入（config.systemPrompt），这里不再手动塞，
  // 否则会出现两条一样的 system 消息。
  const wire: WireMessage[] = [
    { role: 'user', content: req.text + attachmentBlock },
  ];

  const controller = new AbortController();
  let finalText = '';

  try {
    for await (const ev of runAgent(
      {
        networkRecovery: backgroundRecovery('online:' + req.request_id, () => useApp.getState().settings.networkRecovery !== false),
        protocol: card.protocol,
        baseUrl: card.baseUrl,
        apiKey: card.apiKey,
        modelId: card.modelId,
        maxOutputTokens: card.maxOutputTokens || 8192,
        systemPrompt,
        tools: registry.definitions(),
        // 每轮重新读一次：MCP 是运行时才激活的，
        // 不传这个的话「激活成功」却永远拿不到新工具（实测踩到过）
        getTools: () => registry.definitions(),
        contextWindow: card.contextWindow || 128_000,
        // 服务侧的会话同样会越来越长：超窗口时压一下，别让请求直接失败
        compact: async (msgs, targetTokens): Promise<CompactResult> => {
          const fidelity = useApp.getState().settings.compactionFidelity ?? 'balanced';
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
                controller.signal,
              ),
          });
        },
        executeTool: async (name, args, signal) => {
          const res = await registry.execute(name, args, {
            workspacePath: sandbox,
            sessionId: `online:${req.request_id}`,
            signal,
          });
          return { ok: res.ok, content: res.content };
        },
        // 手动模式也管在线访客这条通道（以前不传 needsApproval → 访客能直接写/删）。
        // 没人点确认条 → 默认拒绝；设置里勾了「无人值守通道自动批准」才放行。
        needsApproval: (name) =>
          useApp.getState().settings.permissionMode === 'manual' &&
          registry.requiresApproval(name),
        requestApproval: async () =>
          useApp.getState().settings.headlessAutoApprove === true,
      },
      wire,
      {
        signal: controller.signal,
        autoExtend: true,
        // 在线访问也是自动循环：长任务在浏览器里同样能跑完
        shouldContinue: (loopState) =>
          loopState.noProgressStreak < 3 &&
          loopState.turn < 40 &&
          !loopState.stopReason,
      },
    )) {
      switch (ev.type) {
        case 'token':
          await push(req.request_id, { kind: 'token', text: ev.text });
          break;
        case 'reasoning':
          await push(req.request_id, { kind: 'reasoning', text: ev.text });
          break;
        case 'tool_start':
          await push(req.request_id, {
            kind: 'tool_start',
            call_id: ev.callId,
            name: ev.name,
            args: ev.args,
          });
          break;
        case 'tool_result':
          await push(req.request_id, {
            kind: 'tool_result',
            call_id: ev.callId,
            name: ev.name,
            ok: ev.ok,
            result: ev.result.slice(0, 4000),
          });
          break;
        case 'done':
          finalText = ev.finalText;
          await push(req.request_id, {
            kind: 'done',
            text: ev.finalText,
            reason: ev.reason,
          });
          break;
        case 'error':
          await push(req.request_id, { kind: 'error', message: ev.message });
          break;
        default:
          break;
      }
    }
  } catch (e) {
    await push(req.request_id, {
      kind: 'error',
      message: e instanceof Error ? e.message : String(e),
    });
  } finally {
    void finalText;
  }
}

/**
 * 给访客装配 MCP。未开启时返回空目录。
 *
 * 只暴露只读工具：远程会话没有审批环节，写操作不能默认放行。
 */
async function buildVisitorMcp(
  registry: ReturnType<typeof createOnlineRegistry>,
  allowed: boolean,
): Promise<string> {
  if (!allowed) return '';
  try {
    // 必须用 call：invoke 拿到的是 {ok,data,error}，直接当数组用永远是空的。
    // （这个坑已经踩第三次了：store_read、mcp_connected_ids……）
    const ids = await call<string[]>('mcp_connected_ids');
    if (!Array.isArray(ids) || ids.length === 0) {
      logInfo('online', '访客 MCP：没有已连接的服务器');
      return '';
    }
    const { settings } = useApp.getState();
    const res = await setupMcp({
      connectedIds: ids,
      servers: settings.mcpServers,
      registry,
      readOnlyOnly: true,
    });
    logInfo(
      'online',
      `访客 MCP：连接 ${ids.length} 台，装配 ${res.conns.length} 台（仅只读工具），目录${res.catalog ? '已' : '未'}生成`,
    );
    return res.catalog;
  } catch (e) {
    logInfo('online', `访客 MCP 装配失败：${e instanceof Error ? e.message : String(e)}`);
    return '';
  }
}
