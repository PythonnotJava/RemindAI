// 上下文压缩（compaction）。
//
// 为什么需要它：loop 原本预留了 compact 回调，但从来没人传 ——
// 整个会话被原样塞进请求，长对话必然撞窗口，撞了就 `上下文超限且压缩失败`，
// 对话直接断。这里补上真正的算法。
//
// 三种保真挡位（设置页的「上下文压缩」）决定**保留多少原文**：
//   compact   —— 最近 2 轮原文 + 极简摘要（最省 token）
//   balanced  —— 最近 4 轮原文 + 要点摘要（默认）
//   faithful  —— 最近 8 轮原文 + 结构化摘要（尽量不丢细节）

import type { LlmProtocol } from '@/core/types';
import type { WireMessage } from '@/llm/types';
import { streamWithRecovery } from '@/llm/client';

/** 各挡位保留的原文轮数（一个 user 消息算一轮的起点） */
export const KEEP_TURNS: Record<Fidelity, number> = {
  compact: 2,
  balanced: 4,
  faithful: 8,
};

export type Fidelity = 'compact' | 'balanced' | 'faithful';

/** token 估算：CJK 约 1.5 字/ token，ASCII 约 4 字符/ token */
export function estimateText(text: string): number {
  if (!text) return 0;
  let cjk = 0;
  let ascii = 0;
  for (const ch of text) {
    const c = ch.codePointAt(0) ?? 0;
    if (c >= 0x2e80) cjk++;
    else ascii++;
  }
  return Math.ceil(cjk / 1.5 + ascii / 4);
}

/** 估算一组线协议消息的 token 数 */
export function estimateMessagesTokens(messages: WireMessage[]): number {
  let total = 0;
  for (const m of messages) {
    total += estimateText(m.content ?? '') + 4;
    if (m.toolCalls) {
      for (const tc of m.toolCalls) total += estimateText(tc.arguments) + 8;
    }
  }
  return total;
}

export interface CompactOptions {
  fidelity: Fidelity;
  /** 压缩后期的目标 token（loop 传窗口的 30~35%） */
  targetTokens: number;
  /** 把一段消息压成文字摘要；由调用方提供（要发一次模型请求） */
  summarize: (head: WireMessage[], fidelity: Fidelity) => Promise<string>;
}

export interface CompactResult {
  messages: WireMessage[];
  /** 被摘要掉的原始消息条数（UI 用来显示「已压缩 N 条」） */
  dropped: number;
  /** 压缩前后估算值 */
  before: number;
  after: number;
}

/**
 * 找保留段的起点：从末尾往前数 N 个 user 消息。
 *
 * 不能把「assistant(带 toolCalls) + tool 结果」这一组切开 ——
 * 切开后协议层会报非法消息序列，请求直接失败。
 */
function tailStartIndex(messages: WireMessage[], keepTurns: number): number {
  let seen = 0;
  let start = messages.length;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === 'user') {
      seen++;
      if (seen >= keepTurns) {
        start = i;
        break;
      }
    }
  }
  if (start >= messages.length) start = 0;
  // 往前退到安全边界：不能以 tool 消息或孤立 assistant 开头
  while (start > 0) {
    const m = messages[start];
    if (!m) break;
    if (m.role === 'tool') {
      start--;
      continue;
    }
    if (m.role === 'assistant') {
      start--;
      continue;
    }
    break;
  }
  return start;
}

/** 把要压缩的头部渲染成给摘要模型的纯文本 */
export function renderForSummary(messages: WireMessage[]): string {
  const lines: string[] = [];
  for (const m of messages) {
    if (m.role === 'system') continue;
    if (m.role === 'user') {
      lines.push(`【用户】${(m.content ?? '').slice(0, 4000)}`);
    } else if (m.role === 'assistant') {
      const text = (m.content ?? '').slice(0, 2000);
      if (text.trim()) lines.push(`【助手】${text}`);
      for (const tc of m.toolCalls ?? []) {
        lines.push(`【助手调用工具】${tc.name}(${tc.arguments.slice(0, 400)})`);
      }
    } else if (m.role === 'tool') {
      lines.push(`【工具结果】${(m.content ?? '').slice(0, 600)}`);
    }
  }
  return lines.join('\n');
}

/** 各挡位的摘要指令 —— 这是「保真度」真正生效的地方 */
export function summaryInstruction(fidelity: Fidelity): string {
  if (fidelity === 'compact') {
    return [
      '把下面的对话压缩成不超过 8 条要点，只保留：用户的目标、已经确认的事实、当前进度。',
      '不要保留寒暄、重复内容和中间推理过程。用简洁的条目输出，不要客套话。',
    ].join('\n');
  }
  if (fidelity === 'faithful') {
    return [
      '把下面的对话整理成结构化摘要，尽量保留关键细节与原文措辞，按这些小标题输出：',
      '## 用户目标',
      '## 已完成（含关键命令/文件/结果）',
      '## 关键决策与理由',
      '## 未决问题 / 下一步',
      '## 重要原始信息（错误信息、路径、数值、接口名，逐条摘录）',
      '宁可长一些，也不要丢掉后续可能用到的细节。',
    ].join('\n');
  }
  return [
    '把下面的对话整理成要点摘要，按这些小标题输出：',
    '## 用户目标',
    '## 已完成',
    '## 未完成 / 下一步',
    '## 关键文件与命令',
    '保留具体路径、命令和错误信息，删掉寒暄与重复推理。',
  ].join('\n');
}

/**
 * 压缩上下文。
 *
 * 1. 保留开头的 system 消息（自动召回的注入内容不能丢）
 * 2. 按挡位保留最近 N 轮原文，其余走摘要
 * 3. 摘要后仍超目标，就从保留段里继续丢弃最旧的轮次（至少留 1 轮）
 */
export async function compactMessages(
  messages: WireMessage[],
  opts: CompactOptions,
): Promise<CompactResult> {
  const before = estimateMessagesTokens(messages);
  const systems: WireMessage[] = [];
  let rest = messages;
  while (rest.length > 0 && rest[0]?.role === 'system') {
    systems.push(rest[0]!);
    rest = rest.slice(1);
  }

  const start = tailStartIndex(rest, KEEP_TURNS[opts.fidelity]);
  const head = rest.slice(0, start);
  const tail = rest.slice(start);

  // 没东西可压：原样返回
  if (head.length === 0) {
    return { messages, dropped: 0, before, after: before };
  }

  let summary = (await opts.summarize(head, opts.fidelity)).trim();
  // 摘要为空 = 压缩失败。抛出去让 loop 的 try/catch 接住，
  // 原来的消息原样保留（宁可这次不压，也不能把历史删了）。
  if (!summary || summary.length < 8) {
    throw new Error('摘要为空，放弃本次压缩以保留历史');
  }
  const header =
    `[上下文摘要 · 已压缩 ${head.length} 条更早的消息` +
    (opts.fidelity === 'faithful' ? '，保留细节' : '') +
    ']';
  let compactedMsg: WireMessage = {
    role: 'system',
    content: `${header}\n${summary}`,
  };

  let keptTail = tail;
  let out = [...systems, compactedMsg, ...keptTail];
  // 保留段太大：逐步丢最旧的轮（摘要不动）
  let guard = 0;
  while (estimateMessagesTokens(out) > opts.targetTokens && guard < 8) {
    const nextStart = tailStartIndex(keptTail, Math.max(1, countTurns(keptTail) - 1));
    if (nextStart <= 0 || keptTail.length <= 1) break;
    keptTail = keptTail.slice(nextStart);
    out = [...systems, compactedMsg, ...keptTail];
    guard++;
  }

  // 砍完保留段还超，说明摘要本身太长 —— 截断摘要。
  // 模型通常把结论写在前半段，所以保留开头。
  if (estimateMessagesTokens(out) > opts.targetTokens) {
    const tailTokens = estimateMessagesTokens(keptTail);
    const systemTokens = estimateMessagesTokens(systems);
    const budget = Math.max(150, opts.targetTokens - tailTokens - systemTokens - 20);
    // 中文约 1.5 字/token，留点余量
    const chars = Math.max(200, Math.floor(budget * 1.4));
    if (summary.length > chars) {
      summary = `${summary.slice(0, chars)}\n（摘要过长，已截断）`;
      compactedMsg = { role: 'system', content: `${header}\n${summary}` };
      out = [...systems, compactedMsg, ...keptTail];
    }
  }

  return {
    messages: out,
    dropped: head.length,
    before,
    after: estimateMessagesTokens(out),
  };
}

/** 做摘要需要的模型端点（和主对话用同一张卡） */
export interface LlmTarget {
  protocol: LlmProtocol;
  baseUrl: string;
  apiKey: string;
  modelId: string;
  maxOutputTokens?: number;
}

/**
 * 用同一个模型把一段对话压成摘要。
 *
 * 走非工具、非流式展示的流请求：只收集 text，遇到第一个非 text 事件就停 ——
 * 摘要请求不该产生工具调用，也不该弹给人看。
 */
export async function summarizeWithModel(
  target: LlmTarget,
  head: WireMessage[],
  fidelity: Fidelity,
  signal?: AbortSignal,
): Promise<string> {
  const req: WireMessage[] = [
    { role: 'system', content: summaryInstruction(fidelity) },
    { role: 'user', content: renderForSummary(head) },
  ];
  let text = '';
  try {
    for await (const ev of streamWithRecovery({
      protocol: target.protocol,
      baseUrl: target.baseUrl,
      apiKey: target.apiKey,
      modelId: target.modelId,
      messages: req,
      tools: [],
      maxOutputTokens: fidelity === 'compact' ? 800 : 2000,
      signal: signal ?? new AbortController().signal,
    })) {
      if (ev.type === 'text') {
        text += ev.text;
      } else {
        break;
      }
    }
  } catch {
    // 摘要失败：返回空串，由 compactMessages 抛错并放弃这次压缩。
    // 绝不能拿空摘要去替换历史——那等于把前半段对话直接删掉。
  }
  return text.trim();
}

function countTurns(messages: WireMessage[]): number {
  return messages.filter((m) => m.role === 'user').length;
}
