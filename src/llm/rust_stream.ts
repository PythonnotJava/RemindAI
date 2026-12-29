// 由 Rust 代发的流式请求。
//
// 背景：本机 WebView2 拿不到任何外部网络（连 example.com 都 Failed to fetch，
// 关掉 CSP 也一样），而 Rust 的 ureq 正常。所以 LLM 流式请求改由 Rust 发，
// 这里把「一行一行推过来」的事件重新包装成 AsyncIterable<string>，
// 上层解析逻辑（SseParser）一行都不用改。
//
// 每条流一个 id，事件统一走 `llm://stream`，按 id 分发到各自的队列。

import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';

interface StreamPayload {
  id: string;
  line?: string;
  error?: string;
  done?: boolean;
}

interface Envelope<T> {
  ok: boolean;
  data: T | null;
  error: string | null;
}

interface Queue {
  push: (line: string) => void;
  fail: (err: Error) => void;
  end: () => void;
}

const queues = new Map<string, Queue>();
let listenerReady: Promise<void> | null = null;

function ensureListener(): Promise<void> {
  if (listenerReady) return listenerReady;
  listenerReady = listen<StreamPayload>('llm://stream', (ev) => {
    const p = ev.payload;
    const q = queues.get(p.id);
    if (!q) return;
    if (p.error) {
      queues.delete(p.id);
      const err = new Error(p.error);
      // 上层（client.ts）靠 status 判断能不能重试，这里从 "HTTP 401: ..." 里还原
      const m = /^HTTP (\d{3})/.exec(p.error);
      if (m) (err as Error & { status?: number }).status = Number(m[1]);
      q.fail(err);
      return;
    }
    if (p.done) {
      queues.delete(p.id);
      q.end();
      return;
    }
    if (typeof p.line === 'string') q.push(`${p.line}\n`);
  }).then(() => undefined);
  return listenerReady;
}

function newId(): string {
  return `s${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * 发起一次流式请求，返回逐行文本的异步可迭代对象。
 *
 * 抛错语义与 fetch 版一致：非 2xx 会 throw（带 HTTP 状态与响应片段），
 * 这样上层的重试/降档逻辑不需要改。
 */
export async function openLineStream(
  url: string,
  headers: Record<string, string>,
  body: string,
  signal?: AbortSignal,
): Promise<AsyncIterable<string>> {
  if (signal?.aborted) throw new DOMException('aborted', 'AbortError');
  await ensureListener();
  signal?.throwIfAborted();

  const id = newId();
  const buffer: string[] = [];
  const state = { error: null as Error | null, finished: false };
  let wake: (() => void) | null = null;

  const notify = () => {
    const w = wake;
    wake = null;
    w?.();
  };

  queues.set(id, {
    push(line) {
      buffer.push(line);
      notify();
    },
    fail(err) {
      state.error = err;
      state.finished = true;
      notify();
    },
    end() {
      state.finished = true;
      notify();
    },
  });

  const abort = () => {
    queues.delete(id);
    state.finished = true;
    notify();
    void invoke('llm_stream_abort', { id }).catch(() => undefined);
  };
  signal?.addEventListener('abort', abort, { once: true });

  const res = await invoke<Envelope<boolean>>('llm_stream', { id, url, headers, body }).catch(e => {
    queues.delete(id);
    signal?.removeEventListener('abort', abort);
    throw e;
  });
  if (signal?.aborted) {
    abort();
    signal.throwIfAborted();
  }
  if (!res?.ok) {
    queues.delete(id);
    signal?.removeEventListener('abort', abort);
    throw new Error(res?.error ?? '发起流式请求失败');
  }

  return {
    async *[Symbol.asyncIterator]() {
      try {
        for (;;) {
          if (signal?.aborted) throw new DOMException('aborted', 'AbortError');

          const next = buffer.shift();
          if (next !== undefined) {
            yield next;
            continue;
          }

          if (state.error) throw state.error;
          if (state.finished) return;
          if (wake) continue; // 同一 tick 已有人等，避免覆盖

          await new Promise<void>((resolve) => {
            wake = resolve;
          });
        }
      } finally {
        signal?.removeEventListener('abort', abort);
        queues.delete(id);
        if (!state.finished) abort();
      }
    },
  };
}
