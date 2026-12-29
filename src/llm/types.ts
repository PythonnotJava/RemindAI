// LLM 层统一类型与流式事件
import type { LlmProtocol } from '@/core/types';

export interface LlmRequest {
  /** 主对话的网络重试由外层按轮管理，避免两层退避叠加。 */
  agentAttempt?: boolean;
  protocol: LlmProtocol;
  baseUrl: string;
  apiKey: string;
  modelId: string;
  messages: WireMessage[];
  tools: WireTool[];
  maxOutputTokens: number;
  temperature?: number;
  signal?: AbortSignal;
}

/** 线上消息：统一成 OpenAI 形状，由各协议适配器负责翻译 */
export interface WireMessage {
  /** 仅用于本地历史映射及识别自动插入的用户角色消息。 */
  sourceId?: string;
  synthetic?: boolean;
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  toolCalls?: WireToolCall[];
  toolCallId?: string;
  /**
   * 这条消息带的图片（data URL，如 `data:image/jpeg;base64,...`）。
   *
   * 只在模型支持图片时才有值（loop 决定要不要带）。三个协议各按自己的
   * 多模态格式序列化：OpenAI `content[].image_url` / Anthropic `image` block /
   * Gemini `inline_data`。
   */
  images?: string[];
}

export interface WireToolCall {
  id: string;
  name: string;
  /** JSON 字符串，保持与 OpenAI 一致 */
  arguments: string;
}

export interface WireTool {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export type LlmStreamEvent =
  | { type: 'text'; text: string }
  | { type: 'reasoning'; text: string }
  | {
      type: 'done';
      text: string;
      reasoning: string;
      toolCalls: WireToolCall[];
      finishReason: string;
      promptTokens: number;
      completionTokens: number;
      /**
       * prompt 里有多少 token 是提供方缓存承接的（命中）。
       *
       * 各家字段名不同（OpenAI `prompt_tokens_details.cached_tokens` /
       * DeepSeek `prompt_cache_hit_tokens` / Anthropic `cache_read_input_tokens` /
       * Gemini `cachedContentTokenCount`）。未上报为 undefined，明确零命中为 0。
       */
      cacheReadTokens?: number;
      /** 本轮新写入缓存的 token（只有 Anthropic 会报 cache_creation_input_tokens） */
      cacheWriteTokens?: number;
    };

/** 上游返回的是否是「max_tokens 被拒」这类可降档错误 */
export class MaxTokensRejectedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MaxTokensRejectedError';
  }
}

/** 上下文超限 */
export class ContextOverflowError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ContextOverflowError';
  }
}

/**
 * 从错误文案中解析上游声明的上下文窗口大小。
 * 各家措辞不同，这里集中处理，避免散落在客户端里。
 */
export function parseContextLimitFromError(message: string): number | null {
  // 顺序很重要：先匹配那些"数字后面紧跟限制语义词"的模式，
  // 再匹配泛化的模式。否则 "prompt is too long: 210000 tokens > 200000 maximum"
  // 会错误地把实际用量 210000 当成上下文上限。
  const patterns = [
    /maximum context length is (\d+)/i,
    /context length of only (\d+) tokens/i,
    /(\d{4,7})\s*(?:tokens?\s*)?(?:maximum|max|limit|上限)/i,
    />\s*(\d{4,7})/,
    /context window[^0-9]{0,20}(\d{4,7})/i,
    /超过[^0-9]{0,10}(\d{4,7})/,
  ];
  for (const re of patterns) {
    const m = message.match(re);
    if (m?.[1]) {
      const n = Number.parseInt(m[1], 10);
      if (Number.isFinite(n) && n >= 1000) return n;
    }
  }
  return null;
}

export function looksLikeContextOverflow(message: string): boolean {
  return /context[ _]?(length|window)|too many tokens|prompt is too long|maximum context|超过.{0,6}(上下文|长度|token)/i.test(
    message,
  );
}

export function looksLikeMaxTokensRejected(message: string): boolean {
  return /max[ _]?tokens|max_output_tokens|maxOutputTokens|output limit/i.test(message);
}

/** 是否为可重试的瞬时错误 */
export function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 502 || status === 503 || status === 504 || status === 429;
}
