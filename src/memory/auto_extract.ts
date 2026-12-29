// 长期记忆的「自动抽取」。
//
// 之前只有一条写入路径：模型在对话里**自己想起来**调 memory_store。
// 实践里它基本想不到 —— 记忆库一直是 0 条。这里补一条：**任务结束时自动判一次**
// 「这轮有没有值得长期记住的新事实」，有就自动入库。
//
// 设计取舍：
//   - 用同一张对话模型卡（不需要另配模型），一次小请求（max 512 tok）；
//   - 先 recall 拿候选旧记忆一起给它看，让它判断要不要 supersedes（推翻旧结论）；
//   - 拿不准就不写：prompt 里明确「宁缺毋滥」，返回空数组是完全正常的答案；
//   - 失败静默（不弹错、不影响对话）—— 记忆是锦上添花，不能拖垮主流程。

import { bufferedResponse } from '@/llm/buffered';
import type { LlmTarget } from '@/agent/context';
import type { EmbeddingConfig } from './embedding';

export interface MemoryCandidate {
  id: number;
  text: string;
}

export interface ExtractedMemory {
  text: string;
  kind?: string;
  supersedes?: number[];
}

export interface AutoExtractDeps {
  target: LlmTarget;
  /** 本轮用户说的话（用来查相关旧记忆 & 当「来源」记进 metadata） */
  userText: string;
  /** 本轮最终回答（模型的产出） */
  assistantText: string;
  scope: string;
  embedding: EmbeddingConfig | null;
  quotaMB?: number;
  signal?: AbortSignal;
  /** 注入点：测试时替换掉（真实实现走 memory_api） */
  recall?: (scope: string, query: string, cfg: EmbeddingConfig | null) => Promise<MemoryCandidate[]>;
  store?: (m: ExtractedMemory, meta: { kind: string; source: string }) => Promise<number>;
}

const KIND_WHITELIST = new Set(['preference', 'convention', 'decision', 'fact']);

const SYSTEM_PROMPT = [
  '你是一个长期记忆抽取器。给你一段刚结束的对话，判断里面有没有「以后还会用到」的事实。',
  '',
  '该记（宁缺毋滥，没有就返回空数组）：',
  '- 用户的长期偏好：语言/风格/工具选择/命名习惯/讨厌什么',
  '- 项目约定：目录结构约定、构建/测试命令、编码规范、技术栈选择',
  '- 重要决策：为什么这么定、放弃了什么方案',
  '- 反复出现的背景：用户是谁、在做什么项目、环境限制',
  '- 用户明确纠正过的错误认知（「不是 A，是 B」）',
  '',
  '不该记：',
  '- 一次性的临时状态（「这次先这样」「先跑一遍看看」）',
  '- 能从代码/文件里直接读到的内容（函数名、文件内容）',
  '- 泛泛的常识、本轮的闲聊客套',
  '',
  '输出要求：只输出一个 JSON 数组，不要任何解释文字。每项形如',
  '{"text":"一句话说清（≤80字，自包含，不要出现"上面""刚才"这类指代）","kind":"preference|convention|decision|fact","supersedes":[旧记忆id]}',
  '其中 supersedes 可选：仅当这条新事实推翻了候选旧记忆（同一件事换了结论）时，填上那些旧记忆的 id。',
  '没有可记的就输出 []。',
].join('\n');

/** 把本轮对话 + 候选旧记忆拼成一次抽取请求的消息 */
export function buildExtractMessages(
  userText: string,
  assistantText: string,
  candidates: MemoryCandidate[],
): Array<{ role: 'system' | 'user'; content: string }> {
  const c = candidates.length
    ? candidates.map((x) => `#${x.id} ${x.text}`).join('\n')
    : '（无相关旧记忆）';
  const user = [
    '【本轮用户】',
    userText.slice(0, 2000),
    '',
    '【本轮回答（截断）】',
    assistantText.slice(0, 4000),
    '',
    '【已有的相关旧记忆（id + 内容）】',
    c,
  ].join('\n');
  return [
    { role: 'system', content: SYSTEM_PROMPT },
    { role: 'user', content: user },
  ];
}

/**
 * 解析抽取结果。模型输出不总是干净的 JSON（可能带 ```json 围栏、前面有解释文字），
 * 所以这里只做「找到第一个 [ … ] 并 parse」的容错，解析不了就当没有。
 */
export function parseExtractedMemories(raw: string): ExtractedMemory[] {
  const text = (raw ?? '').trim();
  if (!text) return [];
  const start = text.indexOf('[');
  const end = text.lastIndexOf(']');
  if (start < 0 || end <= start) return [];
  let arr: unknown;
  try {
    arr = JSON.parse(text.slice(start, end + 1));
  } catch {
    return [];
  }
  if (!Array.isArray(arr)) return [];
  const out: ExtractedMemory[] = [];
  const seen = new Set<string>();
  for (const item of arr) {
    if (!item || typeof item !== 'object') continue;
    const o = item as Record<string, unknown>;
    const t = typeof o.text === 'string' ? o.text.trim() : '';
    if (t.length < 4 || t.length > 200) continue;
    const key = t.toLowerCase().replace(/\s+/g, ' ');
    if (seen.has(key)) continue;
    seen.add(key);
    const kindRaw = typeof o.kind === 'string' ? o.kind.trim().toLowerCase() : '';
    // 只收正整数 id：模型可能塞进 null / 字符串 / 0，Number(null)===0 会被误当 id
    const sup = Array.isArray(o.supersedes)
      ? o.supersedes
          .map((v) => (typeof v === 'number' ? v : Number(v)))
          .filter((v) => Number.isFinite(v) && v > 0)
      : [];
    out.push({
      text: t,
      ...(KIND_WHITELIST.has(kindRaw) ? { kind: kindRaw } : {}),
      ...(sup.length ? { supersedes: sup } : {}),
    });
    if (out.length >= 5) break; // 一轮最多记 5 条，防止刷屏
  }
  return out;
}

/** 太短的对话不值得跑一次抽取（也省一次模型请求） */
export function shouldAttemptExtract(userText: string, assistantText: string): boolean {
  if (userText.trim().length < 8) return false;
  if (assistantText.trim().length < 20) return false;
  return true;
}

/**
 * 一次「任务结束 → 判一次 → 有就写」。
 * 返回实际写入的条数与解析出的条目（调用方拿去打日志 / 轻提示）。
 */
export async function extractMemoriesFromTurn(
  d: AutoExtractDeps,
): Promise<{ stored: number; items: ExtractedMemory[] }> {
  if (!shouldAttemptExtract(d.userText, d.assistantText)) return { stored: 0, items: [] };

  const recall =
    d.recall ??
    (async (scope: string, query: string, cfg: EmbeddingConfig | null) => {
      const { recallMemory } = await import('./memory_api');
      const hits = await recallMemory(scope, query, cfg, 8, 0.35);
      return hits.map((h) => ({ id: h.id, text: h.text }));
    });
  const store =
    d.store ??
    (async (m: ExtractedMemory, meta: { kind: string; source: string }) => {
      const { addMemory } = await import('./memory_api');
      return addMemory(d.scope, m.text, d.embedding, meta, m.supersedes ?? [], d.quotaMB ?? 2048);
    });

  let candidates: MemoryCandidate[] = [];
  try {
    candidates = await recall(d.scope, d.userText.slice(0, 500), d.embedding);
  } catch {
    candidates = [];
  }

  let text = '';
  try {
    for await (const ev of bufferedResponse({
      protocol: d.target.protocol,
      baseUrl: d.target.baseUrl,
      apiKey: d.target.apiKey,
      modelId: d.target.modelId,
      messages: buildExtractMessages(d.userText, d.assistantText, candidates),
      tools: [],
      maxOutputTokens: 512,
      signal: d.signal ?? new AbortController().signal,
    }, '记忆提取', d.target.networkRecovery !== false)) {
      if (ev.type === 'text') text += ev.text;
      if (ev.type === 'done' && (ev.finishReason === 'length' || ev.toolCalls.length)) {
        return { stored: 0, items: [] };
      }
    }
  } catch {
    return { stored: 0, items: [] }; // 自动抽取失败静默：不打扰用户
  }

  const items = parseExtractedMemories(text);
  if (items.length === 0) return { stored: 0, items: [] };

  // supersedes 只认候选里真实存在的 id：模型瞎编的 id 不能拿去软失效别人的记忆
  const known = new Set(candidates.map((c) => c.id));
  const source = d.userText.trim().slice(0, 160);
  let stored = 0;
  for (const item of items) {
    if (d.signal?.aborted) break;
    const sup = (item.supersedes ?? []).filter((id) => known.has(id));
    try {
      await store(
        { text: item.text, kind: item.kind ?? 'fact', ...(sup.length ? { supersedes: sup } : {}) },
        { kind: item.kind ?? 'fact', source },
      );
      stored += 1;
    } catch {
      // 单条失败不影响其它条
    }
  }
  return { stored, items };
}
