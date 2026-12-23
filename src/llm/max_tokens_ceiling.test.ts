// max_tokens 的「上游天花板」记忆不能被小预算请求污染。
//
// 真实事故（2026-12-19）：摘要成功后，主循环每个请求的 max_tokens 都变成 2000
// → 思考型模型 2000 全被 reasoning 吃掉 → 空回复、没工具调用 → 三次 stall
// → 报「没有进展」。原因：maxTokensCeiling 的 key 只有 协议|baseUrl|modelId，
// 摘要（2000）给它写完，主循环（384000）读到的就是 2000。
//
// 修法：key 带上这次请求的 maxOutputTokens。

import { describe, expect, it, vi } from 'vitest';

const seen: number[] = [];

vi.mock('./openai', () => ({
  streamOpenAi: async function* (req: { maxOutputTokens: number }) {
    seen.push(req.maxOutputTokens);
    yield { type: 'text', text: 'ok' };
    yield {
      type: 'done',
      text: 'ok',
      reasoning: '',
      toolCalls: [],
      finishReason: 'stop',
      promptTokens: 1,
      completionTokens: 1,
    };
  },
}));

const { streamWithRecovery } = await import('./client');

async function collect(g: AsyncGenerator<unknown>): Promise<void> {
  for await (const _ of g) void _;
}

const base = {
  protocol: 'openai' as const,
  baseUrl: 'http://x',
  apiKey: 'k',
  modelId: 'm',
  messages: [],
  tools: [],
  signal: new AbortController().signal,
};

describe('max_tokens 天花板不被小预算请求污染', () => {
  it('摘要的 2000 成功之后，主循环的 384000 原样还在', async () => {
    seen.length = 0;
    await collect(streamWithRecovery({ ...base, maxOutputTokens: 2000 }));
    await collect(streamWithRecovery({ ...base, maxOutputTokens: 384000 }));
    expect(seen).toEqual([2000, 384000]);
  });

  it('记忆抽取的 512 也不会把主循环压成 512', async () => {
    seen.length = 0;
    await collect(streamWithRecovery({ ...base, maxOutputTokens: 512 }));
    await collect(streamWithRecovery({ ...base, maxOutputTokens: 384000 }));
    expect(seen).toEqual([512, 384000]);
  });
});
