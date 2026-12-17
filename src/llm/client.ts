// LLM 统一入口：协议分发 + 重试 + max_tokens 降档 + 上下文超限自愈
//
// 这三层自愈是 V1 里最有价值的部分，直接沿用思路并简化：
// 1. 传输层重试：只在「一个字都没吐出来」时触发，避免重复计费
// 2. max_tokens 被拒：按阶梯降档并记住天花板
// 3. 上下文超限：抛 ContextOverflowError 交给上层压缩后重试

import { streamOpenAi } from './openai';
import { streamAnthropic } from './anthropic';
import { streamGemini } from './gemini';
import type { LlmRequest, LlmStreamEvent } from './types';
import {
  ContextOverflowError,
  looksLikeContextOverflow,
  looksLikeMaxTokensRejected,
  isRetryableStatus,
  MaxTokensRejectedError,
} from './types';
import type { LlmProtocol } from '@/core/types';

/** 输出预算降档阶梯：被拒后逐级下降 */
const MAX_TOKENS_LADDER = [64_000, 32_000, 16_384, 8_192, 4_096];

/** 每张模型卡记住「上游能接受的最大输出」，避免每次都撞一遍 */
const maxTokensCeiling = new Map<string, number>();

function cardKey(req: LlmRequest): string {
  return `${req.protocol}|${req.baseUrl}|${req.modelId}`;
}

/** 重试预算：最多 3 次，退避 0.5s / 1.5s / 3s */
const RETRY_DELAYS = [500, 1500, 3000];

export function dispatchStream(req: LlmRequest): AsyncGenerator<LlmStreamEvent> {
  switch (req.protocol) {
    case 'anthropic':
      return streamAnthropic(req);
    case 'gemini':
      return streamGemini(req);
    case 'openai':
    default:
      return streamOpenAi(req);
  }
}

/**
 * 带自愈的流式调用。
 *
 * 注意：重试只在「尚未产生任何 token」时进行。一旦已经向下游吐过字，
 * 再重试会导致内容重复，因此直接抛出，由 UI 层决定是否让用户重来。
 */
export async function* streamWithRecovery(
  baseReq: LlmRequest,
): AsyncGenerator<LlmStreamEvent> {
  const key = cardKey(baseReq);
  const ceiling = maxTokensCeiling.get(key);
  let maxTokens = ceiling ?? baseReq.maxOutputTokens;
  let retry = 0;
  let degrade = 0;

  for (;;) {
    const req: LlmRequest = { ...baseReq, maxOutputTokens: maxTokens };
    let emitted = false;

    try {
      for await (const ev of dispatchStream(req)) {
        if (ev.type !== 'done') emitted = true;
        if (ev.type === 'done') {
          maxTokensCeiling.set(key, maxTokens);
        }
        yield ev;
      }
      return;
    } catch (err) {
      const e = err instanceof Error ? err : new Error(String(err));
      if (e.name === 'AbortError') throw e;

      // 用户已经看到内容了，不再重试
      if (emitted) throw e;

      // 上下文超限：交给上层压缩
      if (looksLikeContextOverflow(e.message)) {
        throw new ContextOverflowError(e.message);
      }

      // max_tokens 被拒：降档重试
      if (looksLikeMaxTokensRejected(e.message) && degrade < MAX_TOKENS_LADDER.length - 1) {
        degrade++;
        const next = MAX_TOKENS_LADDER[degrade] ?? 4096;
        if (next < maxTokens) {
          maxTokens = next;
          continue;
        }
        throw new MaxTokensRejectedError(e.message);
      }

      // 鉴权/参数这类错误重试也没用，直接抛给用户看真实原因。
      // （401 重试 3 次只会让人以为"卡住了"，而且白白多打三次上游。）
      const status = (e as Error & { status?: number }).status;
      if (typeof status === 'number' && status >= 400 && !isRetryableStatus(status)) {
        throw e;
      }

      // 传输层错误：退避重试
      const delay = RETRY_DELAYS[retry];
      if (delay !== undefined) {
        retry++;
        await sleep(delay, req.signal);
        continue;
      }

      throw e;
    }
  }
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('Aborted', 'AbortError'));
      return;
    }
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(new DOMException('Aborted', 'AbortError'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** 粗略 token 估算：CJK 约 1.5 字/token，ASCII 约 4 字符/token */
export type { LlmProtocol };
