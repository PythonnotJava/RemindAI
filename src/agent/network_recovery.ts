import { log } from '@/core/log';
import { streamWithRecovery } from '@/llm/client';
import { acquire, transient, wait } from "@/llm/retry";
import { ContextOverflowError, type LlmRequest, type LlmStreamEvent } from '@/llm/types';
import { estimateText } from './context';

export interface NetworkRecovery {
  sessionId: string;
  runId: string;
  enabled: () => boolean;
  onWait: (attempt: number, seconds: number) => void;
  onReconnect: () => void;
}

const delays = [5, 15, 30, 60, 120];
let sequence = 0;

export function backgroundRecovery(sessionId: string, enabled: () => boolean): NetworkRecovery {
  return { sessionId, runId: 'bg', enabled, onWait: () => {}, onReconnect: () => {} };
}

// 有些网关会从头重放正文。只消去确切匹配的前缀或较长的尾部重叠。
function trimReplay(prior: string, incoming: string, done: boolean) {
  if (!prior) return incoming;
  if (incoming.startsWith(prior)) return incoming.slice(prior.length);
  if (!done && prior.startsWith(incoming)) return null;
  const tail = prior.slice(-2048);
  if (!done && incoming.length < 2048 && tail.includes(incoming)) return null;
  for (let n = Math.min(tail.length, incoming.length); n >= 12; n--) {
    if (tail.endsWith(incoming.slice(0, n))) return incoming.slice(n);
  }
  return incoming;
}

/** 只恢复未完成的推理请求。工具调度在完整 done 之后，由原循环执行一次。 */
export async function* streamAgentTurn(
  request: LlmRequest, policy: NetworkRecovery | undefined, remaining: number,
): AsyncGenerator<LlmStreamEvent> {
  if (!policy) return yield* streamWithRecovery(request);
  const signal = request.signal ?? new AbortController().signal;
  const id = `[会话 ${policy.sessionId} / 请求 ${policy.runId}-${++sequence}]`;
  let text = '';
  let retry = 0;
  const instruction = '上一条助手回复因网络中断未完成。请只续写尚未输出的部分，不要重复已有正文或已经完成的工具操作。若工具调用尚未发送完整，请重新发送完整参数。';
  for (;;) {
    signal.throwIfAborted();
    const previous = text;
    const continuation = Boolean(previous.trim());
    const budget = continuation ? Math.min(request.maxOutputTokens,
      Math.floor(remaining - estimateText(previous) - estimateText(instruction) - 16)) : request.maxOutputTokens;
    if (budget <= 0) throw new Error('上下文不足以自动续写，请点「继续」重新整理上下文');
    const req: LlmRequest = {
      ...request, signal, agentAttempt: true, maxOutputTokens: budget,
      messages: continuation ? [...request.messages,
        { role: 'assistant', content: previous },
        { role: 'user', synthetic: true, content: instruction }] : request.messages,
    };
    let release: (() => void) | undefined;
    let pending = '';
    let comparing = continuation;
    let stage = '等待响应';
    try {
      if (retry) {
        release = await acquire(request.baseUrl, signal);
        signal.throwIfAborted();
        policy.onReconnect();
      }
      for await (const ev of streamWithRecovery(req)) {
        signal.throwIfAborted();
        release?.();
        release = undefined;
        if (ev.type === 'reasoning') {
          stage = '思考';
          yield ev;
          continue;
        }
        if (ev.type === 'text') stage = '正文';
        pending += ev.type === 'text' ? ev.text : '';
        const delta = comparing ? trimReplay(previous, pending, ev.type === 'done') : pending;
        if (delta === null) continue;
        if (pending) comparing = false;
        pending = '';
        if (delta) {
          text += delta;
          yield { type: 'text', text: delta };
        }
        if (ev.type === 'done') {
          if (retry) log('info', 'llm', `${id} 第 ${retry} 次重连成功，收到完整响应`);
          yield { ...ev, text };
          return;
        }
      }
      throw new Error('读取响应失败：流提前结束');
    } catch (err) {
      release?.();
      release = undefined;
      signal.throwIfAborted();
      const e = err instanceof Error ? err : new Error(String(err));
      if (e.name === 'AbortError') throw e;
      if (e instanceof ContextOverflowError && text) throw new Error('续写时上下文超限，请点「继续」');
      const delay = delays[retry];
      if (e.message.includes('工具参数')) stage = '工具参数';
      if (!transient(e) || !policy.enabled() || delay === undefined) {
        log('error', 'llm', `${id} ${stage}阶段停止，已重连 ${retry} 次`);
        throw e;
      }
      const seconds = Math.round(delay * (1 + Math.random() * 0.15));
      retry++;
      const reason = e.message.replace(/https?:\/\/\S+/g, '').slice(0, 140);
      log('warn', 'llm', `${id} ${stage}中断，保留正文 ${text.length} 字，${seconds} 秒后重连 ${retry}/5：${reason}`);
      policy.onWait(retry, seconds);
      await wait(seconds * 1000, signal);
      if (!policy.enabled()) throw e;
    } finally {
      release?.();
    }
  }
}
