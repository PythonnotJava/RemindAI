// 「突然停了」的修复：卡住/空回复要自动重试 3 次，仍然不行就报错（UI 显示错误条 + 继续）。
//
// 真实事故（Polo-Agent 会话）：连续 3 轮工具失败（pnpm install 退出码 1 →
// approve-builds 超时 → typecheck 退出码 1）后，循环以 no_progress 静默收场 ——
// 不发任何事件，用户看到的就是 Agent 毫无征兆地停了。

import { describe, expect, it, vi } from 'vitest';

interface SeenRequest {
  messages: Array<{ role: string; content: string; toolCallId?: string }>;
}

let requests: SeenRequest[] = [];
let callIndex = 0;
let scripted: Array<{ toolCalls?: Array<{ id: string; name: string; arguments: string }>; text?: string }> = [];

vi.mock('@/llm/client', () => ({
  streamWithRecovery: async function* (args: SeenRequest) {
    requests.push({ messages: args.messages.map((m) => ({ ...m })) });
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

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

async function run(tools: Record<string, 'ok' | 'fail'>) {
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
      contextWindow: 100_000,
      executeTool: async (name) => {
        await sleep(1);
        return tools[name] === 'ok'
          ? { ok: true, content: '{"ok":true}' }
          : { ok: false, content: JSON.stringify({ exit_code: 1, stderr: 'command failed' }) };
      },
      budget: { maxTurns: 30, maxToolCalls: 60 },
    },
    [{ role: 'user', content: '开始' }],
    { signal: ac.signal, autoExtend: false },
  )) {
    events.push(ev);
  }
  return events;
}

const failCall = [{ id: 'c1', name: 'bad_tool', arguments: '{}' }];
const goodCall = [{ id: 'c2', name: 'good_tool', arguments: '{}' }];

describe('卡住时自动重试 3 次', () => {
  it('连续无进展 → 先催 3 次（带失败摘要），仍失败才报错（错误条 + 继续）', async () => {
    scripted = [{ toolCalls: failCall }];
    callIndex = 0;
    requests = [];
    const events = await run({ bad_tool: 'fail' });

    // 3 轮无进展 + 3 次重试 = 6 次请求
    expect(requests).toHaveLength(6);

    // 第 4 次请求里带着 stall_retry 提示和第 4 次尝试标记
    const r4 = requests[3]!.messages.map((m) => m.content).join('\n');
    expect(r4).toContain('<stall_retry attempt="1">');
    expect(r4).toContain('bad_tool');
    const r6 = requests[5]!.messages.map((m) => m.content).join('\n');
    expect(r6).toContain('<stall_retry attempt="3">');

    // 最后不是静默收场：有 error 事件，文案带「没有进展」和最后一次失败
    const err = events.find((e) => e.type === 'error') as { message: string } | undefined;
    expect(err).toBeTruthy();
    expect(err!.message).toContain('没有进展');
    expect(err!.message).toContain('bad_tool');
    expect(err!.message).toContain('exit 1');
    // done 的 reason 是 error（不是 no_progress）
    const done = events.find((e) => e.type === 'done') as { reason: string } | undefined;
    expect(done?.reason).toBe('error');
  });

  it('重试后有了进展 → 正常继续，不报错', async () => {
    scripted = [
      { toolCalls: failCall },
      { toolCalls: failCall },
      { toolCalls: failCall }, // 这里触发第 1 次重试
      { toolCalls: goodCall }, // 重试后成功
      { text: '完成了' },
    ];
    callIndex = 0;
    requests = [];
    const events = await run({ bad_tool: 'fail', good_tool: 'ok' });

    expect(events.some((e) => e.type === 'error')).toBe(false);
    const done = events.find((e) => e.type === 'done') as { reason: string } | undefined;
    expect(done?.reason).toBe('completed');
    expect(requests).toHaveLength(5);
  });

  it('空回复（既没说话也没调工具）也按卡住处理：重试 3 次后报错', async () => {
    scripted = [{ text: '' }];
    callIndex = 0;
    requests = [];
    const events = await run({});

    expect(requests).toHaveLength(4); // 1 次原始 + 3 次重试
    const err = events.find((e) => e.type === 'error') as { message: string } | undefined;
    expect(err?.message).toContain('没有进展');
    expect((events.find((e) => e.type === 'done') as { reason: string } | undefined)?.reason).toBe('error');
  });
});
