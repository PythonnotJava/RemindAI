// 重启后的恢复。
//
// 曾经的 bug：出问题中断后重启，界面看着还在，但一发新消息，
// 之前的对话就整段消失 —— 因为 `messagesBySession` 没被恢复，
// `appendMessageTo` 拿空数组当基准，还把空历史写回了磁盘。
// 这里把它钉死。

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Message, Session } from '@/core/types';

const slots = new Map<string, string>();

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
    listWorkspaces: async () => [
      { id: 'ws1', name: 'WS', path: 'C:\\ws', created_at: '', last_opened_at: '' },
    ],
  },
}));

import { useApp, recoverMessages } from './store';

const SID = 's1';

function session(id: string): Session {
  return { id, workspaceId: 'ws1', title: id, createdAt: '', updatedAt: '', modelCardId: '' };
}

function msg(id: string, role: Message['role'], content: string, extra: Partial<Message> = {}): Message {
  return { id, sessionId: SID, role, content, createdAt: '', ...extra };
}

/** 模拟磁盘上已经有的历史（上次运行留下的） */
function seedDisk(history: Message[]): void {
  slots.set('sessions', JSON.stringify([session(SID)]));
  slots.set('ui_state', JSON.stringify({ sessionId: SID, workspaceId: 'ws1', tab: 'chat' }));
  slots.set('messages', JSON.stringify({ [SID]: history }));
}

beforeEach(() => {
  slots.clear();
  useApp.setState({
    messages: [],
    messagesBySession: {},
    sessions: [],
    workspaces: [],
    runs: {},
    activeSessionId: null,
    activeWorkspaceId: null,
  });
});

describe('重启后恢复历史', () => {
  it('重启后继续发消息，旧历史不会被清空（也不会被写没）', async () => {
    const history = [
      msg('u1', 'user', '帮我画三张图'),
      msg('a1', 'assistant', '已经画好了', {
        toolCalls: [
          { id: 'c1', name: 'generate_image', arguments: { prompt: '猫' }, result: '{"saved":"a.png"}', ok: true },
        ],
      }),
    ];
    seedDisk(history);

    await useApp.getState().bootstrap();
    // 恢复出了完整历史
    expect(useApp.getState().messages.map((m) => m.id)).toEqual(['u1', 'a1']);

    // 用户重启后继续干活
    useApp.getState().appendMessageTo(SID, msg('u2', 'user', '再来一张'));

    const after = useApp.getState().messagesBySession[SID] ?? [];
    expect(after.map((m) => m.id)).toEqual(['u1', 'a1', 'u2']);
    // 磁盘上也得是三条（以前这里会被写成只剩一条）
    const onDisk = JSON.parse(slots.get('messages') ?? '{}') as Record<string, Message[]>;
    await vi.waitFor(() => {
      const now = JSON.parse(slots.get('messages') ?? '{}') as Record<string, Message[]>;
      expect((now[SID] ?? []).map((m) => m.id)).toEqual(['u1', 'a1', 'u2']);
    });
    expect((onDisk[SID] ?? []).length).toBeGreaterThan(0);
  });

  it('被打断的半截消息会被标记为中断，空气泡直接丢掉', async () => {
    const history = [
      msg('u1', 'user', '画十张图'),
      // 强杀时留下的：内容空、有人没跑完的工具
      msg('a1', 'assistant', '', {
        toolCalls: [
          { id: 'c1', name: 'generate_image', arguments: { prompt: '猫' }, result: '{"saved":"a.png"}', ok: true },
          { id: 'c2', name: 'generate_image', arguments: { prompt: '狗' } },
        ],
      }),
      // 完全空的消息：没有任何信息量
      msg('a2', 'assistant', ''),
    ];
    seedDisk(history);

    await useApp.getState().bootstrap();

    const list = useApp.getState().messages;
    expect(list.map((m) => m.id)).toEqual(['u1', 'a1']);
    expect(list[1]?.interrupted).toBe(true);
    // 已经跑完的那张工具卡还在（有信息量，留着有用）
    expect(list[1]?.toolCalls).toHaveLength(2);
  });

  it('内容有但工具没跑完，同样算中断', () => {
    const out = recoverMessages([
      msg('a1', 'assistant', '我先看看目录', {
        toolCalls: [{ id: 'c1', name: 'fs_list', arguments: { path: '.' } }],
      }),
    ]);
    expect(out[0]?.interrupted).toBe(true);
    // 内容保留
    expect(out[0]?.content).toBe('我先看看目录');
  });

  it('只有思考 + 跑完的工具（正文本来就空）不会被误标中断', () => {
    const out = recoverMessages([
      msg('a1', 'assistant', '', {
        reasoning: '先读一下配置',
        toolCalls: [{ id: 'c1', name: 'fs_read', arguments: {}, result: '{}', ok: true }],
      }),
    ]);
    expect(out).toHaveLength(1);
    expect(out[0]?.interrupted).toBeUndefined();
  });

  it('正常的助手消息不会被误标中断', () => {
    const out = recoverMessages([
      msg('a1', 'assistant', '画完了', {
        toolCalls: [{ id: 'c1', name: 'generate_image', arguments: {}, result: '{}', ok: true }],
      }),
    ]);
    expect(out[0]?.interrupted).toBeUndefined();
  });

  it('两个会话并发写盘不会互相覆盖', async () => {
    slots.set('sessions', JSON.stringify([session('s1'), session('s2')]));
    slots.set('ui_state', JSON.stringify({ sessionId: 's1', workspaceId: 'ws1', tab: 'chat' }));
    slots.set('messages', JSON.stringify({}));

    await useApp.getState().bootstrap();
    const m = (id: string, sid: string): Message => ({
      id,
      sessionId: sid,
      role: 'user',
      content: id,
      createdAt: '',
    });
    // 不 await，模拟运行中连着触发多次
    void useApp.getState().appendMessageTo('s1', m('a', 's1'));
    void useApp.getState().appendMessageTo('s2', m('b', 's2'));

    await vi.waitFor(() => {
      const all = JSON.parse(slots.get('messages') ?? '{}') as Record<string, Message[]>;
      expect(all.s1?.[0]?.id).toBe('a');
      expect(all.s2?.[0]?.id).toBe('b');
    });
  });

  it('ui_state 指到别的目录 / 已删除的会话时，退回本工作区最近的会话', async () => {
    slots.set(
      'sessions',
      JSON.stringify([
        { ...session('old'), workspaceId: 'ws1', updatedAt: '2026-01-01T00:00:00Z' },
        { ...session('new'), workspaceId: 'ws1', updatedAt: '2026-06-01T00:00:00Z' },
      ]),
    );
    // 记的是别的目录的会话
    slots.set(
      'ui_state',
      JSON.stringify({ sessionId: 'ghost', workspaceId: 'ws1', tab: 'chat' }),
    );
    slots.set(
      'messages',
      JSON.stringify({
        old: [msg('o1', 'user', '很久以前')],
        new: [msg('n1', 'user', '最近一次')],
      }),
    );

    await useApp.getState().bootstrap();
    const st = useApp.getState();
    expect(st.activeSessionId).toBe('new');
    expect(st.messages.map((m) => m.content)).toEqual(['最近一次']);
  });
});
