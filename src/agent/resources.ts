// 上下文里的「重型资源」账本 —— 渐进式发现的最后一环：可淘汰。
//
// 问题：技能正文（一篇 SKILL.md 三四千字）和工具输出（大 JSON）一旦进了
// 历史，就永久占着窗口，只能靠 compaction 一刀切。而 compaction 要额外一次
// 模型请求，还会丢细节。
//
// 这里做的事：给每条重型结果记账（谁产生的、多贵、多久没用了），
// 然后按「闲置 / 压力」两种策略定点释放：
//   · 释放 = 把那条 tool 消息的内容换成一句墓碑（保留 role 和 toolCallId，
//     绝不删消息 —— 删了会破坏 assistant(tool_calls) 与 tool 的配对，
//     上游会直接 400）
//   · 墓碑里写清「原约 N 字，需要时重新读」，所以淘汰之后依然「可再发现」
//
// 分工：release 是定点、零成本、可逆；compaction 是整体的、要花钱、有损。
// 正确的用法是让 release 把水位压在阈值以下，尽量别触发 compaction。

import { estimateText } from './context';
import type { WireMessage } from '@/llm/types';

export type ResourceKind = 'skill-body' | 'tool-output';
export type ResourceState = 'loaded' | 'released';

export interface ResourceEntry {
  /** 稳定 id：`skill:<名字>@<callId>` / `call:<callId>` */
  id: string;
  kind: ResourceKind;
  /** 人类可读名：技能名 / 工具名 */
  label: string;
  /** 估算 token */
  tokens: number;
  /** 原始字符数（墓碑里告诉模型「原来多大」） */
  chars: number;
  loadedTurn: number;
  lastUsedTurn: number;
  /** 被用户/模型显式标记为「还要用」就不自动淘汰 */
  pinned: boolean;
  state: ResourceState;
  /** 产生它的工具调用 id —— 靠它找回对应的 tool 消息 */
  callId: string;
  /** 工具名，墓碑文案要用 */
  tool: string;
}

export interface EvictionPolicy {
  /** 上下文占用超过窗口的这个比例，开始按体积淘汰 */
  pressureStart: number;
  /** 淘汰到这个比例以下就停手 */
  pressureTarget: number;
  /** 连续这么多轮没再用到就释放（0 = 关闭闲置淘汰） */
  idleTurns: number;
  /** 小于这个 token 数的不值得淘汰（省不下多少，还丢信息） */
  minTokens: number;
  /**
   * 释放方式。
   *
   *   'tombstone' —— 只留一句「已释放，原来多大」，最省，但信息全丢；
   *   'summary'   —— 压成标题 + 开头一段（见 distill），保留可用的骨架。
   *
   * 默认按类型分：技能正文用 summary（结构化的东西值得留骨架），
   * 其它大输出用 tombstone（JSON/日志压出来大概率是噪音）。
   */
  mode: 'tombstone' | 'summary' | 'auto';
  /** 摘要最多保留多少字符 */
  summaryChars: number;
}

export const DEFAULT_EVICTION: EvictionPolicy = {
  pressureStart: 0.5,
  pressureTarget: 0.3,
  // 闲置淘汰默认关（0）。为什么：墓碑只省几百~一两千 token，但改的是历史中间
  // 一条 tool 消息 → 从那里往后的 prompt 前缀全废，下一次请求那 40 万 token
  // 按全价重算。日志里一天 250 次「释放重型内容」，等于缓存一直在被我们自己捅破。
  // 现在只在真压到窗口一半（pressureStart）或模型显式 resource_release 时才释放。
  idleTurns: 0,
  minTokens: 150,
  mode: 'auto',
  summaryChars: 600,
};

export interface EvictionItem {
  id: string;
  label: string;
  tokens: number;
  reason: 'idle' | 'pressure' | 'explicit';
}

/**
 * 把长正文压成「骨架」：标题行 + 开头一段。
 *
 * 为什么不叫模型来总结：释放要零成本、可逆、随时能发生；调模型等于把
 * 「省 token」变成「再花一次 token」。这里只做确定性压缩：
 *   · 保留所有 markdown 标题（一眼看出这技能有哪些章节）
 *   · 保留开头若干字（通常是「适用场景」，最有信息量）
 * 需要细节时模型自己 skill_read 重读。
 */
export function distill(content: string, maxChars: number): string {
  const lines = content.split('\n');
  const heads = lines
    .map((l) => l.trim())
    .filter((l) => /^#{1,4}\s+\S/.test(l))
    .slice(0, 12);
  const body = content.replace(/\s+/g, ' ').trim();
  const headBudget = Math.min(Math.floor(maxChars * 0.4), body.length);
  const head = body.slice(0, headBudget);
  const outline = heads.length > 0 ? `章节：${heads.map((h) => h.replace(/^#+\s*/, '')).join(' / ')}` : '';
  const parts = [head];
  if (outline) parts.push(outline);
  let out = parts.join('\n');
  if (out.length > maxChars) out = out.slice(0, maxChars) + '…';
  return out;
}

/** 该用哪种释放方式 */
export function releaseMode(
  e: Pick<ResourceEntry, 'kind'>,
  policy: EvictionPolicy,
): 'tombstone' | 'summary' {
  if (policy.mode !== 'auto') return policy.mode;
  return e.kind === 'skill-body' ? 'summary' : 'tombstone';
}

/**
 * 释放后写进 tool 消息的内容。
 *
 * 传了 content 且判定为 summary 时，产出「摘要 + 重新读取提示」；
 * 否则就是纯墓碑。
 */
export function releaseText(
  e: Pick<ResourceEntry, 'kind' | 'label' | 'chars' | 'tool'>,
  policy: EvictionPolicy = DEFAULT_EVICTION,
  content?: string,
): string {
  const base = tombstoneText(e);
  if (releaseMode(e, policy) !== 'summary' || !content) return base;
  const digest = distill(content, policy.summaryChars);
  if (!digest.trim()) return base;
  return `[技能正文已压缩，原文 ${e.chars} 字。要点摘要：\n${digest}\n（需要完整内容时用 skill_read 重新读取 ${
    e.label
  }）]`;
}

/** 释放后写进 tool 消息的内容 */
export function tombstoneText(e: Pick<ResourceEntry, 'kind' | 'label' | 'chars' | 'tool'>): string {
  if (e.kind === 'skill-body') {
    return `[已释放技能正文：${e.label}（原约 ${e.chars} 字）。需要时用 skill_read 重新读取。]`;
  }
  return `[已释放：${e.tool || e.label} 的输出（原约 ${e.chars} 字）。需要时重新调用该工具。]`;
}

export interface ToolResultInfo {
  name: string;
  args: Record<string, unknown>;
  content: string;
  ok: boolean;
}

/**
 * 一条工具结果该不该记账。
 *
 * 只记「大块、可重新获取」的东西：技能正文、大输出。
 * 小结果（几十字的确认/报错）记了也没意义，反而让账本噪音变大。
 */
export function classifyToolResult(
  info: ToolResultInfo,
  callId: string,
): Omit<ResourceEntry, 'loadedTurn' | 'lastUsedTurn' | 'pinned' | 'state'> | null {
  const chars = info.content.length;
  if (chars < 400) return null; // 太小，不值得管

  if (info.name === 'skill_read') {
    const name = String(info.args.name ?? '').trim() || 'unknown';
    return {
      id: `skill:${name}@${callId}`,
      kind: 'skill-body',
      label: name,
      tokens: estimateText(info.content),
      chars,
      callId,
      tool: 'skill_read',
    };
  }

  return {
    id: `call:${callId}`,
    kind: 'tool-output',
    label: info.name,
    tokens: estimateText(info.content),
    chars,
    callId,
    tool: info.name,
  };
}

export class ResourceLedger {
  private entries = new Map<string, ResourceEntry>();
  /** 工具/模型要求释放、但还没落到消息上的 id */
  private pending = new Set<string>();

  register(
    entry: Omit<ResourceEntry, 'loadedTurn' | 'lastUsedTurn' | 'pinned' | 'state'> & {
      loadedTurn: number;
      lastUsedTurn?: number;
      pinned?: boolean;
    },
  ): void {
    this.entries.set(entry.id, {
      ...entry,
      loadedTurn: entry.loadedTurn,
      lastUsedTurn: entry.lastUsedTurn ?? entry.loadedTurn,
      pinned: entry.pinned ?? false,
      state: 'loaded',
    });
  }

  /** 某个资源又被用到了（比如第二次读同一个技能） */
  touch(id: string, turn: number): void {
    const e = this.entries.get(id);
    if (e) e.lastUsedTurn = turn;
  }

  /** 按 callId 找（工具执行完回到 loop 时用） */
  byCallId(callId: string): ResourceEntry | undefined {
    for (const e of this.entries.values()) {
      if (e.callId === callId) return e;
    }
    return undefined;
  }

  /**
   * 让 ledger 在下一轮开头释放某个资源。
   * 支持按 id、按精确关键词（技能名/工具名）匹配 —— 模型只会说"data-viz-gen"。
   */
  requestRelease(what: string): string[] {
    const hit = this.match(what);
    for (const e of hit) this.pending.add(e.id);
    return hit.map((e) => e.id);
  }

  private match(what: string): ResourceEntry[] {
    const w = what.trim();
    if (!w) return [];
    const exact = this.entries.get(w);
    if (exact) return [exact];
    const lower = w.toLowerCase();
    return [...this.entries.values()].filter(
      (e) =>
        e.state === 'loaded' &&
        (e.label.toLowerCase() === lower ||
          e.id.toLowerCase() === lower ||
          e.id.toLowerCase().startsWith(`${lower}@`) ||
          e.id.toLowerCase().startsWith(`${lower}:`)),
    );
  }

  pin(what: string): number {
    const hit = this.match(what);
    for (const e of hit) e.pinned = true;
    return hit.length;
  }

  markReleased(id: string): void {
    const e = this.entries.get(id);
    if (e) e.state = 'released';
    this.pending.delete(id);
  }

  /** 消息已经被压缩掉、没有可改写的载体了 —— 账本也要跟着清 */
  forget(id: string): void {
    this.entries.delete(id);
    this.pending.delete(id);
  }

  /**
   * 决定这一轮要释放哪些。
   *
   * 顺序：先处理显式请求，再看闲置，最后看压力（按「越大越先丢」）。
   */
  plan(args: {
    turn: number;
    contextTokens: number;
    contextWindow: number;
    policy?: Partial<EvictionPolicy>;
  }): EvictionItem[] {
    const policy = { ...DEFAULT_EVICTION, ...args.policy };
    const out: EvictionItem[] = [];
    const take = (e: ResourceEntry, reason: EvictionItem['reason']) => {
      if (out.some((x) => x.id === e.id)) return;
      out.push({ id: e.id, label: e.label, tokens: e.tokens, reason });
    };

    // 1) 显式释放
    for (const id of [...this.pending]) {
      const e = this.entries.get(id);
      if (e && e.state === 'loaded') take(e, 'explicit');
    }

    const loaded = [...this.entries.values()].filter(
      (e) => e.state === 'loaded' && !e.pinned && e.tokens >= policy.minTokens,
    );

    // 2) 闲置淘汰
    if (policy.idleTurns > 0) {
      for (const e of loaded) {
        if (args.turn - e.lastUsedTurn >= policy.idleTurns) take(e, 'idle');
      }
    }

    // 3) 压力淘汰：还超阈值就按「越大越先丢、其次越旧越先丢」
    if (policy.pressureStart > 0) {
      const budget = args.contextWindow * policy.pressureStart;
      let used = args.contextTokens - out.reduce((n, x) => n + x.tokens, 0);
      if (used > budget) {
        const target = args.contextWindow * policy.pressureTarget;
        const rest = loaded
          .filter((e) => !out.some((x) => x.id === e.id))
          .sort((a, b) => b.tokens - a.tokens || a.lastUsedTurn - b.lastUsedTurn);
        for (const e of rest) {
          if (used <= target) break;
          take(e, 'pressure');
          used -= e.tokens;
        }
      }
    }

    return out;
  }

  /** 当前还占着的 token */
  loadedTokens(): number {
    let n = 0;
    for (const e of this.entries.values()) if (e.state === 'loaded') n += e.tokens;
    return n;
  }

  snapshot(): ResourceEntry[] {
    return [...this.entries.values()];
  }

  /**
   * 给提示词用的账本块（由 loop 追加成一条「自动状态快照」消息）。
   *
   * 模型不看到"我占了多少"，就永远不会主动说"这个用完了可以扔"。
   *
   * **文本必须只取决于条目本身**，不能带「N 轮前」这种每轮都变的字 ——
   * 它会作为一条消息追加进历史，段一变就要重新发一次；带轮次就等于每轮都变，
   * 历史里会堆满快照、前缀缓存也白搭。
   */
  render(extraLines: string[] = []): string {
    const live = [...this.entries.values()].filter((e) => e.state === 'loaded');
    if (live.length === 0 && extraLines.length === 0) return '';

    const total = live.reduce((n, e) => n + e.tokens, 0);
    const lines: string[] = [];
    lines.push(`## 当前已装载的重型内容（约 ${total} tok）`);
    for (const e of live.slice(0, 12)) {
      const size = e.kind === 'skill-body' ? `${e.chars} 字` : `${e.tokens} tok`;
      lines.push(
        `- ${e.label}（${e.kind === 'skill-body' ? '技能正文' : '工具输出'}，${size}）${
          e.pinned ? ' · 已固定' : ''
        }`,
      );
    }
    if (live.length > 12) lines.push(`- …另有 ${live.length - 12} 项`);
    for (const l of extraLines) lines.push(l);
    lines.push(
      '用不上的可以释放：调用 resource_release（参数是名字）。释放后需要时能重新读取，不影响已得到的结论。',
    );
    return lines.join('\n');
  }

  /** 已释放的墓碑消息长这样，compaction 摘要时据此跳过 */
  static isTombstone(content: string): boolean {
    // 两种形态都算「已释放」：纯墓碑，以及保留骨架的压缩摘要
    return content.startsWith('[已释放') || content.startsWith('[技能正文已压缩');
  }
}

/** 把一条 tool 消息换成墓碑（保持 role/toolCallId 不变，只改 content） */
export function tombstoneMessage(msg: WireMessage, text: string): WireMessage {
  return { ...msg, content: text };
}
