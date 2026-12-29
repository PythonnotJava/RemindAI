// Anthropic 原生协议客户端
//
// /v1/messages + event-stream。与 OpenAI 的主要差异：
// 1. system 单独一个字段，不放在 messages 里
// 2. 工具调用是 content_block（type=tool_use），参数用 input_json_delta 流式下发
// 3. tool 结果用 role=user + content[type=tool_result]
// 4. max_tokens 是必填项

import { SseParser } from './sse';
import { log } from '@/core/log';
import { openLineStream } from './rust_stream';
import type { LlmRequest, LlmStreamEvent, WireToolCall } from './types';
import { repairJson } from './openai';
import { normalizeAnthropicUrl } from './urls';
import { parseDataUrl } from './image_data';

export { normalizeAnthropicUrl };

interface BlockAccum {
  initialInput?: unknown;
  type: string;
  id?: string;
  name?: string;
  text: string;
}

export async function* streamAnthropic(req: LlmRequest): AsyncGenerator<LlmStreamEvent> {
  // 拆分 system
  const systemParts: string[] = [];
  const convo: Array<Record<string, unknown>> = [];

  for (const m of req.messages) {
    if (m.role === 'system') {
      systemParts.push(m.content);
      continue;
    }
    if (m.role === 'tool') {
      convo.push({
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: m.toolCallId,
            content: m.content,
          },
        ],
      });
      continue;
    }
    if (m.role === 'assistant' && m.toolCalls?.length) {
      const blocks: Array<Record<string, unknown>> = [];
      if (m.content) blocks.push({ type: 'text', text: m.content });
      for (const tc of m.toolCalls) {
        let input: unknown = {};
        try {
          input = JSON.parse(tc.arguments);
        } catch {
          input = {};
        }
        blocks.push({ type: 'tool_use', id: tc.id, name: tc.name, input });
      }
      convo.push({ role: 'assistant', content: blocks });
      continue;
    }
    // 带图的消息：user 的 content blocks（text + image）
    if (m.images?.length) {
      const blocks: Array<Record<string, unknown>> = [];
      if (m.content) blocks.push({ type: 'text', text: m.content });
      for (const u of m.images) {
        const p = parseDataUrl(u);
        if (p) {
          blocks.push({
            type: 'image',
            source: { type: 'base64', media_type: p.mime, data: p.data },
          });
        }
      }
      if (blocks.length > 0) {
        convo.push({ role: 'user', content: blocks });
        continue;
      }
    }
    convo.push({ role: m.role, content: m.content });
  }

  // Anthropic 要求 assistant/user 交替，合并连续的相同角色
  const merged: Array<Record<string, unknown>> = [];
  for (const msg of convo) {
    const prev = merged[merged.length - 1];
    if (prev && prev.role === msg.role) {
      const pc = prev.content;
      const mc = msg.content;
      if (typeof pc === 'string' && typeof mc === 'string') {
        prev.content = `${pc}\n\n${mc}`;
        continue;
      }
      // 两边都是 content blocks（工具结果 + 图片）：拼成一条，别让 user 连出两条
      if (Array.isArray(pc) && Array.isArray(mc)) {
        prev.content = [...(pc as Array<Record<string, unknown>>), ...(mc as Array<Record<string, unknown>>)];
        continue;
      }
      // 一边 blocks、一边字符串：把字符串包成 text block 再拼。
      // 这条路径现在很常见：工具结果（blocks）后面跟着「自动状态快照」（字符串）。
      if (Array.isArray(pc) && typeof mc === 'string') {
        prev.content = [...(pc as Array<Record<string, unknown>>), { type: 'text', text: mc }];
        continue;
      }
      if (typeof pc === 'string' && Array.isArray(mc)) {
        prev.content = [{ type: 'text', text: pc }, ...(mc as Array<Record<string, unknown>>)];
        continue;
      }
    }
    {
      merged.push({ ...msg });
    }
  }

  // 走 Rust 代发：webview 的 fetch 在本机拿不到外部网络
  //
  // ── 提示词缓存断点 ────────────────────────────────────────────────
  //
  // Anthropic 不做隐式缓存：请求里不写 cache_control，cache_read_input_tokens
  // 恒为 0 —— 每条 40 万 token 的 prompt 都按全价算。三个断点（上限 4 个）：
  //   1) system 末尾  2) 最后一个工具定义  3) 最后一条消息的最后一个 block
  // 第 3 个是「滚动断点」：它随时往后挪，但上一轮的前缀照样能命中。
  const EPHEMERAL = { type: 'ephemeral' } as const;
  const systemText = systemParts.join('\n\n');

  /** 给最后一条消息的最后一个 block 打上缓存断点（字符串 content 要转成 block 数组） */
  const withTailBreakpoint = (
    msgs: Array<Record<string, unknown>>,
  ): Array<Record<string, unknown>> => {
    const last = msgs[msgs.length - 1];
    if (!last) return msgs;
    if (typeof last.content === 'string') {
      last.content = [{ type: 'text', text: last.content, cache_control: EPHEMERAL }];
      return msgs;
    }
    if (Array.isArray(last.content) && last.content.length > 0) {
      const blocks = [...(last.content as Array<Record<string, unknown>>)];
      blocks[blocks.length - 1] = { ...blocks[blocks.length - 1], cache_control: EPHEMERAL };
      last.content = blocks;
    }
    return msgs;
  };

  const stream = await openLineStream(
    normalizeAnthropicUrl(req.baseUrl),
    {
      'Content-Type': 'application/json',
      'x-api-key': req.apiKey,
      'anthropic-version': '2023-06-01',
    },
    JSON.stringify({
      model: req.modelId,
      max_tokens: req.maxOutputTokens,
      temperature: req.temperature ?? undefined,
      system: systemText
        ? [{ type: 'text', text: systemText, cache_control: EPHEMERAL }]
        : undefined,
      messages: withTailBreakpoint(merged.map((m) => ({ ...m }))),
      tools: req.tools.length
        ? req.tools.map((t, i) => ({
            name: t.name,
            description: t.description,
            input_schema: t.parameters,
            // 工具定义也进缓存（最后一个打点，盖住前面全部工具）
            ...(i === req.tools.length - 1 ? { cache_control: EPHEMERAL } : {}),
          }))
        : undefined,
      stream: true,
    }),
    req.signal,
  );

  const parser = new SseParser();
  const blocks = new Map<number, BlockAccum>();
  let text = '';
  let reasoning = '';
  let finishReason = 'end_turn';
  let promptTokens = 0;
  let completionTokens = 0;
  /** 缓存命中 / 写入（Anthropic 独有的 cache_* 计费桶） */
  let cacheReadTokens: number | undefined;
  let cacheWriteTokens = 0;
  /** 收到过协议层的「说完了」信号（message_delta.stop_reason / message_stop） */
  let sawStop = false;

  try {
    for await (const chunk of stream) {
      for (const ev of parser.push(chunk)) {
        let json: Record<string, unknown>;
        try {
          json = JSON.parse(ev.data) as Record<string, unknown>;
        } catch {
          continue;
        }

        const type = json.type as string | undefined;
        if (type === 'message_stop') {
          sawStop = true;
          continue;
        }

        if (type === 'message_start') {
          const usage = (
            json.message as {
              usage?: {
                input_tokens?: number;
                output_tokens?: number;
                cache_read_input_tokens?: number;
                cache_creation_input_tokens?: number;
              };
            }
          )?.usage;
          // Anthropic 的 input_tokens 只算「没命中缓存」的那部分；
          // 计费输入 = input + cache_read + cache_creation。上下文占用/预算要看总和。
          cacheReadTokens = usage?.cache_read_input_tokens ?? undefined;
          cacheWriteTokens = usage?.cache_creation_input_tokens ?? 0;
          promptTokens = (usage?.input_tokens ?? 0) + (cacheReadTokens ?? 0) + cacheWriteTokens;
          completionTokens = usage?.output_tokens ?? 0;
          continue;
        }

        if (type === 'content_block_start') {
          const idx = json.index as number;
          const block = json.content_block as BlockAccum & { input?: unknown };
          blocks.set(idx, {
            initialInput: block?.input,
            type: block?.type ?? 'text',
            id: block?.id,
            name: block?.name,
            text: '',
          });
          continue;
        }

        if (type === 'content_block_delta') {
          const idx = json.index as number;
          const delta = json.delta as {
            type?: string;
            text?: string;
            thinking?: string;
            partial_json?: string;
          };
          const acc = blocks.get(idx);
          if (!acc || !delta) continue;

          if (delta.type === 'text_delta' && delta.text) {
            acc.text += delta.text;
            text += delta.text;
            yield { type: 'text', text: delta.text };
          } else if (delta.type === 'thinking_delta' && delta.thinking) {
            reasoning += delta.thinking;
            yield { type: 'reasoning', text: delta.thinking };
          } else if (delta.type === 'input_json_delta' && delta.partial_json) {
            acc.text += delta.partial_json;
          }
          continue;
        }

        if (type === 'message_delta') {
          const delta = json.delta as { stop_reason?: string };
          if (delta?.stop_reason) {
            finishReason = delta.stop_reason;
            sawStop = true;
          }
          const usage = json.usage as { output_tokens?: number } | undefined;
          if (usage?.output_tokens) completionTokens = usage.output_tokens;
          continue;
        }

        if (type === 'error') {
          const e = json.error as { message?: string } | undefined;
          throw new Error(e?.message ?? '上游返回 error 事件');
        }
      }
    }
  } catch (err) {
    // 同 OpenAI：收完（message_delta.stop_reason / message_stop）之后被掐连接不算断线。
    if (!sawStop) throw err;
    try {
      log('debug', 'agent', '流在收完后被对端掐断（无 close_notify），按正常结束处理');
    } catch {
      /* 记日志不能影响流 */
    }
  }

  if (req.agentAttempt && !sawStop) throw new Error('读取响应失败：流提前结束，缺少完成标记');
  if (req.agentAttempt) {
    for (const block of blocks.values()) {
      if (block.type !== 'tool_use') continue;
      if (finishReason === 'max_tokens') throw new Error('工具参数超过输出上限，已阻止执行');
      try {
        const args = block.text ? JSON.parse(block.text) : block.initialInput;
        if (!block.name || !args || typeof args !== 'object' || Array.isArray(args)) throw new Error();
      } catch { throw new Error('工具参数不完整，已阻止执行'); }
    }
  }
  const toolCalls: WireToolCall[] = [...blocks.entries()]
    .sort((a, b) => a[0] - b[0])
    .filter(([, v]) => v.type === 'tool_use' && v.name)
    .map(([idx, v]) => ({
      id: v.id || `toolu_${idx}`,
      name: v.name as string,
      arguments: repairJson(v.text || JSON.stringify(v.initialInput ?? {})),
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
