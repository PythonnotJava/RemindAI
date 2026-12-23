// 压缩失败后的冷却：别下一轮立刻又重发一条 ~50 万 token 的摘要请求。
//
// 背景（2026-12-21 20:38 / 20:39 日志）：连续两个 turn 各失败一次「摘要为空」，
// 第三个 turn 才成功。触发线是 50%，失败后每轮都超线 → 每轮都重发一次大请求。
// 现在失败后跳过接下来 2 个 turn，第 3 个 turn 再试。

import { describe, expect, it, vi } from 'vitest';
import type { AgentEvent } from '@/core/types';
import type { LlmStreamEvent } from '@/llm/types';

vi.mock('@/llm/client', () => ({
  streamWithRecovery: async function* () {
    yield { type: 'text', text: '好' } as unknown as LlmStreamEvent;
    yield {
      type: 'done',
      toolCalls: [{ id: 'c1', name: 't', arguments: '{}' }],
      finishReason: 'tool_calls',
      promptTokens: 100,
      completionTokens: 10,
    } as unknown as LlmStreamEvent;
  },
}));

vi.mock('@/core/log', () => ({
  log: () => undefined,
  logInfo: () => undefined,
  logError: () => undefined,
}));

import { runAgent } from './loop';

async function run(
  compact: (msgs: unknown[], target: number) => Promise<unknown>,
  maxTurns = 5,
): Promise<AgentEvent[]> {
  const events: AgentEvent[] = [];
  const config = {
    protocol: 'openai' as const,
    baseUrl: 'http://x',
    apiKey: 'k',
    modelId: 'm',
    maxOutputTokens: 1024,
    systemPrompt: '',
    tools: [],
    executeTool: async () => ({ ok: true, content: 'ok' }),
    contextWindow: 4000,
    compact,
    budget: {
      maxTurns,
      maxToolCalls: 100,
      maxTokens: 1e8,
      maxDurationMs: 60_000,
      noProgressLimit: 99,
    },
  };
  // ≈2500 tok > 4000 * 0.5 触发线
  const initial = [{ role: 'user', content: 'x'.repeat(10_000) }] as never[];
  for await (const ev of runAgent(config as never, initial, {
    signal: new AbortController().signal,
    autoExtend: false,
  })) {
    events.push(ev);
  }
  return events;
}

describe('压缩失败后的冷却（2 个 turn）', () => {
  it('5 个 turn 里只再试 2 次（第 1 个 turn 失败 → 跳过 2、3 → 第 4 个 turn 再试）', async () => {
    let calls = 0;
    await run(async () => {
      calls++;
      throw new Error('摘要为空，放弃本次压缩以保留历史');
    });
    expect(calls).toBe(2);
  });

  it('冷却后再试成功 → 替换历史并发出 compact 事件', async () => {
    let calls = 0;
    const events = await run(async () => {
      calls++;
      if (calls === 1) throw new Error('摘要为空，放弃本次压缩以保留历史');
      return {
        messages: [{ role: 'user', content: '摘要' }],
        dropped: 10,
        before: 2500,
        after: 10,
      };
    });
    expect(calls).toBe(2);
    expect(events.some((e) => e.type === 'compact')).toBe(true);
  });

  it('第一次就成功 → 不冷却，只压一次', async () => {
    let calls = 0;
    await run(async () => {
      calls++;
      return {
        messages: [{ role: 'user', content: '摘要' }],
        dropped: 10,
        before: 2500,
        after: 10,
      };
    });
    expect(calls).toBe(1);
  });
});
