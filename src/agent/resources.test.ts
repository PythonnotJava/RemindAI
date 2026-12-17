import { describe, expect, it } from 'vitest';
import {
  DEFAULT_EVICTION,
  ResourceLedger,
  classifyToolResult,
  distill,
  releaseMode,
  releaseText,
  tombstoneText,
  tombstoneMessage,
  type ResourceEntry,
} from './resources';
import { estimateText } from './context';

/** 造一条够大的技能正文（超过 400 字符才会被记账） */
function bigBody(chars = 4000): string {
  return '技能正文。'.repeat(Math.ceil(chars / 5)).slice(0, chars);
}

function registerSkill(
  ledger: ResourceLedger,
  name: string,
  callId: string,
  turn: number,
  chars = 4000,
): ResourceEntry {
  const entry = classifyToolResult(
    { name: 'skill_read', args: { name }, content: bigBody(chars), ok: true },
    callId,
  );
  expect(entry).not.toBeNull();
  ledger.register({ ...entry!, loadedTurn: turn });
  return ledger.byCallId(callId)!;
}

describe('classifyToolResult', () => {
  it('小结果不记账（几十字的确认没意义）', () => {
    const r = classifyToolResult({ name: 'fs_write', args: {}, content: 'ok', ok: true }, 'c1');
    expect(r).toBeNull();
  });

  it('技能正文记为 skill-body，id 带技能名和 callId', () => {
    const r = classifyToolResult(
      { name: 'skill_read', args: { name: 'data-viz-gen' }, content: bigBody(), ok: true },
      'c9',
    );
    expect(r!.kind).toBe('skill-body');
    expect(r!.id).toBe('skill:data-viz-gen@c9');
    expect(r!.label).toBe('data-viz-gen');
    expect(r!.tokens).toBeGreaterThan(1000); // 4000 字 ≈ 2600+ tok
  });

  it('其它大输出记为 tool-output', () => {
    const r = classifyToolResult(
      { name: 'mcp_call', args: {}, content: JSON.stringify({ a: 'x'.repeat(2000) }), ok: true },
      'c2',
    );
    expect(r!.kind).toBe('tool-output');
    expect(r!.id).toBe('call:c2');
  });
});

describe('ResourceLedger 淘汰决策', () => {
  it('闲置超过 idleTurns 就释放', () => {
    const l = new ResourceLedger();
    registerSkill(l, 'a', 'c1', 1);
    // 默认策略把闲置淘汰关了（见下面的用例），这里显式给一个旧默认来验证机制本身
    const policy = { ...DEFAULT_EVICTION, idleTurns: 4 };
    // 第 1 轮放进来，第 5 轮（idle=4）时该释放
    const before = l.plan({ turn: 4, contextTokens: 1000, contextWindow: 1_000_000, policy });
    expect(before).toHaveLength(0);
    const after = l.plan({ turn: 5, contextTokens: 1000, contextWindow: 1_000_000, policy });
    expect(after.map((x) => x.label)).toEqual(['a']);
    expect(after[0]!.reason).toBe('idle');
  });

  it('默认不按闲置淘汰（改写历史会把 prompt 缓存捅破，省的那点 token 换不回来）', () => {
    const l = new ResourceLedger();
    registerSkill(l, 'a', 'c1', 1);
    const plan = l.plan({ turn: 99, contextTokens: 1000, contextWindow: 1_000_000 });
    expect(DEFAULT_EVICTION.idleTurns).toBe(0);
    expect(plan).toEqual([]);
  });

  it('pinned 的不自动淘汰', () => {
    const l = new ResourceLedger();
    registerSkill(l, 'a', 'c1', 1);
    l.pin('a');
    const plan = l.plan({ turn: 99, contextTokens: 1000, contextWindow: 1_000_000 });
    expect(plan).toHaveLength(0);
  });

  it('压力淘汰：大的先丢，丢到阈值以下就停', () => {
    const l = new ResourceLedger();
    registerSkill(l, 'big', 'c1', 1, 8000);
    registerSkill(l, 'small', 'c2', 1, 800);
    // 窗口 10k、起始 50% = 5k，当前 6k 超了；目标 30% = 3k
    const plan = l.plan({
      turn: 2,
      contextTokens: 6000,
      contextWindow: 10_000,
      policy: { idleTurns: 0 },
    });
    expect(plan.length).toBeGreaterThan(0);
    expect(plan[0]!.label).toBe('big');
    expect(plan[0]!.reason).toBe('pressure');
    // small 只有 ~500 tok，丢掉它也不够，但丢完 big 就已经低于目标
    expect(plan.map((x) => x.label)).not.toContain('small');
  });

  it('显式释放优先，且支持按名字匹配', () => {
    const l = new ResourceLedger();
    registerSkill(l, 'data-viz-gen', 'c1', 1);
    const ids = l.requestRelease('data-viz-gen');
    expect(ids).toHaveLength(1);
    const plan = l.plan({
      turn: 1,
      contextTokens: 100,
      contextWindow: 1_000_000,
      policy: { idleTurns: 0, pressureStart: 0 },
    });
    expect(plan[0]!.reason).toBe('explicit');
  });

  it('释放后不再重复出现在计划里', () => {
    const l = new ResourceLedger();
    const e = registerSkill(l, 'a', 'c1', 1);
    l.markReleased(e.id);
    const plan = l.plan({ turn: 99, contextTokens: 1e6, contextWindow: 1e6 });
    expect(plan).toHaveLength(0);
    expect(l.loadedTokens()).toBe(0);
  });

  it('太小的资源不参与淘汰', () => {
    const l = new ResourceLedger();
    // 401 字符 ≈ 270 tok，低于 minTokens(150)? 不，高于；用更小的
    const entry = classifyToolResult(
      { name: 'x', args: {}, content: 'x'.repeat(405), ok: true },
      'c1',
    );
    l.register({ ...entry!, loadedTurn: 1 });
    const plan = l.plan({
      turn: 99,
      contextTokens: 1e9,
      contextWindow: 1e9,
      policy: { ...DEFAULT_EVICTION, idleTurns: 0, minTokens: 100_000 },
    });
    expect(plan).toHaveLength(0);
  });
});

describe('墓碑', () => {
  it('技能墓碑写清名字、字数和重新读取方式', () => {
    const text = tombstoneText({
      kind: 'skill-body',
      label: 'data-viz-gen',
      chars: 4072,
      tool: 'skill_read',
    });
    expect(text).toContain('data-viz-gen');
    expect(text).toContain('4072');
    expect(text).toContain('skill_read');
    expect(ResourceLedger.isTombstone(text)).toBe(true);
  });

  it('墓碑化只改 content，role 和 toolCallId 不动（配对不能破）', () => {
    const msg = { role: 'tool' as const, content: 'x'.repeat(5000), toolCallId: 'call_1' };
    const out = tombstoneMessage(msg, '[已释放]');
    expect(out.role).toBe('tool');
    expect(out.toolCallId).toBe('call_1');
    expect(out.content).toBe('[已释放]');
    expect(estimateText(out.content)).toBeLessThan(estimateText(msg.content));
  });
});

describe('账本文本（追加成「自动状态快照」消息的那块）', () => {
  it('没有资源时不输出，避免白占 token', () => {
    expect(new ResourceLedger().render()).toBe('');
  });

  it('列出大小，并给出释放办法；文本不含「N 轮前」（带了每轮都会变，历史会堆满快照）', () => {
    const l = new ResourceLedger();
    registerSkill(l, 'gov-doc-writing', 'c1', 1, 3768);
    const text = l.render(['- MCP「amap-maps」15 个工具（约 3900 tok，会话级激活）']);
    expect(text).toContain('gov-doc-writing');
    expect(text).toContain('MCP「amap-maps」');
    expect(text).toContain('resource_release');
    // 同一份账本、不同轮次调用 → 文本逐字相同（快照能复用、不会每轮都变）
    expect(l.render(['- MCP「amap-maps」15 个工具（约 3900 tok，会话级激活）'])).toBe(text);
    expect(text).not.toContain('轮前');
  });

  it('超过 12 项时折叠，不把账本本身变成负担', () => {
    const l = new ResourceLedger();
    for (let i = 0; i < 20; i++) registerSkill(l, `s${i}`, `c${i}`, 1, 500);
    const text = l.render();
    expect(text).toContain('另有 8 项');
  });
});

describe('摘要式淘汰（不是一刀切丢光）', () => {
  const skill = {
    kind: 'skill-body' as const,
    label: 'data-viz-gen',
    chars: 4072,
    tool: 'skill_read',
  };

  it('distill 保留章节标题和开头，长度可控', () => {
    const body =
      '开头一段说明这个技能干什么。\n\n## 一、适用场景\n正文若干……\n\n## 二、步骤\n更多正文……\n\n## 三、检查清单\n一、二、三';
    const out = distill(body, 200);
    expect(out).toContain('开头一段');
    expect(out).toContain('章节：');
    expect(out).toContain('适用场景');
    expect(out.length).toBeLessThanOrEqual(220);
  });

  it('技能正文默认走摘要，其它输出默认走墓碑', () => {
    expect(releaseMode({ kind: 'skill-body' }, DEFAULT_EVICTION)).toBe('summary');
    expect(releaseMode({ kind: 'tool-output' }, DEFAULT_EVICTION)).toBe('tombstone');
  });

  it('摘要文本带「原文多大」和「怎么重新取」', () => {
    const text = releaseText(skill, DEFAULT_EVICTION, '## 一、适用场景\n用来选图表');
    expect(text).toContain('原文 4072 字');
    expect(text).toContain('适用场景');
    expect(text).toContain('skill_read');
    expect(ResourceLedger.isTombstone(text)).toBe(true);
  });

  it('策略是 tombstone 时即使有内容也不摘要', () => {
    const text = releaseText(skill, { ...DEFAULT_EVICTION, mode: 'tombstone' }, '## 一、适用场景');
    expect(text).not.toContain('要点摘要');
    expect(text).toContain('已释放技能正文');
  });

  it('没有内容时退回墓碑（不会产出空摘要）', () => {
    const text = releaseText(skill, DEFAULT_EVICTION, '');
    expect(text).toContain('已释放技能正文');
  });
});
