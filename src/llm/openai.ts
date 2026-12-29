// OpenAI 兼容协议客户端
//
// 覆盖绝大多数厂商与中转网关：/chat/completions + SSE delta。
// 关键处理：
// 1. 工具调用参数是分片流式下发的，需要按 index 聚合后再拼 JSON
// 2. 部分网关不下发 usage，需要容错
// 3. 前缀 /v1 的处理：用户可能填 https://x/v1 也可能填 https://x

import { SseParser } from './sse';
import { log } from '@/core/log';
import { openLineStream } from './rust_stream';
import type { LlmRequest, LlmStreamEvent, WireToolCall } from './types';
import { isRetryableStatus } from './types';
import { normalizeOpenAiUrl } from './urls';

export { normalizeOpenAiUrl };

interface ToolCallAccum {
  id: string;
  name: string;
  argsText: string;
}

export async function* streamOpenAi(req: LlmRequest): AsyncGenerator<LlmStreamEvent> {
  // 走 Rust 代发：webview 的 fetch 在本机拿不到外部网络
  const stream = await openLineStream(
    normalizeOpenAiUrl(req.baseUrl),
    {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${req.apiKey}`,
    },
    JSON.stringify({
      model: req.modelId,
      messages: req.messages.map((m) => {
        if (m.role === 'tool') {
          return { role: 'tool', tool_call_id: m.toolCallId, content: m.content };
        }
        if (m.role === 'assistant' && m.toolCalls?.length) {
          return {
            role: 'assistant',
            content: m.content || null,
            tool_calls: m.toolCalls.map((tc) => ({
              id: tc.id,
              type: 'function',
              function: { name: tc.name, arguments: tc.arguments },
            })),
          };
        }
        // 带图的消息：多模态 content 数组（文本 + image_url）
        if (m.images?.length) {
          return {
            role: m.role,
            content: [
              { type: 'text', text: m.content },
              ...m.images.map((url) => ({ type: 'image_url', image_url: { url } })),
            ],
          };
        }
        return { role: m.role, content: m.content };
      }),
      tools: req.tools.length
        ? req.tools.map((t) => ({
            type: 'function',
            function: { name: t.name, description: t.description, parameters: t.parameters },
          }))
        : undefined,
      max_tokens: req.maxOutputTokens,
      temperature: req.temperature ?? undefined,
      stream: true,
      stream_options: { include_usage: true },
    }),
    req.signal,
  );

  const parser = new SseParser();
  const tools = new Map<number, ToolCallAccum>();
  let text = '';
  let reasoning = '';
  let finishReason = 'stop';
  let promptTokens = 0;
  let completionTokens = 0;
  let cacheReadTokens: number | undefined;
  let cacheWriteTokens = 0;
  /** 收到过协议层的「说完了」信号（[DONE] / finish_reason）：之后再断就是正常收尾 */
  let sawDone = false;
  let finishSeen = false;

  try {
    for await (const chunk of stream) {
      for (const ev of parser.push(chunk)) {
        if (ev.data === '[DONE]') {
          sawDone = true;
          continue;
        }

        let json: Record<string, unknown>;
        try {
          json = JSON.parse(ev.data) as Record<string, unknown>;
        } catch {
          continue; // 半包/非 JSON 心跳，跳过
        }

        const usage = json.usage as
          | {
              prompt_tokens?: number;
              completion_tokens?: number;
              // OpenAI：prompt_tokens_details.cached_tokens
              prompt_tokens_details?: { cached_tokens?: number };
              // DeepSeek / 部分中转：prompt_cache_hit_tokens / prompt_cache_miss_tokens
              prompt_cache_hit_tokens?: number;
              prompt_cache_miss_tokens?: number;
            }
          | undefined;
        if (usage) {
          promptTokens = usage.prompt_tokens ?? promptTokens;
          completionTokens = usage.completion_tokens ?? completionTokens;
          // prompt_tokens 已经含缓存命中的那部分；这里单独记一笔，才能算出命中率
          const hit =
            usage.prompt_tokens_details?.cached_tokens ?? usage.prompt_cache_hit_tokens;
          if (typeof hit === 'number' && hit >= 0) cacheReadTokens = hit;
        }

        const choices = json.choices as
          | Array<{
              delta?: {
                content?: string | null;
                reasoning_content?: string | null;
                tool_calls?: Array<{
                  index: number;
                  id?: string;
                  function?: { name?: string; arguments?: string };
                }>;
              };
              finish_reason?: string | null;
            }>
          | undefined;
        const choice = choices?.[0];
        if (!choice) continue;

        if (choice.finish_reason) {
          finishReason = choice.finish_reason;
          finishSeen = true;
        }

        const delta = choice.delta;
        if (!delta) continue;

        if (delta.reasoning_content) {
          reasoning += delta.reasoning_content;
          yield { type: 'reasoning', text: delta.reasoning_content };
        }
        if (delta.content) {
          text += delta.content;
          yield { type: 'text', text: delta.content };
        }
        if (delta.tool_calls) {
          for (const tc of delta.tool_calls) {
            const idx = tc.index ?? 0;
            let acc = tools.get(idx);
            if (!acc) {
              acc = { id: '', name: '', argsText: '' };
              tools.set(idx, acc);
            }
            if (tc.id) acc.id = tc.id;
            if (tc.function?.name) acc.name += tc.function.name;
            if (tc.function?.arguments) acc.argsText += tc.function.arguments;
          }
        }
      }
    }
  } catch (err) {
    // 网关发完最后一帧常常直接掐连接（没发 TLS close_notify）→ rustls 报 UnexpectedEof。
    // 只要已经收到协议层的「说完了」信号，这就是正常结束，别把一次成功的请求报成「连接中断」。
    if (!sawDone && !finishSeen) throw err;
    try {
      log('debug', 'agent', '流在收完后被对端掐断（无 close_notify），按正常结束处理');
    } catch {
      /* 记日志不能影响流 */
    }
  }

  if (req.agentAttempt && !sawDone && !finishSeen) throw new Error('读取响应失败：流提前结束，缺少完成标记');
  if (req.agentAttempt && tools.size) {
    if (finishReason === 'length') throw new Error('工具参数超过输出上限，已阻止执行');
    for (const tool of tools.values()) {
      try {
        const args = JSON.parse(tool.argsText);
        if (!tool.name || !args || typeof args !== 'object' || Array.isArray(args)) throw new Error();
      } catch { throw new Error('工具参数不完整，已阻止执行'); }
    }
  }
  const toolCalls: WireToolCall[] = [...tools.entries()]
    .sort((a, b) => a[0] - b[0])
    .filter(([, v]) => v.name)
    .map(([idx, v]) => ({
      id: v.id || `call_${idx}`,
      name: v.name,
      arguments: repairJson(v.argsText),
    }));

  yield {
    type: 'done',
    text,
    reasoning,
    toolCalls,
    finishReason,
    promptTokens,
    completionTokens,
    cacheReadTokens,
    cacheWriteTokens,
  };
}

/**
 * 修复模型常见的不完整 JSON：尾逗号、缺右括号、被截断。
 * 这是 V1 里迭代出来的实用逻辑，直接沿用。
 */
export function repairJson(raw: string): string {
  const text = raw.trim();
  if (!text) return '{}';
  try {
    JSON.parse(text);
    return text;
  } catch {
    // 逐级修补：去尾逗号 → 补括号
    let candidate = text.replace(/,\s*$/, '');
    const open = (candidate.match(/{/g) ?? []).length;
    const close = (candidate.match(/}/g) ?? []).length;
    const openB = (candidate.match(/\[/g) ?? []).length;
    const closeB = (candidate.match(/]/g) ?? []).length;
    candidate += ']'.repeat(Math.max(0, openB - closeB));
    candidate += '}'.repeat(Math.max(0, open - close));
    try {
      JSON.parse(candidate);
      return candidate;
    } catch {
      return '{}';
    }
  }
}

export { isRetryableStatus };
