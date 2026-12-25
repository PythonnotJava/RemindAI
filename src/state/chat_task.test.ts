import { describe, expect, it, vi } from 'vitest';
import { ChatTask, type Approval } from './chat_task';

describe('并发会话的任务隔离', () => {
  it('阶段变化仅发布一次，停止后不再更新', () => {
    const publish = vi.fn();
    const task = new ChatTask('a', 'stage', '/shared', publish);
    task.setPhase('waiting');
    task.setPhase('thinking');
    task.setPhase('thinking');
    task.controller.abort();
    task.setPhase('tools');
    expect(publish.mock.calls).toEqual([[{ phase: 'waiting' }], [{ phase: 'thinking' }]]);
  });

  it('同目录交错刷新，结束 A 不会吞掉 B 的尾段', () => {
    vi.useFakeTimers();
    try {
      const left = vi.fn(), right = vi.fn();
      const a = new ChatTask('a', '1', '/shared', left);
      const b = new ChatTask('b', '2', '/shared', right);
      a.stream('A', 'x');
      b.stream('B', 'y');
      a.stream('AA', 'xx');
      vi.advanceTimersByTime(150);
      expect(left).toHaveBeenCalledWith({ text: 'AA', reasoning: 'xx' });
      expect(right).toHaveBeenCalledWith({ text: 'B', reasoning: 'y' });
      a.stream('late', '');
      b.stream('BB', 'yy');
      a.finish();
      vi.advanceTimersByTime(150);
      expect(left).toHaveBeenCalledTimes(1);
      expect(right).toHaveBeenLastCalledWith({ text: 'BB', reasoning: 'yy' });
      b.finish();
    } finally {
      vi.useRealTimers();
    }
  });

  it('同名工具使用各自的实现、会话和目录，下轮不遗留', async () => {
    const a = new ChatTask('a', '1', '/a', vi.fn());
    const b = new ChatTask('b', '2', '/b', vi.fn());
    for (const task of [a, b]) {
      task.registry.register({
        id: 'probe', definition: { name: 'probe', description: 'test', parameters: {} },
        requiresApproval: false,
        execute: async (_, ctx) => ({
          ok: true, content: [task.runId, ctx.sessionId, ctx.workspacePath].join('|'),
        }),
      });
    }
    const results = await Promise.all([a, b].map(t => t.execute('probe', {}, t.controller.signal)));
    expect(results.map(r => r.content)).toEqual(['1|a|/a', '2|b|/b']);
    expect(new ChatTask('a', '3', '/a', vi.fn()).registry.has('probe')).toBe(false);
  });

  it('重复调用 ID、旧按钮和停止操作都不会误批其他请求', async () => {
    const shown: Approval[] = [];
    const make = (id: string) => new ChatTask(id, id, '/shared', patch => {
      if ('approval' in patch && patch.approval) shown.push(patch.approval);
    });
    const a = make('a'), b = make('b');
    const ask = (task: ChatTask) => task.requestApproval('same', 'write', {});
    const answers = [ask(a), ask(b), ask(a), ask(a)];
    expect(shown).toHaveLength(2);
    expect(b.decide(shown[0]!, true)).toBe(false);
    expect(a.decide(shown[0]!, true)).toBe(true);
    expect(shown).toHaveLength(3);
    expect(a.decide(shown[0]!, true)).toBe(false);
    a.controller.abort();
    expect(a.decide(shown[2]!, true)).toBe(false);
    expect(b.decide(shown[1]!, true)).toBe(true);
    expect(await Promise.all(answers)).toEqual([true, true, false, false]);
    expect(await ask(a)).toBe(false);
  });
});
