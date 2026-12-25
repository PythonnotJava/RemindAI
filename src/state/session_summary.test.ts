import { beforeEach, expect, it, vi } from 'vitest';
import type { Message } from '@/core/types';
import { clearSummary, openSummary } from './session_summary';

const files = vi.hoisted(() => new Map<string, string>());
vi.mock('@/ui/api', () => ({ api: {
  storeRead: async (id: string) => files.get(id) ?? '',
  storeWrite: async (id: string, text: string) => { files.set(id, text); return true; },
} }));
vi.mock('@/core/log', () => ({ log: vi.fn() }));
beforeEach(() => files.clear());

const history: Message[] = [
  { sessionId: 'parent', id: '1', role: 'user', content: 'original', createdAt: '' },
  { sessionId: 'a', id: '2', role: 'assistant', content: 'done', createdAt: '' },
];
const memo = { fidelity: 'balanced', summary: '[上下文摘要] 已完成的历史', droppedIds: ['1', '2'] };

it('重新读取时复用旧前缀，追加消息不影响缓存', async () => {
  const first = await openSummary('a', history, 'balanced');
  await first.commit(memo);
  const more = [...structuredClone(history), { ...history[0]!, id: '3' }];
  expect((await openSummary('a', more, 'balanced')).memo).toMatchObject(memo);
  expect((await openSummary('b', more, 'balanced')).memo).toBeUndefined();
  expect((await openSummary('a', more, 'faithful')).memo).toBeUndefined();
});

it('同 ID 编辑、删除或重排历史后拒绝旧摘要', async () => {
  await (await openSummary('a', history, 'balanced')).commit(memo);
  for (const changed of [
    [{ ...history[0]!, content: 'changed' }, history[1]!], history.slice(1), [...history].reverse(),
  ]) {
    expect((await openSummary('a', changed, 'balanced')).memo).toBeUndefined();
  }
});

it('并发写入后能恢复分块，清空后旧任务不能写回', async () => {
  const first = await openSummary('a', history, 'balanced');
  const a = await first.partKey('a'), b = await first.partKey('b');
  await Promise.all([first.savePart(a, 'first'), first.savePart(b, 'second')]);
  const restored = await openSummary('a', history, 'balanced');
  expect(restored.readPart(a)).toBe('first');
  expect(restored.readPart(b)).toBe('second');
  await clearSummary('a');
  await first.commit(memo);
  await restored.savePart(a, 'late');
  const next = await openSummary('a', history, 'balanced');
  expect(next.readPart(a)).toBeUndefined();
  expect(next.memo).toBeUndefined();
});

it('损坏的缓存不影响读取原始对话', async () => {
  await (await openSummary('a', history, 'balanced')).commit(memo);
  for (const key of files.keys()) files.set(key, '{');
  expect((await openSummary('a', history, 'balanced')).memo).toBeUndefined();
});
