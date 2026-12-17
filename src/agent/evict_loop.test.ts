import { describe, expect, it, vi, beforeEach } from 'vitest';
import type { AgentEvent } from '@/core/types';
import type { LlmStreamEvent, WireToolCall } from '@/llm/types';

// ── 假模型：按脚本吐出工具调用，这样测的是 loop 的资源管理而不是网络 ──
type Step =
  | { kind: 'tool'; calls: Array<{ name: string; args: Record<string, unknown> }> }
  | { kind: 'text'; text: string };

let script: Step[] = [];
let step = 0;
/** 每次请求都记下当时的消息数组快照，用来断言"发出去的是什么" */
let sentMessages: Array<Array<{ role: string; content: string; toolCallId?: string }>> = [];

vi.mock('@/llm/client', () => ({
  streamWithRecovery: async function* (req: { messages: Array<{ role: string; content: string }> }) {
    sentMessages.push(
      req.messages.map((m) => ({
        role: m.role,
        content: m.content,
        toolCallId: (m as { toolCallId?: string }).toolCallId,
      })),
    );
    const s = script[Math.min(step, script.length - 1)];
    step++;
    if (!s) {
      yield { type: 'done', toolCalls: [], promptTokens: 100, completionTokens: 10 } as unknown as LlmStreamEvent;
      return;
    }
    if (s.kind === 'text') {
      yield { type: 'text', text: s.text } as unknown as LlmStreamEvent;
      yield { type: 'done', toolCalls: [], promptTokens: 100, completionTokens: 10 } as unknown as LlmStreamEvent;
      return;
    }
    const toolCalls: WireToolCall[] = s.calls.map((c, i) => ({
      id: `call_${step}_${i}`,
      name: c.name,
      arguments: JSON.stringify(c.args),
    }));
    yield {
      type: 'done',
      toolCalls,
      promptTokens: 100,
      completionTokens: 10,
    } as unknown as LlmStreamEvent;
  },
}));

import { runAgent } from './loop';
import { ResourceLedger } from './resources';

/** 技能正文默认走「压缩摘要」，工具输出走「墓碑」，两种都算已释放 */
const released = (content: string) =>
  content.startsWith('[已释放') || content.startsWith('[技能正文已压缩');

function bigBody(chars: number): string {
  return '技能正文内容。'.repeat(Math.ceil(chars / 7)).slice(0, chars);
}

async function run(opts: {
  ledger: ResourceLedger;
  eviction?: Record<string, number>;
  maxTurns?: number;
  turnBase?: number;
  userText?: string;
  history?: Array<Record<string, unknown>>;
}): Promise<AgentEvent[]> {
  const events: AgentEvent[] = [];
  const config = {
    protocol: 'openai' as const,
    baseUrl: 'http://x',
    apiKey: 'k',
    modelId: 'm',
    maxOutputTokens: 1024,
    systemPrompt: '你是测试助手。',
    tools: [],
    executeTool: async (name: string, args: Record<string, unknown>) => {
      if (name === 'skill_read') {
        return { ok: true, content: bigBody(4000) + String(args.name) };
      }
      return { ok: true, content: 'ok' };
    },
    contextWindow: 200_000,
    ledger: opts.ledger,
    eviction: opts.eviction as never,
    turnBase: opts.turnBase ?? 0,
    budget: {
      maxTurns: opts.maxTurns ?? 8,
      maxToolCalls: 40,
      maxTokens: 10_000_000,
      maxDurationMs: 60_000,
      noProgressLimit: 99,
    },
  };

  const initial = (opts.history ?? [{ role: 'user', content: '开始' }]) as never[];
  for await (const ev of runAgent(config as never, initial, {
    signal: new AbortController().signal,
    autoExtend: false,
  })) {
    events.push(ev);
  }
  return events;
}

beforeEach(() => {
  script = [];
  step = 0;
  sentMessages = [];
});

describe('loop 的资源淘汰', () => {
  it('技能正文会进账本，闲置一轮后墓碑化，且配对不破', async () => {
    script = [
      { kind: 'tool', calls: [{ name: 'skill_read', args: { name: 'data-viz-gen' } }] },
      { kind: 'tool', calls: [{ name: 'skill_read', args: { name: 'gov-doc-writing' } }] },
      { kind: 'text', text: '两个技能都读完了。' },
    ];
    const ledger = new ResourceLedger();
    const events = await run({ ledger, eviction: { idleTurns: 1, pressureStart: 0 } });

    // 两条技能正文都入账了
    expect(ledger.snapshot().filter((e) => e.kind === 'skill-body')).toHaveLength(2);

    // 第二轮开头应该释放第一个（idle=1）
    const evict = events.find((e) => e.type === 'evict') as
      | { type: 'evict'; released: Array<{ label: string }>; saved: number }
      | undefined;
    expect(evict).toBeDefined();
    expect(evict!.released.map((r) => r.label)).toContain('data-viz-gen');
    expect(evict!.saved).toBeGreaterThan(500);

    // 第二次请求：第一条已被墓碑化（配对保持）
    const second = (sentMessages[1] ?? []).filter((m) => m.role === 'tool');
    expect(second).toHaveLength(1);
    expect(released(second[0]!.content)).toBe(true);
    expect(second[0]!.toolCallId).toBeTruthy();
    expect(second[0]!.content).toContain('data-viz-gen');

    // 第三次请求：两条都因闲置被释放
    const third = (sentMessages[sentMessages.length - 1] ?? []).filter((m) => m.role === 'tool');
    expect(third).toHaveLength(2);
    expect(third.every((m) => released(m.content))).toBe(true);
  });

  it('闲置阈值没到就不动它（新旧共存）', async () => {
    script = [
      { kind: 'tool', calls: [{ name: 'skill_read', args: { name: 'old-one' } }] },
      { kind: 'tool', calls: [{ name: 'skill_read', args: { name: 'new-one' } }] },
      { kind: 'text', text: '好了。' },
    ];
    const ledger = new ResourceLedger();
    const events = await run({ ledger, eviction: { idleTurns: 3, pressureStart: 0 } });
    expect(events.some((e) => e.type === 'evict')).toBe(false);

    const last = (sentMessages[sentMessages.length - 1] ?? []).filter((m) => m.role === 'tool');
    expect(last).toHaveLength(2);
    expect(last.every((m) => !released(m.content))).toBe(true);
  });

  it('账本快照只往历史末尾追加、system 逐轮逐字不变（前缀缓存的前提）', async () => {
    script = [
      { kind: 'tool', calls: [{ name: 'skill_read', args: { name: 'meeting-recap' } }] },
      { kind: 'text', text: '读完了。' },
    ];
    const ledger = new ResourceLedger();
    await run({ ledger, eviction: { idleTurns: 0, pressureStart: 0 } });

    // 第一次请求：还没读，账本为空 → 没有快照尾巴（不该白占 token）
    const first = sentMessages[0] ?? [];
    expect(first[0]?.role).toBe('system');
    expect(first[first.length - 1]?.content ?? '').not.toContain('当前已装载的重型内容');

    // 第二次请求：账本里已有 meeting-recap → 快照作为一条 user 消息追加在**最后**
    const second = sentMessages[1] ?? [];
    const tail = second[second.length - 1];
    expect(tail?.role).toBe('user');
    expect(tail?.content ?? '').toContain('当前已装载的重型内容');
    expect(tail?.content ?? '').toContain('meeting-recap');
    expect(tail?.content ?? '').toContain('resource_release');

    // 关键：两轮的 system 逐字相同。
    // 以前账本拼进 system（「最后使用：N 轮前」每轮都在变）→ 第 0 条一变，
    // 提供方的前缀缓存整条作废，40 万 token 每轮按全价重算。
    expect(second[0]?.content).toBe(first[0]?.content);
    expect(second[0]?.content ?? '').not.toContain('当前已装载的重型内容');

    // 追加式：账本没再变就不重复追加 → 这一次请求里只有一条快照
    expect(second.filter((m) => (m.content ?? '').includes('自动状态快照'))).toHaveLength(1);
  });

  it('没有账本时行为完全不变（老调用方不受影响）', async () => {
    script = [
      { kind: 'tool', calls: [{ name: 'skill_read', args: { name: 'x' } }] },
      { kind: 'text', text: '好。' },
    ];
    const events = await run({ ledger: undefined as never });
    expect(events.some((e) => e.type === 'evict')).toBe(false);
    const lastSent = sentMessages[sentMessages.length - 1] ?? [];
    expect((lastSent.filter((m) => m.role === 'tool')[0]?.content ?? '').length).toBeGreaterThan(3000);
  });

  it('跨用户消息也能淘汰（轮次要累计，不能每条消息归零）', async () => {
    const ledger = new ResourceLedger();
    // 第一条用户消息：读一篇技能
    script = [
      { kind: 'tool', calls: [{ name: 'skill_read', args: { name: 'data-viz-gen' } }] },
      { kind: 'text', text: '读完了。' },
    ];
    await run({ ledger, eviction: { idleTurns: 2, pressureStart: 0 }, turnBase: 0 });
    expect(ledger.snapshot().filter((e) => e.state === 'loaded')).toHaveLength(1);

    // 第二条用户消息：历史带过来（真实场景里 toWire 会把上一轮的工具消息一起发）
    script = [{ kind: 'text', text: '收到。' }];
    const events2 = await run({
      ledger,
      eviction: { idleTurns: 2, pressureStart: 0 },
      turnBase: 2,
      userText: '收到？',
      history: [
        { role: 'user', content: '开始' },
        {
          role: 'assistant',
          content: '',
          toolCalls: [{ id: 'call_1_0', name: 'skill_read', arguments: '{"name":"data-viz-gen"}' }],
        },
        { role: 'tool', content: bigBody(4000) + 'data-viz-gen', toolCallId: 'call_1_0' },
        { role: 'user', content: '收到？' },
      ],
    });

    const evict = events2.find((e) => e.type === 'evict') as
      | { released: Array<{ label: string }> }
      | undefined;
    expect(evict).toBeDefined();
    expect(evict!.released[0]!.label).toBe('data-viz-gen');
  });

  it('压力淘汰会挑最大的先丢', async () => {
    script = [
      {
        kind: 'tool',
        calls: [
          { name: 'skill_read', args: { name: 'big-one' } },
          { name: 'other_tool', args: {} },
        ],
      },
      { kind: 'text', text: '完成。' },
    ];
    const ledger = new ResourceLedger();
    // 窗口压到很小，逼出 pressure 分支
    const events: AgentEvent[] = [];
    const config = {
      protocol: 'openai' as const,
      baseUrl: 'http://x',
      apiKey: 'k',
      modelId: 'm',
      maxOutputTokens: 1024,
      systemPrompt: '系统',
      tools: [],
      executeTool: async (name: string) =>
        name === 'skill_read'
          ? { ok: true, content: bigBody(9000) }
          : { ok: true, content: 'x'.repeat(3000) },
      contextWindow: 6_000,
      ledger,
      eviction: { idleTurns: 0, pressureStart: 0.2, pressureTarget: 0.05 },
      budget: { maxTurns: 6, maxToolCalls: 20, maxTokens: 1e7, maxDurationMs: 60_000, noProgressLimit: 99 },
    };
    for await (const ev of runAgent(config as never, [{ role: 'user', content: 'go' }], {
      signal: new AbortController().signal,
      autoExtend: false,
    })) {
      events.push(ev);
    }
    const evict = events.find((e) => e.type === 'evict') as
      | { released: Array<{ label: string; reason: string }> }
      | undefined;
    expect(evict).toBeDefined();
    expect(evict!.released[0]!.label).toBe('big-one');
    expect(evict!.released[0]!.reason).toBe('pressure');
  });
});
