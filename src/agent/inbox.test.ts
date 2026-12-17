// 「插入发送」的行为测试。
//
// 需求：Agent 在跑的时候用户还能补充内容（异步任务 + 中途对话）。
// 关键约束：不打断当前请求；补充内容必须出现在**下一轮**请求的上下文里。

import { beforeEach, describe, expect, it, vi } from 'vitest';

/** 每次请求时快照 messages，用来断言注入时机 */
let seen: string[][] = [];
let callIndex = 0;
let scripted: Array<{ toolCalls?: Array<{ id: string; name: string; arguments: string }>; text?: string }> = [];

/** 由测试注入：模拟「用户在第一次请求进行中打字」 */
let onFirstRequest: (() => void) | null = null;

vi.mock('@/llm/client', () => ({
  streamWithRecovery: async function* (args: { messages: { role: string; content: string }[] }) {
    seen.push(args.messages.map((m) => `${m.role}:${m.content}`));
    if (callIndex === 0 && onFirstRequest) {
      // 请求正在进行时，用户插话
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
import type { AgentEvent } from '@/core/types';
import type { WireMessage } from '@/llm/types';

interface Inbox {
  inbox: { drain(): WireMessage[] };
  drains: number;
}

/** 建一个可手动 push 的队列 */
function makeQueue(): Inbox & { push: (text: string) => void } {
  const q: WireMessage[] = [];
  const box: Inbox & { push: (text: string) => void } = {
    drains: 0,
    push: (text: string) => {
      q.push({ role: 'user', content: text });
    },
    inbox: {
      drain: () => {
        box.drains += 1;
        return q.splice(0, q.length);
      },
    },
  };
  return box;
}

async function run(inbox?: { drain(): WireMessage[] }) {
  scripted = [
    { toolCalls: [{ id: 'c1', name: 'fs_list', arguments: JSON.stringify({ path: '.' }) }] },
    { toolCalls: [{ id: 'c2', name: 'fs_list', arguments: JSON.stringify({ path: '.' }) }] },
    { text: '完成' },
  ];
  callIndex = 0;
  seen = [];

  const events: AgentEvent[] = [];
  const ac = new AbortController();
  const messages: WireMessage[] = [{ role: 'user', content: '开始干活' }];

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
      executeTool: async () => ({ ok: true, content: '{"ok":true}' }),
      budget: { maxTurns: 6, maxToolCalls: 10 },
    },
    messages,
    { signal: ac.signal, autoExtend: false, inbox },
  )) {
    events.push(ev);
  }
  return { events, requests: seen };
}

describe('插入发送（任务进行中的补充）', () => {
  beforeEach(() => {
    seen = [];
    callIndex = 0;
    onFirstRequest = null;
  });

  it('补充内容进入下一轮请求，而不是当前这轮', async () => {
    const q = makeQueue();
    // 第一次请求进行中插话
    onFirstRequest = () => q.push('把所有输出改成英文');

    const { events, requests } = await run(q.inbox);

    expect(requests.length).toBeGreaterThanOrEqual(2);
    // 当前这轮（第 1 次请求）看不到
    expect(requests[0]?.some((m) => m.includes('把所有输出改成英文'))).toBe(false);
    // 下一轮能看到
    expect(requests[1]?.some((m) => m.includes('把所有输出改成英文'))).toBe(true);
    // 事件里报告了注入
    expect(events.filter((e) => e.type === 'injected')).toHaveLength(1);
  });

  it('没有补充时不会凭空插入消息', async () => {
    const q = makeQueue();
    const { events, requests } = await run(q.inbox);
    const allUserLines = requests.flat().filter((m) => m.startsWith('user:'));
    expect(allUserLines.every((m) => m.includes('开始干活'))).toBe(true);
    expect(events.filter((e) => e.type === 'injected')).toHaveLength(0);
  });

  it('队列只被消费一次（不会每轮重复追加）', async () => {
    const q = makeQueue();
    onFirstRequest = () => q.push('补充一次');
    const { requests } = await run(q.inbox);

    // 注入之后每一轮都能看到它（这是上下文），但每轮只该有一条，
    // 说明 drain 过之后队列是空的，没有每轮重复 push。
    for (const req of requests.slice(1)) {
      expect(req.filter((m) => m.includes('补充一次'))).toHaveLength(1);
    }
    // drain 每轮都调用过（不是只调一次就关掉）
    expect(q.drains).toBeGreaterThan(1);
  });

  it('多条补充保持先进先出', async () => {
    const q = makeQueue();
    onFirstRequest = () => {
      q.push('第一条补充');
      q.push('第二条补充');
    };
    const { requests } = await run(q.inbox);
    const first = requests[1] ?? [];
    const i1 = first.findIndex((m) => m.includes('第一条补充'));
    const i2 = first.findIndex((m) => m.includes('第二条补充'));
    expect(i1).toBeGreaterThanOrEqual(0);
    expect(i2).toBeGreaterThan(i1);
  });
});
