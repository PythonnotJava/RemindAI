// 上下文压缩的触发线 + 缓存命中数字要一路透传到事件里。
//
// 背景（日志实测）：默认模型卡窗口 1,000,000，旧触发线 75% = 750k，
// 会话常年顶着 40–57 万 token 跑；降到 50% 触发 / 30% 收尾。

import { describe, expect, it, vi } from 'vitest';
import type { AgentEvent } from '@/core/types';
import type { LlmStreamEvent } from '@/llm/types';

let donePatch: Partial<LlmStreamEvent & { type: 'done' }> = {};

vi.mock('@/llm/client', () => ({
  streamWithRecovery: async function* () {
    yield { type: 'text', text: '好' } as unknown as LlmStreamEvent;
    yield {
      type: 'done',
      toolCalls: [],
      promptTokens: 1000,
      completionTokens: 20,
      ...donePatch,
    } as unknown as LlmStreamEvent;
  },
}));

import { runAgent } from './loop';

async function run(opts: {
  window?: number;
  messages?: Array<Record<string, unknown>>;
  compact?: (msgs: unknown[], target: number) => Promise<unknown>;
}): Promise<{ events: AgentEvent[]; targets: number[] }> {
  const events: AgentEvent[] = [];
  const targets: number[] = [];
  const config = {
    protocol: 'openai' as const,
    baseUrl: 'http://x',
    apiKey: 'k',
    modelId: 'm',
    maxOutputTokens: 1024,
    systemPrompt: '你是测试助手。',
    tools: [],
    executeTool: async () => ({ ok: true, content: 'ok' }),
    contextWindow: opts.window ?? 128_000,
    compact: opts.compact
      ? async (msgs: unknown[], target: number) => {
          targets.push(target);
          return opts.compact!(msgs, target);
        }
      : undefined,
    budget: { maxTurns: 4, maxToolCalls: 10, maxTokens: 1e8, maxDurationMs: 60_000, noProgressLimit: 99 },
  };
  const initial = (opts.messages ?? [{ role: 'user', content: '开始' }]) as never[];
  for await (const ev of runAgent(config as never, initial, {
    signal: new AbortController().signal,
    autoExtend: false,
  })) {
    events.push(ev);
  }
  return { events, targets };
}

describe('压缩触发线：50%（原来 75%）', () => {
  it('窗口 4000、上下文 ~2500 token（62%）→ 就该压了，目标是 30%', async () => {
    const { targets } = await run({
      window: 4000,
      messages: [{ role: 'user', content: 'x'.repeat(10_000) }], // ≈2500 tok
      compact: async () => ({
        messages: [{ role: 'user', content: '摘要' }],
        dropped: 1,
        before: 2500,
        after: 10,
      }),
    });
    expect(targets).toHaveLength(1);
    expect(targets[0]).toBe(1200); // 4000 * 0.3
  });

  it('上下文只有窗口的 20% 不要乱压（压一次要花一次摘要的钱）', async () => {
    const { targets } = await run({
      window: 4000,
      messages: [{ role: 'user', content: 'x'.repeat(3200) }], // ≈800 tok = 20%
      compact: async () => ({
        messages: [{ role: 'user', content: '摘要' }],
        dropped: 1,
        before: 1,
        after: 1,
      }),
    });
    expect(targets).toEqual([]);
  });
});

describe('缓存命中数字透传到事件', () => {
  it('usage 事件和 budget 事件都带上 cacheReadTokens / cacheWriteTokens', async () => {
    donePatch = { promptTokens: 1000, completionTokens: 20, cacheReadTokens: 800, cacheWriteTokens: 40 };
    const { events } = await run({});
    const usage = events.find((e) => e.type === 'usage') as
      | { promptTokens: number; cacheReadTokens?: number; cacheWriteTokens?: number }
      | undefined;
    expect(usage?.promptTokens).toBe(1000);
    expect(usage?.cacheReadTokens).toBe(800);
    expect(usage?.cacheWriteTokens).toBe(40);

    const budget = events.find((e) => e.type === 'budget') as
      | { used: { cacheReadTokens?: number; cacheWriteTokens?: number; promptTokens?: number } }
      | undefined;
    expect(budget?.used.cacheReadTokens).toBe(800);
    expect(budget?.used.cacheWriteTokens).toBe(40);
    expect(budget?.used.promptTokens).toBe(1000);
    donePatch = {};
  });
});
