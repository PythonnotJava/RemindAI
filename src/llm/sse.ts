// SSE 行解析器 —— 三个协议共用。
//
// 上游可能用 \n 或 \r\n，可能把 data: 写成 data:（带/不带空格），
// 也可能把一条事件拆到多个网络分片里。这里用累积缓冲区处理，
// 只按行切分，不假设分片边界与事件边界对齐。

export interface SseEvent {
  event?: string;
  data: string;
}

export class SseParser {
  private buffer = '';

  /** 喂入一个网络分片，返回其中已完整的事件 */
  push(chunk: string): SseEvent[] {
    this.buffer += chunk;
    const events: SseEvent[] = [];

    // 统一换行
    let idx: number;
    // 事件以空行分隔
    while ((idx = this.buffer.search(/\r?\n\r?\n/)) !== -1) {
      const raw = this.buffer.slice(0, idx);
      const sepMatch = this.buffer.slice(idx).match(/^\r?\n\r?\n/);
      this.buffer = this.buffer.slice(idx + (sepMatch?.[0].length ?? 2));

      const parsed = this.parseBlock(raw);
      if (parsed) events.push(parsed);
    }
    return events;
  }

  private parseBlock(raw: string): SseEvent | null {
    let event: string | undefined;
    const dataLines: string[] = [];

    for (const line of raw.split(/\r?\n/)) {
      if (!line || line.startsWith(':')) continue; // 注释/心跳
      const colon = line.indexOf(':');
      const field = colon === -1 ? line : line.slice(0, colon);
      let value = colon === -1 ? '' : line.slice(colon + 1);
      if (value.startsWith(' ')) value = value.slice(1);

      if (field === 'event') event = value;
      else if (field === 'data') dataLines.push(value);
    }

    if (dataLines.length === 0) return null;
    return event === undefined
      ? { data: dataLines.join('\n') }
      : { event, data: dataLines.join('\n') };
  }
}

/**
 * 把 fetch 的 Response body 转成逐块字符串的异步迭代器。
 * 不依赖 TextDecoderStream（部分 WebView 内核版本缺失）。
 */
export async function* readChunks(
  body: ReadableStream<Uint8Array>,
): AsyncGenerator<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder('utf-8');
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) yield decoder.decode(value, { stream: true });
    }
    const tail = decoder.decode();
    if (tail) yield tail;
  } finally {
    reader.releaseLock();
  }
}
