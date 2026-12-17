import { describe, expect, it } from 'vitest';
import { streamOpenAi } from './openai';
import { streamWithRecovery } from './client';
import type { LlmRequest, LlmStreamEvent, WireMessage } from './types';

/**
 * 真实模型联调测试（默认跳过）。
 *
 * 为什么要有它：其余单测都是打桩的，只能证明「解析逻辑对」，
 * 证明不了「真接口能通」。这里用真 key 打真服务，
 * 覆盖流式、工具调用、长上下文三条最容易与真实服务不一致的路径。
 *
 * 运行方式（密钥只从环境变量读，绝不写进仓库）：
 *   LIVE_BASE_URL=... LIVE_API_KEY=sk-... LIVE_MODEL=... npx vitest run src/llm/live.test.ts
 */
const BASE = process.env.LIVE_BASE_URL;
const KEY = process.env.LIVE_API_KEY;
const MODEL = process.env.LIVE_MODEL ?? 'deepseek-v4.1-flash';

const enabled = Boolean(BASE && KEY);
const maybe = enabled ? describe : describe.skip;

function makeReq(
  messages: WireMessage[],
  overrides: Partial<LlmRequest> = {},
): LlmRequest {
  return {
    protocol: 'openai',
    baseUrl: BASE!,
    apiKey: KEY!,
    modelId: MODEL,
    messages,
    tools: [],
    maxOutputTokens: 512,
    ...overrides,
  };
}

async function collect(
  req: LlmRequest,
  timeoutMs = 120_000,
): Promise<{ text: string; events: LlmStreamEvent[]; done: Extract<LlmStreamEvent, { type: 'done' }> | null }> {
  const events: LlmStreamEvent[] = [];
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    for await (const ev of streamOpenAi({ ...req, signal: ac.signal })) {
      events.push(ev);
    }
  } finally {
    clearTimeout(timer);
  }
  const text = events
    .filter((e): e is Extract<LlmStreamEvent, { type: 'text' }> => e.type === 'text')
    .map((e) => e.text)
    .join('');
  const done =
    (events.find((e) => e.type === 'done') as Extract<LlmStreamEvent, { type: 'done' }> | undefined) ??
    null;
  return { text, events, done };
}

maybe('真实模型联调', () => {
  it('能拿到完整回复', async () => {
    const { text, done } = await collect(
      makeReq([
        { role: 'system', content: '你是一个简洁的助手。' },
        { role: 'user', content: '只回复两个字：收到' },
      ]),
    );
    expect(text.trim()).toContain('收到');
    expect(done).not.toBeNull();
    expect(done!.finishReason).toBeTruthy();
  }, 120_000);

  it('流式返回多个片段', async () => {
    const { text, events } = await collect(
      makeReq([{ role: 'user', content: '用一句话说明什么是向量检索' }], {
        maxOutputTokens: 300,
      }),
    );
    const chunks = events.filter((e) => e.type === 'text');
    expect(chunks.length).toBeGreaterThan(1);
    expect(text.length).toBeGreaterThan(10);
  }, 120_000);

  it('工具调用解析出结构化参数', async () => {
    const { done } = await collect(
      makeReq([{ role: 'user', content: '读取文件 a.txt 的内容' }], {
        maxOutputTokens: 400,
        tools: [
          {
            name: 'fs_read',
            description: '读取工作区内的文本文件',
            parameters: {
              type: 'object',
              properties: { path: { type: 'string', description: '相对路径' } },
              required: ['path'],
            },
          },
        ],
      }),
    );

    expect(done).not.toBeNull();
    expect(done!.toolCalls.length).toBeGreaterThan(0);
    const call = done!.toolCalls[0]!;
    expect(call.name).toBe('fs_read');
    // arguments 是 JSON 字符串（与 OpenAI 协议一致），要自己解析
    const parsed = JSON.parse(call.arguments) as { path: string };
    expect(parsed.path).toContain('a.txt');
  }, 120_000);

  it('长上下文（约 7 万 token）不报溢出', async () => {
    const filler = '这是一段用于测试长上下文的填充文本。'.repeat(7000);
    const { text, done } = await collect(
      makeReq(
        [
          { role: 'system', content: '你会收到很长的资料，最后回答一个问题。' },
          { role: 'user', content: `${filler}\n\n问题：请只回答数字 42。` },
        ],
        { maxOutputTokens: 1024 },
      ),
      300_000,
    );
    expect(done).not.toBeNull();
    // 输入确实很长，确认真的把 7 万 token 送进去了
    expect(done!.promptTokens).toBeGreaterThan(50_000);
    expect(text).toContain('42');
  }, 300_000);

  it('recovery 包装层能正常跑通', async () => {
    const events: LlmStreamEvent[] = [];
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 120_000);
    try {
      for await (const ev of streamWithRecovery(
        makeReq([{ role: 'user', content: '说“好”' }], {
          maxOutputTokens: 100,
          signal: ac.signal,
        }),
      )) {
        events.push(ev);
      }
    } finally {
      clearTimeout(timer);
    }
    expect(events.some((e) => e.type === 'done')).toBe(true);
  }, 120_000);
});
