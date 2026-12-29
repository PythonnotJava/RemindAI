import { beforeEach, expect, it, vi } from 'vitest';
import { runLocalAction, versionSwitching } from './localActions';

const stubs = vi.hoisted(() => ({
  ipc: vi.fn(), ask: vi.fn(), open: vi.fn(), flush: vi.fn(),
  runs: {} as Record<string, { running: boolean }>,
}));
vi.mock('@/ui/api', () => ({ call: stubs.ipc }));
vi.mock('@tauri-apps/plugin-dialog', () => ({ ask: stubs.ask, open: stubs.open }));
vi.mock('@/state/store', () => ({
  flushChatWrites: stubs.flush,
  useApp: { getState: () => ({ runs: stubs.runs, toast: vi.fn() }) },
}));
beforeEach(() => {
  vi.resetAllMocks();
  stubs.ipc.mockResolvedValue(false);
  stubs.runs = {};
});

it('another active conversation prevents application handoff', async () => {
  stubs.runs.other = { running: true };
  await expect(runLocalAction('self-rollback', '')).rejects.toThrow('对话任务');
  expect(stubs.ipc).not.toHaveBeenCalled();
});

it('declining the native confirmation discards the prepared version', async () => {
  stubs.ipc.mockResolvedValueOnce({ token: '1', path: 'new.exe', size: 2048 });
  stubs.ask.mockResolvedValueOnce(false);
  expect(await runLocalAction('self-update', '"new.exe"')).toBe(false);
  expect(stubs.ipc.mock.calls).toEqual([
    ['version_prepare', { path: 'new.exe' }],
    ['version_apply', { token: '1', confirmed: false }],
  ]);
  expect(versionSwitching()).toBe(false);
});

it('cancels if a task started during the confirmation dialog', async () => {
  stubs.ipc.mockResolvedValueOnce({ token: '2', path: 'prev.exe', size: 2048 });
  stubs.ask.mockImplementationOnce(async () => { stubs.runs.started = { running: true }; return true; });
  await expect(runLocalAction('self-rollback', '')).rejects.toThrow('对话任务');
  expect(stubs.ipc).toHaveBeenLastCalledWith('version_apply', { token: '2', confirmed: false });
  expect(versionSwitching()).toBe(false);
});
