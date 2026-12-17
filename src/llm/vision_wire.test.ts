// 多模态：带 images 的 WireMessage 在三个协议里各自变成什么。
//
// 这是「模型支持图片时截图真的进上下文」的最后一公里 —— 序列化错了
// 上游会直接 400（比如 Anthropic 不接受 image_url 这种字段）。

import { describe, expect, it, vi } from 'vitest';

let captured: Array<Record<string, unknown>> = [];

vi.mock('./rust_stream', () => ({
  openLineStream: async (_url: string, _headers: Record<string, string>, body: string) => {
    captured.push(JSON.parse(body) as Record<string, unknown>);
    return (async function* () {
      /* 空流：我们只看请求体 */
    })();
  },
}));

const { streamOpenAi } = await import('./openai');
const { streamAnthropic } = await import('./anthropic');
const { streamGemini } = await import('./gemini');

const IMG = 'data:image/jpeg;base64,QUJD'; // base64("ABC")

const base = {
  protocol: 'openai' as const,
  baseUrl: 'https://api.x.com',
  apiKey: 'k',
  modelId: 'm',
  maxOutputTokens: 100,
  tools: [] as never[],
  signal: new AbortController().signal,
};

async function drain(gen: AsyncGenerator<unknown>): Promise<void> {
  for await (const _ of gen) {
    void _;
  }
}

describe('带图消息的序列化', () => {
  it('OpenAI：content 变成 [text, image_url]', async () => {
    captured = [];
    await drain(
      streamOpenAi({
        ...base,
        messages: [{ role: 'user', content: '看看这张图', images: [IMG] }],
      }),
    );
    const msgs = captured[0]?.messages as Array<{ role: string; content: unknown }>;
    const content = msgs[0]!.content as Array<Record<string, unknown>>;
    expect(Array.isArray(content)).toBe(true);
    expect(content[0]).toEqual({ type: 'text', text: '看看这张图' });
    expect(content[1]).toEqual({ type: 'image_url', image_url: { url: IMG } });
  });

  it('Anthropic：image block（base64 + media_type），并和前面的 tool_result 合并成一条 user', async () => {
    captured = [];
    await drain(
      streamAnthropic({
        ...base,
        protocol: 'anthropic',
        messages: [
          { role: 'tool', content: '{"saved":"a.png"}', toolCallId: 'call_1' },
          { role: 'user', content: '（window_capture 返回的图片）', images: [IMG] },
        ],
      }),
    );
    const msgs = captured[0]?.messages as Array<{ role: string; content: unknown }>;
    // 连续的 user 被合并成一条（Anthropic 要求角色交替）
    expect(msgs).toHaveLength(1);
    const blocks = msgs[0]!.content as Array<Record<string, unknown>>;
    expect(blocks[0]).toMatchObject({ type: 'tool_result', tool_use_id: 'call_1' });
    const image = blocks.find((b) => b.type === 'image') as Record<string, unknown>;
    expect(image).toBeTruthy();
    expect(image.source).toEqual({ type: 'base64', media_type: 'image/jpeg', data: 'QUJD' });
  });

  it('Gemini：inlineData part', async () => {
    captured = [];
    await drain(
      streamGemini({
        ...base,
        protocol: 'gemini',
        messages: [{ role: 'user', content: '看看这张图', images: [IMG] }],
      }),
    );
    const contents = captured[0]?.contents as Array<{ role: string; parts: Array<Record<string, unknown>> }>;
    const parts = contents[0]!.parts;
    expect(parts[0]).toEqual({ text: '看看这张图' });
    expect(parts[1]).toEqual({ inlineData: { mimeType: 'image/jpeg', data: 'QUJD' } });
  });

  it('没有 images 的消息保持纯文本（老路径不变）', async () => {
    captured = [];
    await drain(
      streamOpenAi({ ...base, messages: [{ role: 'user', content: '你好' }] }),
    );
    const msgs = captured[0]?.messages as Array<{ content: unknown }>;
    expect(msgs[0]!.content).toBe('你好');
  });
});

describe('data URL 解析', () => {
  it('拆出 mime 和 base64；坏数据返回 null', async () => {
    const { parseDataUrl } = await import('./image_data');
    expect(parseDataUrl('data:image/jpeg;base64,QUJD')).toEqual({
      mime: 'image/jpeg',
      data: 'QUJD',
    });
    expect(parseDataUrl('https://x/a.png')).toBeNull();
    expect(parseDataUrl('data:image/png,notbase64')).toBeNull();
    expect(parseDataUrl('')).toBeNull();
  });
});
