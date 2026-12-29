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
import { archiveKey, inheritedHistory, sessionTree } from './branches';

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


describe('完整历史分支', () => {
  const read = (id: string) => {
    const state = useApp.getState();
    return inheritedHistory(state.sessions, state.messagesBySession, id);
  };

  it('分支只显示自己的消息，父会话编辑、删除和重启不影响已保存的版本', async () => {
    const original = [
      msg('u', 'user', '原始任务'),
      msg('a', 'assistant', '结果', {
        toolCalls: [{ id: 'tool', name: 'read', arguments: { path: 'a' }, result: '已保存的工具结果' }],
      }),
    ];
    seedDisk(original);
    await useApp.getState().bootstrap();
    const app = useApp.getState();
    const memo = { summary: '先前的摘要', droppedIds: ['u'], fidelity: 'balanced' };
    const first = (await app.createBranch(SID, undefined, memo))!;
    expect(useApp.getState().messages).toEqual([]);
    expect(read(first).messages).toEqual(original);
    expect(useApp.getState().messagesBySession[archiveKey(SID)]).toBeUndefined();
    await app.selectSession(SID);
    app.updateMessage('u', { content: '修订任务' });
    app.deleteMessage('a');
    const second = (await app.createBranch(SID))!;
    expect(read(second).messages.map(m => m.content)).toEqual(['修订任务']);
    await app.selectSession(SID);
    app.setMessages([]);
    await vi.waitFor(() => {
      const disk = JSON.parse(slots.get('messages') ?? '{}');
      expect(disk[archiveKey(SID)]).toHaveLength(3);
    });
    await app.bootstrap();
    expect(read(first).messages).toEqual(original);
    expect(read(second).messages.map(m => m.content)).toEqual(['修订任务']);
    expect(useApp.getState().sessions.find(s => s.id === first)?.forkMemo).toEqual(memo);
  });

  it('从分支继续会平级分配编号，历史仍按来源顺序冻结，删除原会话时全部移除', async () => {
    seedDisk([msg('u', 'user', '根')]);
    await useApp.getState().bootstrap();
    const app = useApp.getState();
    const a = (await app.createBranch(SID))!;
    app.appendMessageTo(a, msg('a1', 'user', '分支', { sessionId: a }));
    const b = (await app.createBranch(a))!;
    app.appendMessageTo(SID, msg('new', 'user', '不继承'));
    expect(read(b).messages.map(m => m.content)).toEqual(['根', '分支']);
    const c = (await app.createBranch(b))!;
    const d = (await app.createBranch(SID))!;
    const rows = sessionTree(useApp.getState().sessions);
    expect(rows.map(x => x.depth)).toEqual([0, 1, 1, 1, 1]);
    expect(rows.slice(1).map(({ session: s }) => [s.id, s.parentId, s.branchIndex])).toEqual([
      [a, SID, 1], [b, SID, 2], [c, SID, 3], [d, SID, 4],
    ]);
    expect(read(d).messages.map(m => m.content)).toEqual(['根', '不继承']);
    await app.selectSession(a);
    app.updateMessage('a1', { content: '修改分支' });
    await vi.waitFor(() => {
      expect(JSON.parse(slots.get('messages') ?? '{}')[archiveKey(a)]).toHaveLength(1);
    });
    await app.bootstrap();
    expect(read(c).messages.map(m => m.content)).toEqual(['根', '分支']);
    expect(read(b).messages.map(m => m.content)).toEqual(['根', '分支']);
    await app.deleteSession(SID);
    expect(useApp.getState().sessions).toEqual([]);
    expect(useApp.getState().activeSessionId).toBeNull();
  });

  it('旧版摘要是继承边界，嵌套完整分支不重放已被摘要的原始历史', async () => {
    seedDisk([msg('u', 'user', '已摘要')]);
    await useApp.getState().bootstrap();
    const app = useApp.getState();
    const compressed = (await app.createBranch(SID, '旧版摘要'))!;
    const full = (await app.createBranch(compressed))!;
    expect(read(full)).toEqual({ summary: '旧版摘要', messages: [] });
  });
});
