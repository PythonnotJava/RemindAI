import { log } from '@/core/log';
import { streamWithRecovery } from './client';
import { acquire, transient, wait } from './retry';
import type { LlmRequest, LlmStreamEvent } from './types';

// 摘要和记忆是内部完整结果，不能把两次不完整的 JSON 或摘要拼到一起。
// 仅在整次请求完成后交给调用者。在此之前可以安全丢掉本次输出并有限重试。
export async function* bufferedResponse(
  request: LlmRequest, purpose: '摘要' | '记忆提取' | '宠物对话', enabled = true,
): AsyncGenerator<LlmStreamEvent> {
  const signal = request.signal ?? new AbortController().signal;
  const delays = purpose === '摘要' ? [5000, 15000] : [3000];
  const label = purpose + '-' + (++serial);
  for (let n = 0; ; n++) {
    signal.throwIfAborted();
    let release: (() => void) | undefined;
    let text = '';
    try {
      if (n) release = await acquire(request.baseUrl, signal);
      signal.throwIfAborted();
      for await (const ev of streamWithRecovery({ ...request, signal, agentAttempt: true })) {
        signal.throwIfAborted();
        release?.();
        release = undefined;
        if (ev.type === 'text') text += ev.text;
        if (ev.type !== 'done') continue;
        if (n) log('info', 'llm', `[${label}] 第 ${n} 次重试成功`);
        if (text || ev.text) yield { type: 'text', text: text || ev.text };
        yield ev.finishReason?.toLowerCase() === 'max_tokens' ? { ...ev, finishReason: 'length' } : ev;
        return;
      }
      throw new Error('读取响应失败：缺少结束帧');
    } catch (err) {
      release?.();
      release = undefined;
      signal.throwIfAborted();
      const e = err instanceof Error ? err : new Error(String(err));
      const ms = delays[n];
      if (e.name === 'AbortError') throw e;
      if (!transient(e) || !enabled || ms === undefined) {
        log('warn', 'llm', `[${label}] 请求失败，已重试 ${n} 次，未提交本次输出`);
        throw e;
      }
      log('warn', 'llm', `[${label}] 请求中断，重试 ${n + 1}/${delays.length}，丢弃未完成的输出`);
      await wait(ms + Math.floor(Math.random() * 500), signal);
    } finally {
      release?.();
    }
  }
}
let serial = 0;
