// 保留真实的 Agent、摘要、重试、OpenAI 序列化和 SSE 解析，只替换 Rust 网络边界。
import { expect, it, vi } from 'vitest';
import type { WireMessage } from '@/llm/types';
import { compactMessages, summarizeWithModel } from './context';
import { runAgent } from './loop';

const requests: { messages: WireMessage[]; max_tokens: number; tools?: unknown[] }[] = [];
let summaryStatus = 400;
vi.mock('@/core/log', () => ({ log: vi.fn(), logError: vi.fn() }));
vi.mock('@/llm/rust_stream', () => ({
  openLineStream: async function* (_url: string, _headers: unknown, body: string) {
    const req = JSON.parse(body);
    requests.push(req);
    if (!req.tools) {
      const message = summaryStatus === 400
        ? "This model's maximum context length exceeded. Please reduce the length of the messages."
        : 'openai_error';
      throw Object.assign(new Error('HTTP ' + summaryStatus + ': ' + message), { status: summaryStatus });
    }
    yield 'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\n';
    yield 'data: [DONE]\n\n';
  },
}));

it.each([400, 524])('summary %i leads to one bounded OpenAI main request', async status => {
  summaryStatus = status;
  requests.length = 0;
  const card = { protocol: 'openai' as const, baseUrl: 'https://mock.invalid', apiKey: 'mock',
    modelId: 'mock', contextWindow: 16000, maxOutputTokens: 12000 };
  const history: WireMessage[] = [
    { role: 'user', content: 'x'.repeat(100000), sourceId: 'old' },
    { role: 'user', content: 'latest', sourceId: 'keep' },
    { role: 'user', content: 'continue', synthetic: true },
  ];
  const events = [];
  for await (const e of runAgent({
    ...card, systemPrompt: 'instructions', tools: [{ name: 'read', description: 'read', parameters: {} }],
    executeTool: async () => ({ ok: true, content: '' }),
    compact: (m, targetTokens) => compactMessages(m, { targetTokens, fidelity: 'balanced',
      summarize: (h, f) => summarizeWithModel(card, h, f) }),
  }, history, { signal: new AbortController().signal })) events.push(e);
  expect(events.at(-1)).toMatchObject({ type: 'done', reason: 'completed', finalText: 'ok' });
  expect(requests).toHaveLength(2);
  expect(requests[0]!.tools).toBeUndefined();
  expect(requests[1]!.tools).toHaveLength(1);
  expect(requests[1]!.messages.slice(-2)).toEqual([
    { role: 'user', content: 'latest' }, { role: 'user', content: 'continue' },
  ]);
  expect(JSON.stringify(requests[1])).not.toContain('x'.repeat(200));
});
