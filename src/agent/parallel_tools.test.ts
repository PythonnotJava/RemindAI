// 同轮工具并发（按「资源冲突」调度）+ 中途插话的收尾捕获。
//
// 1. 只要不冲突就能一起跑：读不同文件、写不同文件、画图、系统探测……
//    撞上同一资源的写/读才排队；shell_exec 这类黑盒独占。
// 2. 滑动窗口：谁先跑完谁出队，队列里下一个不冲突的立刻补上。
// 3. 用户在这轮插话、而模型这轮正好没有工具调用（准备收尾）时，那句话必须当轮进上下文。

import { describe, expect, it, vi } from 'vitest';

interface SeenRequest {
  messages: Array<{ role: string; content: string; toolCallId?: string }>;
}

let requests: SeenRequest[] = [];
let callIndex = 0;
let scripted: Array<{ toolCalls?: Array<{ id: string; name: string; arguments: string }>; text?: string }> = [];
let onFirstRequest: (() => void) | null = null;

vi.mock('@/llm/client', () => ({
  streamWithRecovery: async function* (args: SeenRequest) {
    requests.push({ messages: args.messages.map((m) => ({ ...m })) });
    if (callIndex === 0 && onFirstRequest) {
      onFirstRequest();
      onFirstRequest = null;
    }
    const step = scripted[Math.min(callIndex, scripted.length - 1)];
    callIndex += 1;
    const toolCalls = step?.toolCalls ?? [];
    const text = step?.text ?? '';
    if (text) yield { type: 'text', text };
    yield {
      type: 'done',
      text,
      reasoning: '',
      toolCalls,
      finishReason: toolCalls.length > 0 ? 'tool_calls' : 'stop',
      promptTokens: 10,
      completionTokens: 5,
    };
  },
}));

const { runAgent } = await import('./loop');
const { footprintOf } = await import('./tool_conflict');
import type { Footprint } from './tool_conflict';
import type { AgentEvent } from '@/core/types';
import type { WireMessage } from '@/llm/types';

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const WS = 'C:\\ws';

async function run(opts: {
  footprintOf?: (name: string, args: Record<string, unknown>) => Footprint;
  toolConcurrency?: number;
  delayMs?: number;
  /** 按 args.path ?? args.prompt 给每次调用设不同耗时（验证"先跑完的先补位"） */
  delays?: Record<string, number>;
  inbox?: { drain(): WireMessage[]; has?(): boolean };
}) {
  const events: AgentEvent[] = [];
  const starts: number[] = [];
  const ac = new AbortController();
  const t0 = Date.now();

  for await (const ev of runAgent(
    {
      protocol: 'openai',
      baseUrl: 'http://x',
      apiKey: 'k',
      modelId: 'm',
      maxOutputTokens: 1000,
      systemPrompt: '',
      tools: [],
      contextWindow: 100_000,
      footprintOf: opts.footprintOf,
      toolConcurrency: opts.toolConcurrency,
      executeTool: async (_name, args) => {
        starts.push(Date.now() - t0);
        const key = String((args as { path?: string; prompt?: string }).path ?? (args as { prompt?: string }).prompt ?? '');
        await sleep(opts.delays?.[key] ?? opts.delayMs ?? 120);
        return { ok: true, content: '{"ok":true}' };
      },
      budget: { maxTurns: 6, maxToolCalls: 20 },
    },
    [{ role: 'user', content: '开始' }],
    { signal: ac.signal, autoExtend: false, inbox: opts.inbox },
  )) {
    events.push(ev);
  }
  return { events, starts, elapsed: Date.now() - t0 };
}

const threeCalls = [
  { id: 'c1', name: 'generate_image', arguments: JSON.stringify({ prompt: '猫' }) },
  { id: 'c2', name: 'generate_image', arguments: JSON.stringify({ prompt: '狗' }) },
  { id: 'c3', name: 'generate_image', arguments: JSON.stringify({ prompt: '鸟' }) },
];

/** 用真实足迹函数（工作区路径传进来，相对路径才和绝对路径对得上） */
const fp = (name: string, args: Record<string, unknown>) => footprintOf(name, args, WS);

describe('同轮工具并发（按资源冲突）', () => {
  it('不冲突 → 同时开始，总耗时约等于单个', async () => {
    scripted = [{ toolCalls: threeCalls }, { text: '画完了' }];
    callIndex = 0;
    requests = [];
    const { starts, elapsed } = await run({ footprintOf: fp, toolConcurrency: 4 });

    expect(starts).toHaveLength(3);
    expect(Math.max(...starts) - Math.min(...starts)).toBeLessThan(60);
    // 串行至少 3×120=360ms
    expect(elapsed).toBeLessThan(320);
  });

  it('不传后足迹函数 → 默认全串行（保守）', async () => {
    scripted = [{ toolCalls: threeCalls }, { text: '画完了' }];
    callIndex = 0;
    requests = [];
    const { starts } = await run({});
    expect(starts[1]! - starts[0]!).toBeGreaterThanOrEqual(100);
  });

  it('写不同文件可以并行（不再因为"是写操作"就串行）', async () => {
    const calls = ['a.txt', 'b.txt', 'c.txt'].map((p, i) => ({
      id: `c${i + 1}`,
      name: 'fs_write',
      arguments: JSON.stringify({ path: p, content: 'x' }),
    }));
    scripted = [{ toolCalls: calls }, { text: '写完了' }];
    callIndex = 0;
    requests = [];
    const { starts, elapsed } = await run({ footprintOf: fp, toolConcurrency: 8 });
    expect(Math.max(...starts) - Math.min(...starts)).toBeLessThan(60);
    expect(elapsed).toBeLessThan(320);
  });

  it('写同一个文件必须排队（谁后写谁赢，不能并行）', async () => {
    const calls = [1, 2].map((n) => ({
      id: `c${n}`,
      name: 'fs_write',
      arguments: JSON.stringify({ path: 'a.txt', content: `v${n}` }),
    }));
    scripted = [{ toolCalls: calls }, { text: '写完了' }];
    callIndex = 0;
    requests = [];
    const { starts } = await run({ footprintOf: fp, toolConcurrency: 8 });
    expect(starts[1]! - starts[0]!).toBeGreaterThanOrEqual(100);
  });

  it('读 + 写 同一个文件冲突；写 a.txt 和读 b.txt 不冲突', async () => {
    // 1) 同一个文件：串行
    scripted = [
      {
        toolCalls: [
          { id: 'c1', name: 'fs_read', arguments: JSON.stringify({ path: 'a.txt' }) },
          { id: 'c2', name: 'fs_write', arguments: JSON.stringify({ path: 'a.txt', content: 'x' }) },
        ],
      },
      { text: '好了' },
    ];
    callIndex = 0;
    requests = [];
    const a = await run({ footprintOf: fp, toolConcurrency: 8 });
    expect(a.starts[1]! - a.starts[0]!).toBeGreaterThanOrEqual(100);

    // 2) 不同文件：并行
    scripted = [
      {
        toolCalls: [
          { id: 'c1', name: 'fs_read', arguments: JSON.stringify({ path: 'b.txt' }) },
          { id: 'c2', name: 'fs_write', arguments: JSON.stringify({ path: 'a.txt', content: 'x' }) },
        ],
      },
      { text: '好了' },
    ];
    callIndex = 0;
    requests = [];
    const b = await run({ footprintOf: fp, toolConcurrency: 8 });
    expect(Math.abs(b.starts[1]! - b.starts[0]!)).toBeLessThan(60);
  });

  it('两个读同一个文件可以并行（纯读不冲突）', async () => {
    scripted = [
      {
        toolCalls: [
          { id: 'c1', name: 'fs_read', arguments: JSON.stringify({ path: 'a.txt' }) },
          { id: 'c2', name: 'fs_read', arguments: JSON.stringify({ path: 'a.txt' }) },
        ],
      },
      { text: '好了' },
    ];
    callIndex = 0;
    requests = [];
    const { starts } = await run({ footprintOf: fp, toolConcurrency: 8 });
    expect(Math.abs(starts[1]! - starts[0]!)).toBeLessThan(60);
  });

  it('shell_exec 独占：要等手上跑完才起', async () => {
    scripted = [
      {
        toolCalls: [
          { id: 'c1', name: 'fs_read', arguments: JSON.stringify({ path: 'a.txt' }) },
          { id: 'c2', name: 'shell_exec', arguments: JSON.stringify({ path: 'sh' }) },
        ],
      },
      { text: '好了' },
    ];
    callIndex = 0;
    requests = [];
    const { starts } = await run({
      footprintOf: fp,
      toolConcurrency: 8,
      delays: { 'a.txt': 100, sh: 60 },
    });
    // c1 先跑；c2 是独占 → 必须等 c1 结束（≥90ms）
    expect(starts[1]! - starts[0]!).toBeGreaterThanOrEqual(90);
  });

  it('shell_exec 独占：它跑的时候别的调用不许插队', async () => {
    scripted = [
      {
        toolCalls: [
          { id: 'c1', name: 'shell_exec', arguments: JSON.stringify({ path: 'sh' }) },
          { id: 'c2', name: 'fs_read', arguments: JSON.stringify({ path: 'b.txt' }) },
        ],
      },
      { text: '好了' },
    ];
    callIndex = 0;
    requests = [];
    const { starts } = await run({
      footprintOf: fp,
      toolConcurrency: 8,
      delays: { sh: 100, 'b.txt': 60 },
    });
    expect(starts[1]! - starts[0]!).toBeGreaterThanOrEqual(90);
  });

  it('队头被阻塞不会堵住后面不冲突的调用', async () => {
    scripted = [
      {
        toolCalls: [
          { id: 'c1', name: 'fs_write', arguments: JSON.stringify({ path: 'a.txt', content: '1' }) },
          { id: 'c2', name: 'fs_write', arguments: JSON.stringify({ path: 'a.txt', content: '2' }) },
          { id: 'c3', name: 'fs_write', arguments: JSON.stringify({ path: 'c.txt', content: '3' }) },
        ],
      },
      { text: '好了' },
    ];
    callIndex = 0;
    requests = [];
    const { starts } = await run({
      footprintOf: fp,
      toolConcurrency: 8,
      delays: { 'a.txt': 200, 'c.txt': 60 },
    });
    // c1 先起；c2 与它冲突（同一个 a.txt）→ 排队；c3 不冲突 → 立刻跟 c1 并行
    expect(Math.abs(starts[1]! - starts[0]!)).toBeLessThan(60);
    // c2 要等 c1 跑完（~200ms）才轮到
    expect(starts[2]!).toBeGreaterThanOrEqual(180);
  });

  it('并发执行后，tool 消息仍按 tool_calls 的原顺序写回上下文', async () => {
    scripted = [{ toolCalls: threeCalls }, { text: '画完了' }];
    callIndex = 0;
    requests = [];
    await run({ footprintOf: fp, toolConcurrency: 4 });

    const second = requests[1]?.messages ?? [];
    const toolMsgs = second.filter((m) => m.role === 'tool');
    expect(toolMsgs.map((m) => m.toolCallId)).toEqual(['c1', 'c2', 'c3']);
  });

  it('并发上限生效：上限 2 时三个任务分两批', async () => {
    scripted = [{ toolCalls: threeCalls }, { text: '画完了' }];
    callIndex = 0;
    requests = [];
    const { starts } = await run({ footprintOf: fp, toolConcurrency: 2 });

    // 前两个同时起跑，第三个要等
    expect(Math.abs(starts[1]! - starts[0]!)).toBeLessThan(60);
    expect(starts[2]! - starts[0]!).toBeGreaterThanOrEqual(100);
  });

  it('滑动窗口：谁先跑完就把队列里下一个补上，不等整批', async () => {
    // 4 个不冲突、上限 2；b 很慢（320ms），a/c/d 各 100ms
    const calls = ['a', 'b', 'c', 'd'].map((p, i) => ({
      id: `c${i + 1}`,
      name: 'generate_image',
      arguments: JSON.stringify({ prompt: p }),
    }));
    scripted = [{ toolCalls: calls }, { text: '好了' }];
    callIndex = 0;
    requests = [];
    const { starts } = await run({
      footprintOf: fp,
      toolConcurrency: 2,
      delays: { a: 100, b: 320, c: 100, d: 100 },
    });

    // 前两个同时起跑
    expect(Math.abs(starts[1]! - starts[0]!)).toBeLessThan(60);
    // a 跑完（~100ms）立刻补 c —— 「按批」的实现要等 b（320ms）跑完才会动
    expect(starts[2]!).toBeLessThan(220);
    // c 跑完（~200ms）立刻补 d
    expect(starts[3]!).toBeLessThan(320);
    expect(starts[3]!).toBeGreaterThanOrEqual(150);
  });
});

describe('插入发送：模型收尾那一轮也要看到', () => {
  it('这轮没有工具调用但用户插了话 → 不结束，再跑一轮并带上补充', async () => {
    const q: WireMessage[] = [];
    const inbox = {
      drain: () => q.splice(0, q.length),
      has: () => q.length > 0,
    };
    scripted = [{ text: '我理解你要画 10 张图' }];
    callIndex = 0;
    requests = [];
    // 第一次请求进行中用户插话
    onFirstRequest = () => q.push({ role: 'user', content: '改成 8 张，横版' });

    const { events } = await run({ inbox });

    // 至少又发了一次请求，而不是直接收尾
    expect(requests.length).toBeGreaterThanOrEqual(2);
    // 第二次请求里能看到补充内容
    expect(
      (requests[1]?.messages ?? []).some((m) => m.content.includes('改成 8 张，横版')),
    ).toBe(true);
    // 事件里报告了注入，并带上正文（UI 要靠它补进对话记录）
    const injected = events.filter((e) => e.type === 'injected') as Array<{
      count: number;
      texts?: string[];
    }>;
    expect(injected).toHaveLength(1);
    expect(injected[0]?.texts?.[0]).toContain('改成 8 张，横版');
  });

  it('队列空时不额外跑一轮', async () => {
    const q: WireMessage[] = [];
    const inbox = { drain: () => q.splice(0, q.length), has: () => q.length > 0 };
    scripted = [{ text: '完成' }];
    callIndex = 0;
    requests = [];
    const { events } = await run({ inbox });
    expect(requests).toHaveLength(1);
    expect(events.some((e) => e.type === 'done')).toBe(true);
  });
});
