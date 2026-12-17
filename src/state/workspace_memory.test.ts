// 「切回某个工作目录，能不能落回上次那个会话」——这是纯 store 逻辑，
// 用内存版 api 直接把三条路径跑一遍，比点 UI 可靠。

import { describe, expect, it, vi, beforeEach } from 'vitest';

// 内存版存储槽 + 最小 api
const slots = new Map<string, string>();
const calls: Array<{ cmd: string; args?: unknown }> = [];

vi.mock('@/ui/api', () => ({
  api: {
    storeRead: async (k: string) => slots.get(k) ?? '',
    storeWrite: async (k: string, v: string) => {
      slots.set(k, v);
      return true;
    },
    listSkills: async () => [],
    listBuiltinSkills: async () => [],
    listUserSkills: async () => [],
    listWorkspaces: async () => [],
  },
}));

import { useApp } from './store';
import type { Session } from '@/core/types';

function session(id: string, workspaceId: string, title = id): Session {
  return {
    id,
    workspaceId,
    title,
    createdAt: '2026-12-13T00:00:00Z',
    updatedAt: '2026-12-13T00:00:00Z',
    modelCardId: '',
  };
}

function reset() {
  slots.clear();
  calls.length = 0;
  useApp.setState({
    workspaces: [
      {
        id: 'wsA',
        name: 'A',
        path: '/a',
        createdAt: '',
        lastOpenedAt: '',
      },
      {
        id: 'wsB',
        name: 'B',
        path: '/b',
        createdAt: '',
        lastOpenedAt: '',
      },
    ],
    sessions: [session('a1', 'wsA'), session('a2', 'wsA'), session('b1', 'wsB')],
    messages: [],
    activeWorkspaceId: 'wsA',
    activeSessionId: null,
    lastSessionByWs: {},
    settings: { ...useApp.getState().settings },
  });
}

beforeEach(reset);

describe('工作目录来回切换时的会话记忆', () => {
  it('A 里选过会话，去 B 再回 A，自动落回 A 那个会话', async () => {
    const { selectSession, selectWorkspace } = useApp.getState();

    await selectSession('a2');
    expect(useApp.getState().activeSessionId).toBe('a2');

    await selectWorkspace('wsB');
    expect(useApp.getState().activeWorkspaceId).toBe('wsB');

    await selectWorkspace('wsA');
    expect(useApp.getState().activeWorkspaceId).toBe('wsA');
    // 关键：不是 null，而是自动回到上次那个会话
    expect(useApp.getState().activeSessionId).toBe('a2');
  });

  it('两个工作区各记各的，来回切互不覆盖', async () => {
    const { selectSession, selectWorkspace } = useApp.getState();

    await selectSession('a1');
    await selectWorkspace('wsB');
    await selectSession('b1');

    await selectWorkspace('wsA');
    expect(useApp.getState().activeSessionId).toBe('a1');

    await selectWorkspace('wsB');
    expect(useApp.getState().activeSessionId).toBe('b1');
  });

  it('第一次进某个工作区（没记过）就保持未选中', async () => {
    const { selectWorkspace } = useApp.getState();
    await selectWorkspace('wsB');
    expect(useApp.getState().activeSessionId).toBeNull();
  });

  it('记着的会话被删掉后，切回来不会指向不存在的会话', async () => {
    const { selectSession, selectWorkspace, deleteSession } = useApp.getState();
    await selectSession('a2');
    await deleteSession('a2');
    await selectWorkspace('wsB');
    await selectWorkspace('wsA');
    expect(useApp.getState().activeSessionId).toBeNull();
  });

  it('记忆点会写进 ui_state，重启后还能用', async () => {
    const { selectSession } = useApp.getState();
    await selectSession('a2');
    const raw = slots.get('ui_state');
    expect(raw).toBeTruthy();
    const parsed = JSON.parse(raw!) as { lastSessionByWs?: Record<string, string> };
    expect(parsed.lastSessionByWs?.wsA).toBe('a2');
  });
});
