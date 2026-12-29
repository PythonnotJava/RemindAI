// Google Gemini 原生协议客户端
//
// generateContent / streamGenerateContent?alt=sse。
// 与 OpenAI 的主要差异：
// 1. 角色只有 user / model，system 走 systemInstruction
// 2. 工具调用是 functionCall part，且没有 id（自造一个）
// 3. 工具结果用 functionResponse part

import { SseParser } from './sse';
import { log } from '@/core/log';
import { openLineStream } from './rust_stream';
import type { LlmRequest, LlmStreamEvent, WireToolCall } from './types';
import { normalizeGeminiUrl } from './urls';
import { parseDataUrl } from './image_data';

export { normalizeGeminiUrl };

export async function* streamGemini(req: LlmRequest): AsyncGenerator<LlmStreamEvent> {
  const systemParts: string[] = [];
  const contents: Array<Record<string, unknown>> = [];

  for (const m of req.messages) {
    if (m.role === 'system') {
      systemParts.push(m.content);
      continue;
    }
    if (m.role === 'tool') {
      const callId = m.toolCallId ?? '';
      contents.push({
        role: 'user',
        parts: [
          {
            functionResponse: {
              // Gemini 的 functionResponse 用函数名而非调用 id 关联，
              // 我们在 id 里编码了名字，这里还原出来。
              name: callId.replace(/^gemini_call_/, ''),
              response: { result: m.content },
            },
          },
        ],
      });
      continue;
    }
    if (m.role === 'assistant' && m.toolCalls?.length) {
      const parts: Array<Record<string, unknown>> = [];
      if (m.content) parts.push({ text: m.content });
      for (const tc of m.toolCalls) {
        let args: unknown = {};
        try {
          args = JSON.parse(tc.arguments);
        } catch {
          args = {};
        }
        parts.push({ functionCall: { name: tc.name, args } });
      }
      contents.push({ role: 'model', parts });
      continue;
    }
    // 带图的消息：parts = text + inlineData（Gemini 的图片是 inline_data）
    const parts: Array<Record<string, unknown>> = [];
    if (m.content) parts.push({ text: m.content });
    for (const u of m.images ?? []) {
      const p = parseDataUrl(u);
      if (p) parts.push({ inlineData: { mimeType: p.mime, data: p.data } });
    }
    contents.push({
      role: m.role === 'assistant' ? 'model' : 'user',
      parts: parts.length > 0 ? parts : [{ text: m.content }],
    });
  }

  // 走 Rust 代发：webview 的 fetch 在本机拿不到外部网络
  const stream = await openLineStream(
    normalizeGeminiUrl(req.baseUrl, req.modelId, req.apiKey),
    { 'Content-Type': 'application/json' },
    JSON.stringify({
      contents,
      systemInstruction: systemParts.length
        ? { parts: [{ text: systemParts.join('\n\n') }] }
        : undefined,
      tools: req.tools.length
        ? [
            {
              functionDeclarations: req.tools.map((t) => ({
                name: t.name,
                description: t.description,
                parameters: t.parameters,
              })),
            },
          ]
        : undefined,
      generationConfig: {
        maxOutputTokens: req.maxOutputTokens,
        temperature: req.temperature ?? undefined,
      },
    }),
    req.signal,
  );

  const parser = new SseParser();
  const toolCalls: WireToolCall[] = [];
  let text = '';
  let finishReason = 'STOP';
  let promptTokens = 0;
  let completionTokens = 0;
  /** 缓存命中（Gemini 走隐式缓存，用量里报 cachedContentTokenCount） */
  let cacheReadTokens: number | undefined;
  /** 收到过 candidates[0].finishReason：再看断开就当正常收尾 */
  let finishSeen = false;

  try {
    for await (const chunk of stream) {
      for (const ev of parser.push(chunk)) {
        let json: Record<string, unknown>;
        try {
          json = JSON.parse(ev.data) as Record<string, unknown>;
        } catch {
          continue;
        }

        const usage = json.usageMetadata as
          | {
              promptTokenCount?: number;
              candidatesTokenCount?: number;
              cachedContentTokenCount?: number;
            }
          | undefined;
        if (usage) {
          promptTokens = usage.promptTokenCount ?? promptTokens;
          completionTokens = usage.candidatesTokenCount ?? completionTokens;
          // promptTokenCount 已含缓存命中的部分；单独记一笔才能算命中率
          if (typeof usage.cachedContentTokenCount === 'number') {
            cacheReadTokens = usage.cachedContentTokenCount;
          }
        }

        const candidates = json.candidates as
          | Array<{
              content?: { parts?: Array<Record<string, unknown>> };
              finishReason?: string;
            }>
          | undefined;
        const cand = candidates?.[0];
        if (!cand) continue;
        if (cand.finishReason) {
          finishReason = cand.finishReason;
          finishSeen = true;
        }

        for (const part of cand.content?.parts ?? []) {
          const t = part.text as string | undefined;
          if (typeof t === 'string' && t) {
            text += t;
            yield { type: 'text', text: t };
          }
          const fc = part.functionCall as
            | { name?: string; args?: Record<string, unknown> }
            | undefined;
          if (fc?.name) {
            const id = `gemini_call_${toolCalls.length}`;
            toolCalls.push({
              id,
              name: fc.name,
              arguments: JSON.stringify(fc.args ?? {}),
            });
          }
        }
      }
    }
  } catch (err) {
    // Gemini 的最后一帧带 finishReason；收到之后被掐连接不算断线。
    if (!finishSeen) throw err;
    try {
      log('debug', 'agent', '流在收完后被对端掐断（无 close_notify），按正常结束处理');
    } catch {
      /* 记日志不能影响流 */
    }
  }

  if (req.agentAttempt && !finishSeen) throw new Error('读取响应失败：流提前结束，缺少完成标记');
  if (req.agentAttempt && toolCalls.length && finishReason === 'MAX_TOKENS') {
    throw new Error('工具参数超过输出上限，已阻止执行');
  }
  yield {
    type: 'done',
    text,
    reasoning: '',
    toolCalls,
    finishReason,
    promptTokens,
    completionTokens,
    cacheReadTokens,
  };
}
