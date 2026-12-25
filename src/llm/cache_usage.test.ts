// 提示词缓存：**读**上游的缓存命中字段 + **写** Anthropic 的 cache_control 断点。
//
// 事故背景：1305 次请求、prompt 中位数 33.9 万 token，而相邻请求 99.8% 逐字相同；
// 但拿不到任何「命中」数据（三个协议都只读了 prompt/completion token），
// 也从来没给 Anthropic 打过 cache_control —— 每条都按全价计费。

import { describe, expect, it, vi } from 'vitest';
import { cacheUsageLog } from './cache_usage';

let lines: string[] = [];
/** 每次 openLineStream 收到的原始请求体（验 Anthropic 的 cache_control 断点） */
let bodies: string[] = [];

vi.mock('./rust_stream', () => ({
  openLineStream: async (_url: string, _headers: Record<string, string>, body: string) => {
    bodies.push(body);
    return (async function* () {
      for (const line of lines) yield line;
    })();
  },
}));

const { streamOpenAi } = await import('./openai');
const { streamAnthropic } = await import('./anthropic');
const { streamGemini } = await import('./gemini');

const base = {
  protocol: 'openai' as const,
  baseUrl: 'https://x',
  apiKey: 'k',
  modelId: 'm',
  maxOutputTokens: 100,
  tools: [] as never[],
  signal: new AbortController().signal,
  messages: [{ role: 'user' as const, content: '你好' }],
};

async function collect<T>(gen: AsyncGenerator<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const ev of gen) out.push(ev);
  return out;
}

type Done = {
  type: 'done';
  promptTokens: number;
  completionTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
};

const doneOf = (events: unknown[]) => events.find((e) => (e as { type: string }).type === 'done') as Done;

describe('三个协议都读出缓存命中', () => {
  it('OpenAI：prompt_tokens_details.cached_tokens', async () => {
    lines = [
      'data: {"choices":[{"delta":{"content":"好"},"finish_reason":null}]}\n\n',
      'data: {"choices":[],"usage":{"prompt_tokens":1000,"completion_tokens":20,"prompt_tokens_details":{"cached_tokens":900}}}\n\n',
      'data: [DONE]\n\n',
    ];
    const done = doneOf(await collect(streamOpenAi(base)));
    expect(done.promptTokens).toBe(1000);
    expect(done.cacheReadTokens).toBe(900);
  });

  it('OpenAI：DeepSeek 风格 prompt_cache_hit_tokens', async () => {
    lines = [
      'data: {"choices":[],"usage":{"prompt_tokens":500,"completion_tokens":10,"prompt_cache_hit_tokens":320,"prompt_cache_miss_tokens":180}}\n\n',
      'data: [DONE]\n\n',
    ];
    const done = doneOf(await collect(streamOpenAi(base)));
    expect(done.cacheReadTokens).toBe(320);
  });

  it('OpenAI：上游不报缓存字段时日志不推断为零', async () => {
    lines = [
      'data: {"choices":[],"usage":{"prompt_tokens":500,"completion_tokens":10}}\n\n',
      'data: [DONE]\n\n',
    ];
    const done = doneOf(await collect(streamOpenAi(base)));
    expect(done.cacheReadTokens).toBeUndefined();
    expect(cacheUsageLog(done.cacheReadTokens, done.promptTokens)).toBe('上游未返回缓存命中数据');
  });

  it('DeepSeek：明确上报零命中时主请求和摘要都标明来源', async () => {
    lines = [
      'data: {"choices":[],"usage":{"prompt_tokens":500,"prompt_cache_hit_tokens":0}}\n\n',
      'data: [DONE]\n\n',
    ];
    const done = doneOf(await collect(streamOpenAi(base)));
    expect(done.cacheReadTokens).toBe(0);
    expect(cacheUsageLog(done.cacheReadTokens, 500)).toContain('上游明确返回 0');
    expect(cacheUsageLog(done.cacheReadTokens)).toContain('上游明确返回 0');
  });

  it('Anthropic：cache_read / cache_creation 相加进 promptTokens（input_tokens 只是没命中的那部分）', async () => {
    lines = [
      'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":100,"output_tokens":1,"cache_read_input_tokens":400,"cache_creation_input_tokens":50}}}\n\n',
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ];
    const done = doneOf(
      await collect(streamAnthropic({ ...base, protocol: 'anthropic' as const })),
    );
    expect(done.cacheReadTokens).toBe(400);
    expect(done.cacheWriteTokens).toBe(50);
    // 计费输入 = 100 + 400 + 50；上下文占用也按这个算
    expect(done.promptTokens).toBe(550);
  });

  it('Gemini：cachedContentTokenCount', async () => {
    lines = [
      'data: {"candidates":[{"content":{"parts":[{"text":"好"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":1000,"candidatesTokenCount":20,"cachedContentTokenCount":800}}\n\n',
    ];
    const done = doneOf(await collect(streamGemini({ ...base, protocol: 'gemini' as const })));
    expect(done.cacheReadTokens).toBe(800);
    expect(done.promptTokens).toBe(1000);
  });
});

describe('Anthropic 请求里打 cache_control 断点（不打 = 永远 0 命中）', () => {
  async function bodyOf() {
    bodies = [];
    lines = ['event: message_stop\ndata: {"type":"message_stop"}\n\n'];
    await collect(
      streamAnthropic({
        ...base,
        protocol: 'anthropic' as const,
        messages: [
          { role: 'system', content: '你是助手。' },
          { role: 'user', content: '你好' },
        ],
        tools: [
          { name: 'a', description: 'A', parameters: { type: 'object' } },
          { name: 'b', description: 'B', parameters: { type: 'object' } },
        ] as never[],
      }),
    );
    return JSON.parse(bodies[bodies.length - 1]!) as Record<string, unknown>;
  }

  it('system / 最后一个工具 / 最后一条消息 三个断点，且不超过 4 个', async () => {
    const body = await bodyOf();

    // 1) system 变成 block 数组，末尾带 cache_control
    const system = body.system as Array<Record<string, unknown>>;
    expect(Array.isArray(system)).toBe(true);
    expect(system[0]!.text).toBe('你是助手。');
    expect(system[0]!.cache_control).toEqual({ type: 'ephemeral' });

    // 2) 只有最后一个工具有 cache_control（一个断点盖住前面所有工具）
    const tools = body.tools as Array<Record<string, unknown>>;
    expect(tools[0]!.cache_control).toBeUndefined();
    expect(tools[1]!.cache_control).toEqual({ type: 'ephemeral' });

    // 3) 最后一条消息的最后一个 block（字符串 content 也被转成 block 数组）
    const msgs = body.messages as Array<{ role: string; content: unknown }>;
    const last = msgs[msgs.length - 1]!;
    const blocks = last.content as Array<Record<string, unknown>>;
    expect(Array.isArray(blocks)).toBe(true);
    expect(blocks[blocks.length - 1]!.cache_control).toEqual({ type: 'ephemeral' });

    // Anthropic 上限 4 个断点
    const text = JSON.stringify(body);
    expect((text.match(/"cache_control"/g) ?? []).length).toBeLessThanOrEqual(4);
  });

  it('工具结果后面跟一条 user 字符串（状态快照）→ 并成同一条 user，不出现连续同角色', async () => {
    bodies = [];
    lines = ['event: message_stop\ndata: {"type":"message_stop"}\n\n'];
    await collect(
      streamAnthropic({
        ...base,
        protocol: 'anthropic' as const,
        messages: [
          { role: 'user', content: '开始' },
          { role: 'assistant', content: '', toolCalls: [{ id: 't1', name: 'x', arguments: '{}' }] },
          { role: 'tool', content: '结果', toolCallId: 't1' },
          { role: 'user', content: '[自动状态快照] 快照' },
        ],
        tools: [{ name: 'x', description: 'X', parameters: { type: 'object' } }] as never[],
      }),
    );
    const body = JSON.parse(bodies[bodies.length - 1]!) as {
      messages: Array<{ role: string; content: unknown }>;
    };
    const roles = body.messages.map((m) => m.role);
    for (let i = 1; i < roles.length; i++) expect(roles[i]).not.toBe(roles[i - 1]);

    const lastBlocks = body.messages[body.messages.length - 1]!.content as Array<
      Record<string, unknown>
    >;
    expect(lastBlocks.some((b) => b.type === 'tool_result')).toBe(true);
    expect(lastBlocks.some((b) => b.type === 'text' && String(b.text).includes('快照'))).toBe(true);
    // 合并后尾块仍然带缓存断点
    expect(lastBlocks[lastBlocks.length - 1]!.cache_control).toEqual({ type: 'ephemeral' });
  });
});
