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
import type { WireMessage, WireTool } from '@/llm/types';
import { bufferedResponse } from '@/llm/buffered';
import { cacheUsageLog } from '@/llm/cache_usage';
import { log } from '@/core/log';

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
    total += estimateText(m.content ?? '') + 4 + estimateText(m.toolCallId ?? '');
    // 图片计费依模型及分辨率而异，预留独立预算，避免按 base64 字符数计费。
    total += (m.images?.length ?? 0) * 2048;
    if (m.toolCalls) {
      for (const tc of m.toolCalls) total += estimateText(JSON.stringify(tc)) + 8;
    }
  }
  return total;
}

export function estimateTools(tools: WireTool[]): number {
  return tools.length ? estimateText(JSON.stringify(tools)) + tools.length * 16 : 0;
}

/** 仅裁剪当前请求，优先保留指令、最新用户任务和最近完整的调用/结果组。 */
export function recentContext(messages: WireMessage[], limit: number, target = limit): WireMessage[] {
  let user = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (m.role === 'user' && !m.synthetic) { user = i; break; }
  }
  const systems = messages.filter(m => m.role === 'system');
  if (user < 0) throw new Error('上下文超限，缺少可安全保留的用户消息');
  const latest = messages[user]!;
  const notice: WireMessage = { role: 'system', content: '部分历史因上下文限制暂时省略。需要时请重新读取资料，先核实已执行操作，避免重复执行。' };
  const out = [...systems, notice, latest];
  const required = estimateMessagesTokens(out);
  let left = limit - required;
  if (left < 0) throw new Error('上下文超限：系统提示、工具或最新消息过长，请缩小附件或减少工具后重试');
  // 软目标用于限制旧历史，必要指令和当前任务可以使用剩余的安全窗口。
  left = Math.min(left, Math.max(0, target - required));
  // 始终以完整消息组为单位保留后缀，不能留下孤立的 tool 结果。
  let start = messages.length;
  const preview: WireMessage[] = [];
  while (start > user + 1) {
    let i = start - 1;
    while (i > user && messages[i]!.role === 'tool') i--;
    if (i <= user || (i < start - 1 && !messages[i]!.toolCalls?.length)) break;
    const cost = estimateMessagesTokens(messages.slice(i, start));
    if (cost > left) {
      // 一个 UI 回合可包含数千个工具结果。用只读文本摘录保留最近进展，
      // 不伪造或截断协议中的 JSON 参数，不让模型误以为工具从未执行过。
      const calls = messages[i]!.toolCalls;
      if (calls?.length) {
        const lines = calls.slice(-8).map((call, n) => {
          const result = messages[i + 1 + Math.max(0, calls.length - 8) + n];
          const text = result?.toolCallId === call.id ? result.content.slice(0, 360) : '';
          return call.name + ': ' + text;
        });
        const excerpt: WireMessage = { role: 'assistant', content: '[近期工具结果摘录，部分省略]\n' + lines.join('\n') };
        const size = estimateMessagesTokens([excerpt]);
        if (size <= left) { preview.push(excerpt); left -= size; }
      }
      break;
    }
    left -= cost;
    start = i;
  }
  // 还有余量时按整轮向前恢复，避免「继续」丢掉上一轮的任务。
  let first = user;
  while (first > 0) {
    let i = first - 1;
    while (i >= 0 && (messages[i]!.role !== 'user' || messages[i]!.synthetic)) i--;
    if (i < 0) break;
    const cost = estimateMessagesTokens(messages.slice(i, first));
    if (cost > left) break;
    left -= cost;
    first = i;
  }
  return [...systems, notice, ...messages.slice(first, user + 1).filter(m => m.role !== 'system'),
    ...preview, ...messages.slice(start).filter(m => m.role !== 'system')];
}

export interface CompactOptions {
  fidelity: Fidelity;
  incremental?: boolean;
  /** 压缩后期的目标 token（loop 传窗口的 30~35%） */
  targetTokens: number;
  /** 把一段消息分块压成文字摘要。 */
  summarize: (head: WireMessage[], fidelity: Fidelity) => Promise<string>;
}

export interface CompactResult {
  summarizedIds?: string[];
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
    if (messages[i]?.role === 'user' && !messages[i]?.synthetic) {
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
      const text = m.content.startsWith('[上下文摘要') ? m.content : (m.content ?? '').slice(0, 2000);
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

  let keep = KEEP_TURNS[opts.fidelity];
  let start = tailStartIndex(rest, keep);
  while (keep > 1 && estimateMessagesTokens(rest.slice(start)) > opts.targetTokens) {
    start = tailStartIndex(rest, --keep);
  }
  const head = rest.slice(0, start);
  const tail = rest.slice(start);

  // 没东西可压：原样返回
  if (head.length === 0) {
    return { messages, dropped: 0, before, after: before };
  }

  // 再次压缩时合并上一次的摘要，避免一直携带旧摘要或缓存错版本。
  const previous = systems.filter(m => m.content.startsWith('[上下文摘要'));
  const input: WireMessage[] = [
    ...previous.map(m => ({ role: 'assistant' as const, content: m.content })), ...head,
  ];
  for (const m of previous) systems.splice(systems.indexOf(m), 1);
  // 旧摘要能装下时只发新增部分，避免每轮改写旧结论。预算不足才合并重压。
  const available = opts.targetTokens - estimateMessagesTokens(systems) - estimateMessagesTokens(tail) - 80;
  const append = opts.incremental && previous.length > 0 && estimateMessagesTokens(previous) <= available / 2;
  let summary = (await opts.summarize(append ? head : input, opts.fidelity)).trim();
  if (append && summary.length >= 8) {
    const earlier = previous.map(m => m.content.replace(/^\[上下文摘要[^\]]*\]\s*/, '')).join('\n');
    const combined = earlier + '\n\n【后续进展】\n' + summary;
    summary = estimateText(combined) <= available ? combined
      : (await opts.summarize([{ role: 'assistant', content: '[上下文摘要]\n' + combined }], opts.fidelity)).trim();
  }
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
    summarizedIds: head.flatMap(m => m.sourceId ? [m.sourceId] : []),
    dropped: head.length,
    before,
    after: estimateMessagesTokens(out),
  };
}

/** 做摘要需要的模型端点（和主对话用同一张卡） */
export interface LlmTarget {
  networkRecovery?: boolean;
  protocol: LlmProtocol;
  baseUrl: string;
  apiKey: string;
  modelId: string;
  maxOutputTokens?: number;
  contextWindow?: number;
}

/**
 * 摘要请求的输出预算（按挡位）。
 *
 * 思考型模型（deepseek-v4.1-flash 等）会先写 reasoning 再写正文，而 reasoning
 * 也吃 max_tokens。以前 balanced 只给 2000：537k prompt 实测 finish_reason=length、
 * completion_tokens 2000 全是 reasoning_tokens → 正文 0 字 →「摘要为空」→ 这次压缩白做
 * （2026-12-20 02:08:30 就是这么失败的；同一份输入 28 秒后重试又碰巧成功）。
 * 给足预算，正文才写得出来。
 */
const SUMMARY_MAX_TOKENS: Record<Fidelity, number> = {
  compact: 8_000,
  balanced: 16_000,
  faithful: 24_000,
};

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
  cache?: SummaryCache,
): Promise<string> {
  return summarizeTextWithModel(target, renderForSummary(head), fidelity, signal, cache);
}

type SummaryCache = Pick<Awaited<ReturnType<typeof import('@/state/session_summary').openSummary>>,
  'partKey' | 'readPart' | 'savePart'>;

// 所有会话共享摘要配额，不占用主对话请求的队列。排队时也能立即取消。
const SUMMARY_LIMIT = 3;
let activeSummaries = 0;
const waiting: Array<() => void> = [];
async function withSummarySlot<T>(signal: AbortSignal, run: () => Promise<T>) {
  signal.throwIfAborted();
  if (activeSummaries < SUMMARY_LIMIT) activeSummaries++;
  else await new Promise<void>((resolve, reject) => {
    const enter = () => {
      signal.removeEventListener('abort', cancel);
      resolve();
    };
    const cancel = () => {
      const index = waiting.indexOf(enter);
      if (index >= 0) waiting.splice(index, 1);
      reject(signal.reason);
    };
    waiting.push(enter);
    signal.addEventListener('abort', cancel, { once: true });
  });
  try {
    signal.throwIfAborted();
    return await run();
  } finally {
    const next = waiting.shift();
    if (next) next();
    else activeSummaries--;
  }
}

/**
 * 用同一个模型把一段已经渲染好的纯文本整理成摘要。
 * 分支继承上下文时用渲染好的「会话转写」（见 agent/branch.ts）。
 */
export async function summarizeTextWithModel(
  target: LlmTarget,
  transcript: string,
  fidelity: Fidelity,
  signal?: AbortSignal,
  cache?: SummaryCache,
): Promise<string> {
  signal?.throwIfAborted();
  const window = target.contextWindow || 128_000;
  const chunkLimit = Math.min(200_000, Math.floor(window * 0.45));
  if (chunkLimit < 128) throw new Error('上下文窗口过小，无法生成摘要');
  const parts: string[] = [];
  // 按字符权重切分，优先在换行处分隔。单条超长文本也必须拆开。
  let start = 0, offset = 0, units = 0, newline = 0;
  const split = (end: number) => {
    parts.push(transcript.slice(start, end));
    start = end;
  };
  for (const ch of transcript) {
    units += ch.codePointAt(0)! >= 0x2e80 ? 8 : 3;
    offset += ch.length;
    if (ch === '\n') newline = offset;
    if (units >= chunkLimit * 12) {
      const end = newline > (start + offset) / 2 ? newline : offset;
      split(end);
      units = estimateText(transcript.slice(end, offset)) * 12;
    }
  }
  if (offset > start || !parts.length) split(offset);
  const summaries: string[] = [];
  const controller = new AbortController();
  const abort = () => controller.abort(signal?.reason);
  signal?.addEventListener('abort', abort, { once: true });
  const stop = controller.signal;
  let index = 0, reused = 0;
  const worker = async () => {
    while (index < parts.length) {
      stop.throwIfAborted();
      const i = index++;
      const part = parts[i]!;
      const key = cache ? await cache.partKey(JSON.stringify([
        target.protocol, target.baseUrl, target.modelId, target.maxOutputTokens, window,
        fidelity, summaryInstruction(fidelity), part,
      ])) : '';
      const saved = cache?.readPart(key);
      if (saved) {
        summaries[i] = saved;
        reused++;
        continue;
      }
      summaries[i] = await withSummarySlot(stop, () => summarizePart(target, part, fidelity, window, stop));
      stop.throwIfAborted();
      if (parts.length > 1 || summaries[i]!.length >= 8) await cache?.savePart(key, summaries[i]!);
    }
  };
  const workers = Array.from({ length: Math.min(parts.length, SUMMARY_LIMIT) }, worker);
  try {
    await Promise.all(workers);
    stop.throwIfAborted();
    if (reused) log('info', 'agent', `本次复用已完成摘要 ${reused}/${parts.length} 块`);
  } catch (e) {
    controller.abort();
    await Promise.allSettled(workers);
    throw e;
  } finally {
    signal?.removeEventListener('abort', abort);
  }
  return summaries.join('\n\n');
}

async function summarizePart(
  target: LlmTarget, transcript: string, fidelity: Fidelity, window: number, signal?: AbortSignal,
): Promise<string> {
  const req: WireMessage[] = [
    { role: 'system', content: summaryInstruction(fidelity) },
    { role: 'user', content: transcript },
  ];
  const ceiling = Math.min(target.maxOutputTokens || Infinity,
    Math.floor(window * 0.85) - estimateMessagesTokens(req));
  if (ceiling < 1) throw new Error('上下文窗口不足，无法生成摘要');
  const base = Math.min(SUMMARY_MAX_TOKENS[fidelity] ?? 16_000, ceiling);

  let text = '';
  let err = '';
  let finishReason = '';
  let promptTokens = 0;
  let completionTokens = 0;
  let budget = base;
  let attempts = 0;

  // 最多两次：第一次用本挡位的预算；正文为空就**再试一次** —— 不管 finish_reason 是什么。
  //   · finish_reason=length：预算全被 reasoning 吃光 → 第二次把预算加倍
  //   · finish_reason=stop 但正文 0 字：模型偶发空回复（2026-12-21 20:38 / 20:39 两次）
  //     → 第二次同预算再来
  // 以前只在 length 时重试，空回复要等下一个 turn 才碰运气，白多卡一轮。
  for (let attempt = 0; attempt < 2; attempt++) {
    attempts = attempt + 1;
    text = '';
    err = '';
    finishReason = '';
    promptTokens = 0;
    completionTokens = 0;
    let cacheReadTokens: number | undefined;
    try {
      for await (const ev of bufferedResponse({
        protocol: target.protocol,
        baseUrl: target.baseUrl,
        apiKey: target.apiKey,
        modelId: target.modelId,
        messages: req,
        tools: [],
        maxOutputTokens: budget,
        signal: signal ?? new AbortController().signal,
      }, '摘要', target.networkRecovery !== false && attempt === 0)) {
        if (ev.type === 'text') {
          text += ev.text;
        } else if (ev.type === 'done') {
          finishReason = ev.finishReason ?? '';
          promptTokens = ev.promptTokens ?? 0;
          completionTokens = ev.completionTokens ?? 0;
          cacheReadTokens = ev.cacheReadTokens;
          break;
        }
        // reasoning 事件继续读、不 break：推理模型（如 deepseek-v4.1-flash）会先吐
        // reasoning_content 再来正文；以前一碰 reasoning 就 break → text 还是空 →
        // 「摘要为空」→ 压缩永远失败（上下文一路涨到 81% 都没压过）。
      }
    } catch (e) {
      // 摘要失败：交给 compactMessages 抛错并放弃这次压缩。
      // 绝不能拿空摘要去替换历史——那等于把前半段对话直接删掉。
      if (signal?.aborted || (e instanceof Error && e.name === 'AbortError')) throw e;
      err = e instanceof Error ? e.message : String(e);
      break; // 请求本身失败，重发也一样
    }
    const got = text.trim();
    // 摘要请求的账要能对上：finish_reason / token 用量 / 正文字数。
    // 没有这条日志时，只能从「摘要为空」的文案猜是预算被吃光还是模型空回复。
    log(
      got ? 'info' : 'warn',
      'agent',
      `摘要请求（${fidelity}，预算 ${budget} tok，第 ${attempts}/2 次）：prompt ${promptTokens} tok` +
        `（${cacheUsageLog(cacheReadTokens)}）· 输出 ${completionTokens} tok · ` +
        `finish_reason=${finishReason || '未知'} · 正文 ${got.length} 字` +
        (err ? ` · 错误：${err.slice(0, 200)}` : ''),
    );
    if (got && (finishReason !== 'length' || budget >= ceiling)) break;
    if (attempt === 0) {
      // 空正文就再试一次；上次是 length（预算被思考吃光）才加倍预算
      if (finishReason === 'length') budget = Math.min(ceiling, base * 2);
      continue;
    }
  }

  const out = text.trim();
  // 空摘要要带上原因，否则压错误就被 loop 的 catch 吞成「什么都没发生」
  if (err) throw new Error(`摘要请求失败：${err}`);
  if (finishReason === 'length') {
    throw new Error(out ? '摘要输出被截断，保留原始历史（finish_reason=length）'
      : `摘要为空：输出预算 ${budget} tok 被思考用光（finish_reason=length）`);
  }
  if (!out) {
    throw new Error(`摘要为空：finish_reason=${finishReason || '未知'}，重试一次后正文仍是 0 字`);
  }
  return out;
}

function countTurns(messages: WireMessage[]): number {
  return messages.filter((m) => m.role === 'user' && !m.synthetic).length;
}
