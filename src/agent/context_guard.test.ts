import { beforeEach, expect, it, vi } from 'vitest';
import { ContextOverflowError, type LlmRequest, type WireMessage } from '@/llm/types';
import { runAgent, type AgentConfig } from './loop';
import { compactMessages, estimateMessagesTokens, estimateTools, recentContext, summarizeTextWithModel, summarizeWithModel } from './context';

const calls: LlmRequest[] = [];
let reject: (r: LlmRequest) => void;
vi.mock('@/llm/client', () => ({
  streamWithRecovery: async function* (req: LlmRequest) {
    calls.push({ ...req, messages: [...req.messages] });
    reject(req);
    yield { type: 'text', text: '这是本轮任务的完整摘要。' };
    yield { type: 'done', toolCalls: [], finishReason: 'stop', promptTokens: 100, completionTokens: 10 };
  },
}));
vi.mock('@/core/log', () => ({ log: vi.fn(), logError: vi.fn() }));
beforeEach(() => { calls.length = 0; reject = () => {}; });
const target = { protocol: 'openai' as const, baseUrl: 'mock', apiKey: '', modelId: 'mock',
  contextWindow: 8000, maxOutputTokens: 5000 };
const user = (content: string): WireMessage => ({ role: 'user', content });
const tool = { name: 'read', description: 'x'.repeat(1200), parameters: {} };
async function run(messages: WireMessage[], overrides: Partial<AgentConfig> = {}) {
  const events = [];
  for await (const event of runAgent({
    ...target, systemPrompt: '系统指令', tools: [tool], executeTool: async () => ({ ok: true, content: '' }),
    compact: (m, targetTokens) => compactMessages(m, { targetTokens, fidelity: 'balanced',
      summarize: (head, f) => summarizeWithModel(target, head, f) }),
    ...overrides,
  }, messages, { signal: new AbortController().signal, autoExtend: false })) events.push(event);
  return events;
}
function checkBudget(window = target.contextWindow) {
  for (const r of calls) {
    expect(estimateMessagesTokens(r.messages) + estimateTools(r.tools) + r.maxOutputTokens)
      .toBeLessThanOrEqual(window * 0.85);
  }
}
it('spans mixed language, long lines and emoji without losing text', async () => {
  const body = ('abc你好🌲'.repeat(1100) + '\n').repeat(4);
  await summarizeTextWithModel(target, body, 'balanced');
  expect(calls.length).toBeGreaterThan(2);
  expect(calls.map(c => c.messages[1]!.content).join('')).toBe(body);
  checkBudget();
});
it.each([400, 524])('summary HTTP %i never forwards 1.98M tokens into a 1M window', async code => {
  const history = [user('x'.repeat(7_910_000)), user('当前任务')];
  reject = r => { if (!r.tools.length) throw new Error('HTTP ' + code); };
  const events = await run(history, { contextWindow: 1_000_000, maxOutputTokens: 384_000 });
  expect(events.some(e => e.type === 'compact' && e.localOnly)).toBe(true);
  expect(calls).toHaveLength(2);
  expect(calls[1]!.messages.at(-1)?.content).toBe('当前任务');
  expect(history[0]!.content.length).toBe(7_910_000);
  checkBudget(1_000_000);
});
it('blocks oversized latest user input and tools before sending', async () => {
  expect((await run([user('大'.repeat(15000))])).some(e => e.type === 'error')).toBe(true);
  await run([user('hi')], { getTools: () => Array(30).fill(tool) });
  expect(calls).toHaveLength(0);
});
it('keeps current user and paired tools across synthetic snapshots', () => {
  const group: WireMessage[] = [
    { role: 'assistant', content: '', toolCalls: [{ id: 'a', name: 'read', arguments: '{}' }] },
    { role: 'tool', toolCallId: 'a', content: 'OK' },
  ];
  const suffix = [user('任务'), ...group, { ...user('状态快照'), synthetic: true }];
  const trimmed = recentContext([user('x'.repeat(30000)), ...suffix], 500);
  expect(trimmed.slice(1)).toEqual(suffix);
  group[1]!.content = 'x'.repeat(20000);
  const preview = recentContext(suffix, 500);
  expect(preview.some(m => m.role === 'tool')).toBe(false);
  expect(preview.some(m => m.content.includes('近期工具结果'))).toBe(true);
});
it('stops after one strictly smaller context retry', async () => {
  reject = () => { throw new ContextOverflowError('maximum context length'); };
  const events = await run([user('x'.repeat(8000)), user('now')]);
  expect(calls).toHaveLength(2);
  expect(estimateMessagesTokens(calls[1]!.messages)).toBeLessThan(estimateMessagesTokens(calls[0]!.messages));
  expect(events.at(-1)).toMatchObject({ type: 'done', reason: 'error' });
});
it('does not retry unchanged when compact returns the original array', async () => {
  reject = () => { throw new ContextOverflowError('maximum context length'); };
  await run([user('only')]);
  expect(calls).toHaveLength(1);
});
it('preserves earlier summaries and maps tool fanout back to UI IDs', async () => {
  const history: WireMessage[] = [
    { role: 'system', content: '[上下文摘要] 旧目标' },
    { ...user('start'), sourceId: 'u1' },
    { role: 'assistant', sourceId: 'a1', content: '', toolCalls: [{ id: 'a', name: 'read', arguments: '{}' }] },
    { role: 'tool', toolCallId: 'a', content: 'OK' },
    { ...user('next'), sourceId: 'u2' }, user('latest'),
  ];
  const out = await compactMessages(history, { targetTokens: 500, fidelity: 'compact',
    summarize: async head => { expect(head[0]!.content).toContain('旧目标'); return '已确认用户的旧目标和进度'; } });
  expect(out.summarizedIds).toEqual(['u1', 'a1']);
  expect(out.messages.filter(m => m.role === 'system')).toHaveLength(1);
});
it('cancels during summary without sending a main request', async () => {
  reject = () => { throw new DOMException('cancelled', 'AbortError'); };
  const events = await run([user('x'.repeat(30000)), user('now')]);
  expect(calls).toHaveLength(1);
  expect(events.at(-1)).toMatchObject({ reason: 'user_cancelled' });
});
