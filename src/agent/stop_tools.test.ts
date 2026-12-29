import { expect, it, vi } from 'vitest';
import { runAgent } from './loop';
import { api } from '@/ui/api';
import type { AgentEvent } from '@/core/types';

const ipc = vi.hoisted(() => vi.fn());
vi.mock('@tauri-apps/api/core', () => ({ invoke: ipc }));
vi.mock('@/llm/client', () => ({
  streamWithRecovery: async function* () {
    yield {
      type: 'done', text: '', reasoning: '', finishReason: 'tool_calls',
      promptTokens: 10, completionTokens: 5,
      toolCalls: ['finished', 'stuck', 'queued'].map(name => ({ id: name, name, arguments: '{}' })),
    };
  },
}));

it('stops while a tool ignores abort, preserves finished results and skips queued work', async () => {
  const controller = new AbortController();
  let late!: () => void;
  const executeTool = vi.fn(async (name: string) => {
    if (name === 'stuck') {
      setTimeout(() => controller.abort(), 10);
      await new Promise<void>(resolve => { late = resolve; });
    }
    return { ok: true, content: name };
  });
  const events: AgentEvent[] = [];
  for await (const ev of runAgent({
    protocol: 'openai', baseUrl: 'http://localhost', apiKey: 'test', modelId: 'test',
    systemPrompt: '', maxOutputTokens: 1000, tools: [], executeTool,
    budget: { maxTurns: 3, maxToolCalls: 8 },
  }, [{ role: 'user', content: 'run' }], { signal: controller.signal })) {
    events.push(ev);
  }
  expect(events.at(-1)).toMatchObject({ type: 'done', reason: 'user_cancelled' });
  expect(executeTool.mock.calls.map(c => c[0])).toEqual(['finished', 'stuck']);
  late();
  await Promise.resolve();
  expect(events.filter(e => e.type === 'tool_result')).toMatchObject([
    { callId: 'finished', ok: true, result: 'finished' },
    { callId: 'stuck', ok: false, cancelled: true, result: expect.stringContaining('停止等待') },
    { callId: 'queued', ok: false, cancelled: true, result: expect.stringContaining('未执行') },
  ]);
  expect(events.some(e => e.type === 'error')).toBe(false);
}, 1500);

it('cancels only live invocations for one signal even for identical commands and paths', async () => {
  const a = new AbortController();
  const b = new AbortController();
  const finish = new Map<string, () => void>();
  ipc.mockImplementation(async (cmd: string, args: { jobId: string }) => {
    if (cmd === 'foreground_cancel') {
      finish.get(args.jobId)?.();
      return { ok: true, data: true };
    }
    await new Promise<void>(resolve => finish.set(args.jobId, resolve));
    return { ok: true, data: { exit_code: 0 } };
  });
  const run = (signal: AbortSignal) => api.exec('same', 'same', 5000, signal);
  const stopped = Promise.allSettled([run(a.signal), run(a.signal)]);
  const other = run(b.signal);
  const keys = [...finish.keys()];
  expect(keys).toHaveLength(3);
  a.abort();
  expect((await stopped).map(r => r.status)).toEqual(['rejected', 'rejected']);
  finish.get(keys[2]!)!();
  await expect(other).resolves.toMatchObject({ exit_code: 0 });
  b.abort();
  await expect(run(a.signal)).rejects.toMatchObject({ name: 'AbortError' });
  expect(ipc.mock.calls.slice(3)).toEqual(keys.slice(0, 2).map(jobId => ['foreground_cancel', { jobId }]));
});
