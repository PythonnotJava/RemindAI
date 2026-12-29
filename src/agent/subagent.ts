// 子 Agent —— 对应需求：「删掉协作标签页，强化主 Agent 会主动根据任务创造子 Agent」。
//
// 设计要点（来自 V1 的教训）：
// 1. **子 Agent 必须是只读的**。让子 Agent 并行写文件是数据损坏的源头，
//    主 Agent 负责所有写操作，子 Agent 只负责"读 + 分析 + 汇报"。
// 2. **上下文隔离**。子 Agent 只拿到主 Agent 给它的任务描述，看不到主对话，
//    所以任务描述必须自包含。这是它能被并行的前提。
// 3. **并发有上限**。否则模型会一次派生十几个，把 API 打满。
// 4. **必须有超时**。子 Agent 跑飞了不能拖死主流程。

import type { LlmProtocol } from '@/core/types';
import type { WireMessage, WireTool } from '@/llm/types';
import { backgroundRecovery } from './network_recovery';
import { runAgent } from './loop';
import { compactMessages, summarizeWithModel } from './context';

export interface SubAgentConfig {
  sessionId?: string;
  networkRecovery?: () => boolean;
  protocol: LlmProtocol;
  baseUrl: string;
  apiKey: string;
  modelId: string;
  maxOutputTokens: number;
  /** 模型上下文窗口。子 Agent 也要按这个压缩，否则长调查会撞窗口。 */
  contextWindow?: number;
}

export interface SubAgentTask {
  /** 任务描述，必须自包含 */
  task: string;
  /** 期望的输出形式，如「列出所有引用该函数的位置」 */
  expectation?: string;
}

export interface SubAgentResult {
  task: string;
  ok: boolean;
  /** 子 Agent 的最终文本 */
  output: string;
  /** 用了多少轮 */
  turns: number;
  durationMs: number;
  error?: string;
}

/** 并发上限：再多就是在打 API 而不是在干活 */
export const MAX_CONCURRENT_SUBAGENTS = 3;

/** 单个子 Agent 的最大轮次 */
export const SUBAGENT_MAX_TURNS = 12;

/** 单个子 Agent 的超时（毫秒） */
export const SUBAGENT_TIMEOUT_MS = 3 * 60 * 1000;

/**
 * 只读工具集。
 *
 * 注意这里刻意不包含任何写操作：子 Agent 只有读和搜的能力。
 * 这是硬约束，不是配置项——V1 里允许子 Agent 写文件导致的覆盖事故，
 * 在架构层面就该被排除掉。
 */
export const SUBAGENT_READONLY_TOOLS = [
  'fs_read',
  'fs_list',
  'fs_search',
] as const;

/** 构造子 Agent 的 system prompt */
export function buildSubAgentPrompt(): string {
  return [
    '你是一个只读的子分析员。你的职责是完成被指派的调查任务并汇报结果。',
    '',
    '严格约束：',
    '- 你**只能读取和搜索**文件，不能写入、删除或执行命令。',
    '- 你看不到主对话，只能依据下面给出的任务描述工作。',
    '- 完成后用简洁的结构化文本汇报发现，不要复述你调用了哪些工具。',
    '- 如果任务无法完成（缺文件、信息不足），直接说明原因，不要编造。',
  ].join('\n');
}

/** 构造子 Agent 的 user 消息 */
export function buildSubAgentTask(task: SubAgentTask): string {
  const parts = [`## 任务\n${task.task}`];
  if (task.expectation) {
    parts.push(`## 期望的输出\n${task.expectation}`);
  }
  return parts.join('\n\n');
}

interface RunSubAgentOptions {
  config: SubAgentConfig;
  task: SubAgentTask;
  /** 只读工具的 LLM 定义 */
  tools: WireTool[];
  /** 执行只读工具 */
  executeTool: (
    name: string,
    args: Record<string, unknown>,
    signal: AbortSignal,
  ) => Promise<{ ok: boolean; content: string }>;
  signal?: AbortSignal;
  maxTurns?: number;
  timeoutMs?: number;
}

/**
 * 跑一个子 Agent。
 *
 * 内部是一个小型的 agent loop，但比主循环简单得多：
 * 没有预算续期、没有自动延续，到轮次上限或超时就结束。
 */
export async function runSubAgent(opts: RunSubAgentOptions): Promise<SubAgentResult> {
  const {
    config,
    task,
    tools,
    executeTool,
    maxTurns = SUBAGENT_MAX_TURNS,
    timeoutMs = SUBAGENT_TIMEOUT_MS,
  } = opts;

  const started = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  // 把外部 signal 也接进来，让用户点"停止"能连带中止子 Agent
  const onOuterAbort = () => controller.abort();
  if (opts.signal?.aborted) controller.abort();
  else opts.signal?.addEventListener('abort', onOuterAbort, { once: true });

  /**
   * 只读闸门。
   *
   * 白名单在工具列表里已经过滤过一次，这里再拦一次是防模型硬编造工具名 ——
   * 越权调用不会到达执行器，直接回一条 READONLY_MODE。
   */
  const guardedExecute: typeof executeTool = async (name, args, signal) => {
    if (!SUBAGENT_READONLY_TOOLS.includes(name as never)) {
      return {
        ok: false,
        content: JSON.stringify({
          error: 'READONLY_MODE',
          message: `子 Agent 不能调用 ${name}，只能使用只读工具。`,
        }),
      };
    }
    return executeTool(name, args, signal);
  };

  const contextWindow = config.contextWindow ?? 128_000;
  const messages: WireMessage[] = [
    { role: 'user', content: buildSubAgentTask(task) },
  ];

  let turns = 0;
  let output = '';
  let failure: string | undefined;

  try {
    for await (const ev of runAgent(
      {
        networkRecovery: backgroundRecovery('sub:' + (config.sessionId ?? 'local'), config.networkRecovery ?? (() => true)),
        protocol: config.protocol,
        baseUrl: config.baseUrl,
        apiKey: config.apiKey,
        modelId: config.modelId,
        maxOutputTokens: config.maxOutputTokens,
        systemPrompt: buildSubAgentPrompt(),
        tools,
        executeTool: guardedExecute,
        contextWindow,
        budget: {
          maxTurns,
          maxToolCalls: maxTurns * 4,
          maxTokens: contextWindow * 4,
          maxDurationMs: timeoutMs,
          noProgressLimit: 3,
        },
        // 复用主循环的压缩：子 Agent 读一大堆文件同样会撞窗口
        compact: async (msgs, targetTokens) => {
          return compactMessages(msgs, {
            fidelity: 'compact',
            targetTokens,
            summarize: (head, fid) =>
              summarizeWithModel(
                {
                  networkRecovery: config.networkRecovery?.(),
                  protocol: config.protocol,
                  baseUrl: config.baseUrl,
                  apiKey: config.apiKey,
                  modelId: config.modelId,
                  contextWindow: config.contextWindow,
                  maxOutputTokens: config.maxOutputTokens,
                },
                head,
                fid,
                controller.signal,
              ),
          });
        },
      },
      messages,
      { signal: controller.signal, autoExtend: false },
    )) {
      if (ev.type === 'turn_start') turns = ev.turn;
      else if (ev.type === 'done') output = ev.finalText;
      else if (ev.type === 'error') failure = ev.message;
    }

    return {
      task: task.task,
      ok: !controller.signal.aborted && !failure,
      output: output || '(子 Agent 没有产出文本)',
      turns,
      durationMs: Date.now() - started,
      error:
        failure ??
        (controller.signal.aborted ? '已中止（超时或用户取消）' : undefined),
    };
  } catch (e) {
    return {
      task: task.task,
      ok: false,
      output: '',
      turns,
      durationMs: Date.now() - started,
      error: e instanceof Error ? e.message : String(e),
    };
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener('abort', onOuterAbort);
  }
}

/**
 * 并发跑多个子 Agent，带并发上限。
 *
 * 用简单的信号量而不是一次性 Promise.all，避免模型一次派生 20 个时打满 API。
 */
export async function runSubAgents(
  tasks: SubAgentTask[],
  makeOptions: (task: SubAgentTask) => Omit<RunSubAgentOptions, 'task'>,
  maxConcurrent: number = MAX_CONCURRENT_SUBAGENTS,
): Promise<SubAgentResult[]> {
  const results: SubAgentResult[] = new Array(tasks.length);
  let cursor = 0;

  const workers = Array.from(
    { length: Math.min(maxConcurrent, tasks.length) },
    async () => {
      for (;;) {
        const index = cursor++;
        if (index >= tasks.length) return;
        const t = tasks[index];
        if (!t) return;
        results[index] = await runSubAgent({ ...makeOptions(t), task: t });
      }
    },
  );

  await Promise.all(workers);
  return results;
}

/** 把子 Agent 的结果汇总成一段文本，回灌给主 Agent */
export function formatSubAgentResults(results: SubAgentResult[]): string {
  const okCount = results.filter((r) => r.ok).length;
  const lines = [
    `<sub_agents summary="${okCount}/${results.length} 成功">`,
  ];
  results.forEach((r, i) => {
    lines.push('');
    lines.push(`### 子任务 ${i + 1}: ${truncate(r.task, 120)}`);
    if (r.ok) {
      lines.push(truncate(r.output, 6000));
    } else {
      lines.push(`失败：${r.error ?? '未知原因'}`);
    }
  });
  lines.push('</sub_agents>');
  return lines.join('\n');
}

function truncate(s: string, max: number): string {
  if (s.length <= max) return s;
  return `${s.slice(0, max)}\n…[已截断，原文 ${s.length} 字符]`;
}
