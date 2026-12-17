// 「收完再被掐连接」不能被当成断线。
//
// 真实事故（direct.wcnmb.fun 网关）：流该发的都发完了（含 [DONE] / finish_reason），
// 然后对端直接关掉套接字、没发 TLS close_notify → rustls 报 UnexpectedEof →
// 我们把一次**成功**的请求报成「连接中断，请求没发出去」，界面弹错误条、循环被中断。
//
// 修法：只要已经收到协议层的「说完了」信号（OpenAI 的 finish_reason / [DONE]、
// Anthropic 的 message_delta.stop_reason / message_stop、Gemini 的 finishReason），
// 之后的读取错误就当正常结束；没收到过信号才照样抛（真截断仍要报）。

import { describe, expect, it, vi } from 'vitest';

let lines: string[] = [];
let breakAtEnd = true;

vi.mock('./rust_stream', () => ({
  openLineStream: async () => {
    return (async function* () {
      for (const line of lines) yield line;
      if (breakAtEnd) {
        throw new Error(
          '读取响应失败：peer closed connection without sending TLS close_notify: ' +
            'https://docs.rs/rustls/latest/rustls/manual/_03_howto/index.html#unexpected-eof',
        );
      }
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
};

async function collect<T>(gen: AsyncGenerator<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const ev of gen) out.push(ev);
  return out;
}

const doneOf = (events: Array<{ type: string }>) =>
  events.find((e) => e.type === 'done') as
    | { type: 'done'; text: string; finishReason: string; toolCalls: unknown[] }
    | undefined;

describe('流收完之后被掐连接 → 按正常结束', () => {
  it('OpenAI：收到 finish_reason / [DONE] 后断开，不抛错，done 带着完整文本', async () => {
    lines = [
      'data: {"choices":[{"delta":{"content":"你好"},"finish_reason":null}]}\n\n',
      'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n',
      'data: [DONE]\n\n',
    ];
    breakAtEnd = true;
    const events = await collect(streamOpenAi({ ...base, messages: [] }));
    const text = events
      .filter((e) => e.type === 'text')
      .map((e) => (e as { text: string }).text)
      .join('');
    expect(text).toBe('你好');
    expect(doneOf(events)?.finishReason).toBe('stop');
  });

  it('OpenAI：没收到过任何收尾信号就断开 → 仍然抛错（真截断不能当成功）', async () => {
    lines = ['data: {"choices":[{"delta":{"content":"半截"},"finish_reason":null}]}\n\n'];
    breakAtEnd = true;
    await expect(collect(streamOpenAi({ ...base, messages: [] }))).rejects.toThrow(/close_notify|读取响应失败/);
  });

  it('Anthropic：message_stop 之后断开，不抛错', async () => {
    lines = [
      'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text"}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"你好"}}\n\n',
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}\n\n',
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ];
    breakAtEnd = true;
    const events = await collect(streamAnthropic({ ...base, protocol: 'anthropic', messages: [] }));
    expect(doneOf(events)?.finishReason).toBe('end_turn');
  });

  it('Anthropic：没有 stop 信号就断开 → 抛错', async () => {
    lines = [
      'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text"}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"半截"}}\n\n',
    ];
    breakAtEnd = true;
    await expect(
      collect(streamAnthropic({ ...base, protocol: 'anthropic', messages: [] })),
    ).rejects.toThrow();
  });

  it('Gemini：finishReason 之后断开，不抛错', async () => {
    lines = [
      'data: {"candidates":[{"content":{"parts":[{"text":"你好"}]},"finishReason":"STOP"}]}\n\n',
    ];
    breakAtEnd = true;
    const events = await collect(streamGemini({ ...base, protocol: 'gemini', messages: [] }));
    expect(doneOf(events)?.finishReason).toBe('STOP');
  });

  it('正常结束（流没有断）不受影响', async () => {
    lines = ['data: {"choices":[{"delta":{"content":"好"},"finish_reason":"stop"}]}\n\n', 'data: [DONE]\n\n'];
    breakAtEnd = false;
    const events = await collect(streamOpenAi({ ...base, messages: [] }));
    expect(doneOf(events)).toBeTruthy();
  });
});
