import { beforeEach, expect, it, vi } from 'vitest';
import type { LlmRequest } from '@/llm/types';
import { compactMessages, summarizeTextWithModel } from './context';

let active = 0, peak = 0;
const calls: string[] = [];
let fail = '';
vi.mock('@/core/log', () => ({ log: vi.fn() }));
vi.mock('@/llm/client', () => ({
  streamWithRecovery: async function* (req: LlmRequest) {
    const label = req.messages[1]!.content[0]!;
    calls.push(label);
    peak = Math.max(++active, peak);
    try {
      await new Promise(resolve => setTimeout(resolve, label === 'A' ? 15 : 1));
      req.signal?.throwIfAborted();
      if (fail === label) throw new Error('failure');
      yield { type: 'text', text: label + ' completed' };
      yield { type: 'done', finishReason: 'stop' };
    } finally {
      active--;
    }
  },
}));
const target = { protocol: 'openai' as const, baseUrl: 'mock', apiKey: '', modelId: 'm', contextWindow: 8000 };
const body = (labels: string) => [...labels].map(s => s.repeat(14400)).join('');
beforeEach(() => { peak = 0; calls.length = 0; fail = ''; });

it('多会话合计最多三个摘要请求，按输入而非完成顺序拼接', async () => {
  const [one, two] = await Promise.all(['ABC', 'DEF'].map(labels =>
    summarizeTextWithModel(target, body(labels), 'balanced')));
  expect(peak).toBe(3);
  expect(one).toBe('A completed\n\nB completed\n\nC completed');
  expect(two).toBe('D completed\n\nE completed\n\nF completed');
});

it('分块失败后恢复已完成的块，不把部分结果当完整摘要', async () => {
  const saved = new Map<string, string>();
  const cache = {
    partKey: async (s: string) => s,
    readPart: (s: string) => saved.get(s),
    savePart: async (s: string, value: string) => { saved.set(s, value); },
  };
  const run = () => summarizeTextWithModel(target, body('ABC'), 'balanced', undefined, cache);
  fail = 'A';
  await expect(run()).rejects.toThrow('failure');
  expect(active).toBe(0);
  fail = '';
  calls.length = 0;
  expect(await run()).toContain('A completed');
  expect(calls).toEqual(['A']);
});

it('取消排队会话不干扰占用配额的另一会话', async () => {
  const first = summarizeTextWithModel(target, body('ABC'), 'balanced');
  const stop = new AbortController();
  const second = summarizeTextWithModel(target, body('DEF'), 'balanced', stop.signal);
  stop.abort();
  await expect(second).rejects.toMatchObject({ name: 'AbortError' });
  await first;
  expect(calls).toEqual(['A', 'B', 'C']);
});

it('旧摘要能装下时只发新增历史，保留旧结论与最近原文', async () => {
  const result = await compactMessages([
    { role: 'system', content: '[上下文摘要] 先前的目标' },
    { role: 'user', content: '新增', sourceId: '1' },
    { role: 'user', content: '最近' }, { role: 'user', content: '当前' },
  ], {
    fidelity: 'compact', targetTokens: 500, incremental: true,
    summarize: async rows => {
      expect(rows.map(m => m.content)).toEqual(['新增']);
      return '新增的任务已经完成';
    },
  });
  expect(result.messages[0]?.content).toContain('先前的目标');
  expect(result.messages[0]?.content).toContain('新增的任务已经完成');
  expect(result.messages.at(-1)?.content).toBe('当前');
  expect(result.summarizedIds).toEqual(['1']);
});
