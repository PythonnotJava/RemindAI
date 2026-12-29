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
import { log } from '@/core/log';
import { transient } from './retry';

/** 输出预算降档阶梯：被拒后逐级下降 */
const MAX_TOKENS_LADDER = [64_000, 32_000, 16_384, 8_192, 4_096];

/** 每张模型卡记住「上游能接受的最大输出」，避免每次都撞一遍 */
const maxTokensCeiling = new Map<string, number>();

/**
 * 记忆键：**必须带上这次请求要的 maxOutputTokens**。
 *
 * 同一个模型会被三种量级的预算调用：主循环是卡片上的 384000、摘要是 2000、
 * 记忆抽取是 512。以前 key 只有 协议|baseUrl|modelId —— 摘要那次成功之后
 * 就把这个 key 的 ceiling 记成了 2000，主循环后面每个请求的 max_tokens
 * 都被压到 2000（思考型模型 2000 全被 reasoning 吃掉 → 空回复没工具调用
 * → 三次 stall 报「没有进展」）。各预算分开记，互不污染。
 */
function cardKey(req: LlmRequest): string {
  return `${req.protocol}|${req.baseUrl}|${req.modelId}|${req.maxOutputTokens}`;
}

/**
 * 重试退避：5s → 15s → 45s（3 次重试，总共约 1 分钟）。
 *
 * 以前是 0.5s / 1.5s / 3s —— 网关 502 / 503 多是后端一波抖动（上游过载），
 * 5 秒内大概率还没缓过来 → 3 次全撞 502，把一轮正在跑的任务打断成错误卡片。
 * 现在拉长到分钟级：502 / 503 / 504 / 429 / 传输层断线全都走这一套。
 */
const RETRY_DELAYS = [5_000, 15_000, 45_000];

/** 日志里的错误摘要：压成单行、截断（502 的响应体可能很长） */
function brief(message: string): string {
  const s = String(message ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  return s.length > 200 ? `${s.slice(0, 200)}…` : s;
}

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
      if (retry > 0) log('info', 'llm', `重试 ${retry} 次后成功`);
      return;
    } catch (err) {
      const e = err instanceof Error ? err : new Error(String(err));
      req.signal?.throwIfAborted();
      if (e.name === 'AbortError') throw e;

      // 用户已经看到内容了，不再重试
      if (emitted) throw e;

      const status = (e as Error & { status?: number }).status ?? Number(/^HTTP (\d{3})/.exec(e.message)?.[1]);
      if (status === 401 || status === 403) throw e;
      // 上下文超限：交给上层压缩
      if (looksLikeContextOverflow(e.message)) {
        throw new ContextOverflowError(e.message);
      }

      // max_tokens 被拒：降档重试
      if ((!status || status === 400 || status === 422) && looksLikeMaxTokensRejected(e.message)) {
        while (degrade < MAX_TOKENS_LADDER.length && MAX_TOKENS_LADDER[degrade]! >= maxTokens) degrade++;
        const next = MAX_TOKENS_LADDER[degrade++];
        if (next !== undefined && next < maxTokens) {
          log('warn', 'llm', `max_tokens=${maxTokens} 被拒，降档到 ${next} 重试：${brief(e.message)}`);
          maxTokens = next;
          continue;
        }
        throw new MaxTokensRejectedError(e.message);
      }

      // 鉴权/参数这类错误重试也没用，直接抛给用户看真实原因。
      // （401 重试 3 次只会让人以为"卡住了"，而且白白多打三次上游。）
      if (typeof status === 'number' && status >= 400 && !isRetryableStatus(status)) {
        throw e;
      }

      if (baseReq.agentAttempt || !transient(e)) throw e;
      // 传输层错误：退避重试
      const delay = RETRY_DELAYS[retry];
      if (delay !== undefined) {
        retry++;
        log(
          'warn',
          'llm',
          `请求失败（${brief(e.message)}） —— ${Math.round(delay / 1000)} 秒后第 ${retry}/${RETRY_DELAYS.length} 次重试`,
        );
        await sleep(delay, req.signal);
        continue;
      }

      log('error', 'llm', `重试 ${RETRY_DELAYS.length} 次仍失败：${brief(e.message)}`);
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
