// 前缀稳定性：同一个 run 里，后一次请求必须以前一次请求的**整段**开头。
//
// 这是提供方前缀缓存（OpenAI 自动 / Anthropic cache_control）能命中的唯一前提。
// 事故现场：账本（「当前占着重型内容」）每轮被重写进 messages[0] 的 system，
// 第 0 条一变，400k token 的 prompt 每轮按全价重算（日志：1305 次请求、
// prompt 中位数 33.9 万，相邻请求 99.8% 逐字相同）。

import { describe, expect, it, vi } from 'vitest';
import type { AgentEvent } from '@/core/types';
import type { LlmStreamEvent, WireToolCall } from '@/llm/types';

type Step = { kind: 'tool'; calls: Array<{ name: string; args: Record<string, unknown> }> } | { kind: 'text' };

let script: Step[] = [];
let step = 0;
let sent: Array<Array<{ role: string; content: string }>> = [];

vi.mock('@/llm/client', () => ({
  streamWithRecovery: async function* (req: { messages: Array<{ role: string; content: string }> }) {
    sent.push(req.messages.map((m) => ({ role: m.role, content: m.content ?? '' })));
    const s = script[Math.min(step, script.length - 1)]!;
    step++;
    if (s.kind === 'text') {
      yield { type: 'text', text: '好' } as unknown as LlmStreamEvent;
      yield { type: 'done', toolCalls: [], promptTokens: 100, completionTokens: 5 } as unknown as LlmStreamEvent;
      return;
    }
    const toolCalls: WireToolCall[] = s.calls.map((c, i) => ({
      id: `call_${step}_${i}`,
      name: c.name,
      arguments: JSON.stringify(c.args),
    }));
    yield { type: 'done', toolCalls, promptTokens: 100, completionTokens: 5 } as unknown as LlmStreamEvent;
  },
}));

import { runAgent } from './loop';
import { ResourceLedger } from './resources';

async function run(ledger: ResourceLedger): Promise<AgentEvent[]> {
  const events: AgentEvent[] = [];
  const config = {
    protocol: 'openai' as const,
    baseUrl: 'http://x',
    apiKey: 'k',
    modelId: 'm',
    maxOutputTokens: 1024,
    systemPrompt: '你是测试助手。',
    tools: [],
    executeTool: async (name: string, args: Record<string, unknown>) =>
      name === 'skill_read'
        ? { ok: true, content: '技能正文。'.repeat(400) + String(args.name) }
        : { ok: true, content: 'ok' },
    contextWindow: 200_000,
    ledger,
    eviction: { idleTurns: 0, pressureStart: 0 },
    budget: { maxTurns: 8, maxToolCalls: 20, maxTokens: 1e8, maxDurationMs: 60_000, noProgressLimit: 99 },
  };
  for await (const ev of runAgent(
    config as never,
    [{ role: 'user', content: '开始' }] as never,
    { signal: new AbortController().signal, autoExtend: false },
  )) {
    events.push(ev);
  }
  return events;
}

describe('同一 run 内的前缀稳定性', () => {
  it('后一次请求以前一次请求的整段开头（账本换了也只在末尾追加）', async () => {
    script = [
      { kind: 'tool', calls: [{ name: 'skill_read', args: { name: 'alpha' } }] },
      { kind: 'tool', calls: [{ name: 'skill_read', args: { name: 'beta' } }] },
      { kind: 'text' },
    ];
    step = 0;
    sent = [];
    await run(new ResourceLedger());

    expect(sent.length).toBe(3);
    for (let i = 1; i < sent.length; i++) {
      const prev = sent[i - 1]!;
      const cur = sent[i]!;
      expect(cur.length).toBeGreaterThanOrEqual(prev.length);
      expect(cur.slice(0, prev.length)).toEqual(prev);
    }

    // system 全程逐字相同，而且不再随账本变化
    const sys = sent.map((m) => m[0]!.content);
    expect(new Set(sys).size).toBe(1);
    expect(sys[0]).toBe('你是测试助手。');

    // 账本快照是追加进来的独立消息（不是把 system 改了）
    const last = sent[sent.length - 1]!;
    expect(last.some((m) => m.content.includes('自动状态快照'))).toBe(true);
    expect(last.filter((m) => m.content.includes('自动状态快照')).length).toBeGreaterThanOrEqual(2);
  });
});
