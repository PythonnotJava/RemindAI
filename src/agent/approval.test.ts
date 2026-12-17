import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * 手动模式确认流程的测试。
 *
 * 这是安全边界：写文件 / 删文件 / 执行命令在手动模式下必须先经用户同意。
 * 之前这里是个空开关（requiresApproval 定义了却从不调用），
 * 所以必须有测试守着，防止再退化成摆设。
 */

/** 每个用例自定义「模型」这一轮要返回什么 */
let scripted: Array<{ toolCalls?: Array<{ id: string; name: string; arguments: string }>; text?: string }> = [];
let callIndex = 0;

vi.mock('@/llm/client', () => ({
  streamWithRecovery: async function* () {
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

import type { AgentEvent } from '@/core/types';
import type { WireMessage } from '@/llm/types';

interface RunOpts {
  needsApproval?: (name: string) => boolean;
  approve?: boolean;
}

async function run(
  opts: RunOpts,
  executed: string[],
): Promise<AgentEvent[]> {
  scripted = [
    {
      toolCalls: [
        { id: 'c1', name: 'fs_write', arguments: JSON.stringify({ path: 'a.txt', content: 'x' }) },
      ],
    },
    { text: '完成' },
  ];
  callIndex = 0;

  const events: AgentEvent[] = [];
  const ac = new AbortController();
  const messages: WireMessage[] = [{ role: 'user', content: '写个文件' }];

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
      needsApproval: opts.needsApproval,
      requestApproval: opts.needsApproval
        ? async () => {
            heights.push(1);
            return opts.approve ?? false;
          }
        : undefined,
      executeTool: async (name) => {
        executed.push(name);
        return { ok: true, content: '{"written":true}' };
      },
      budget: { maxTurns: 4, maxToolCalls: 10 },
    },
    messages,
    { signal: ac.signal, autoExtend: false },
  )) {
    events.push(ev);
  }
  return events;
}

const heights: number[] = [];

describe('手动模式工具确认', () => {
  beforeEach(() => {
    heights.length = 0;
  });

  it('需要确认且用户同意时，工具真的执行了', async () => {
    const executed: string[] = [];
    const events = await run({ needsApproval: () => true, approve: true }, executed);

    expect(executed).toEqual(['fs_write']);
    expect(events.some((e) => e.type === 'approval_request')).toBe(true);
    const results = events.filter((e) => e.type === 'tool_result') as Array<{ ok: boolean }>;
    expect(results[0]?.ok).toBe(true);
  });

  it('用户拒绝时，工具绝不能执行', async () => {
    const executed: string[] = [];
    const events = await run({ needsApproval: () => true, approve: false }, executed);

    expect(executed).toEqual([]);
    const results = events.filter((e) => e.type === 'tool_result') as Array<{
      ok: boolean;
      result: string;
    }>;
    expect(results[0]?.ok).toBe(false);
    expect(results[0]?.result).toContain('USER_REJECTED');
  });

  it('拒绝后仍会继续跑，不会整轮中断', async () => {
    const executed: string[] = [];
    const events = await run({ needsApproval: () => true, approve: false }, executed);
    expect(events.some((e) => e.type === 'done')).toBe(true);
  });

  it('不需要确认的工具（完全模式）直接执行，不弹确认', async () => {
    const executed: string[] = [];
    const events = await run({ needsApproval: () => false, approve: false }, executed);

    expect(executed).toEqual(['fs_write']);
    expect(events.some((e) => e.type === 'approval_request')).toBe(false);
    expect(heights.length).toBe(0);
  });

  it('未提供 needsApproval 时默认不拦截', async () => {
    const executed: string[] = [];
    const events = await run({}, executed);
    expect(executed).toEqual(['fs_write']);
    expect(events.some((e) => e.type === 'approval_request')).toBe(false);
  });

  it('approval_request 事件在工具执行之前发出', async () => {
    const executed: string[] = [];
    const events = await run({ needsApproval: () => true, approve: true }, executed);

    const approvalIdx = events.findIndex((e) => e.type === 'approval_request');
    const startIdx = events.findIndex((e) => e.type === 'tool_start');
    const resultIdx = events.findIndex((e) => e.type === 'tool_result');

    expect(approvalIdx).toBeGreaterThanOrEqual(0);
    expect(startIdx).toBeLessThan(approvalIdx);
    expect(approvalIdx).toBeLessThan(resultIdx);
  });

  it('requestApproval 抛错时按拒绝处理（失败即关闭）', async () => {
    scripted = [
      {
        toolCalls: [
          { id: 'c1', name: 'fs_write', arguments: JSON.stringify({ path: 'a.txt' }) },
        ],
      },
      { text: 'ok' },
    ];
    callIndex = 0;

    const executed: string[] = [];
    const events: AgentEvent[] = [];
    const ac = new AbortController();

    for await (const ev of runAgent(
      {
        protocol: 'openai',
        baseUrl: 'http://x',
        apiKey: 'k',
        modelId: 'm',
        maxOutputTokens: 1000,
        systemPrompt: '',
        tools: [],
        needsApproval: () => true,
        requestApproval: async () => {
          throw new Error('UI 崩了');
        },
        executeTool: async (name) => {
          executed.push(name);
          return { ok: true, content: '{}' };
        },
        budget: { maxTurns: 4, maxToolCalls: 10 },
      },
      [{ role: 'user', content: 'x' }],
      { signal: ac.signal, autoExtend: false },
    )) {
      events.push(ev);
    }

    expect(executed).toEqual([]);
  });
});
