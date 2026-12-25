// 并行运行：A 目录的会话还在跑时，B 目录的会话能另开一个。
// 这条用的是真实 store，验证三件事：运行态互不干扰、消息写到各自会话、
// 切回来还能看到那个会话的运行状态。

import { describe, expect, it, vi, beforeEach } from 'vitest';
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
    listWorkspaces: async () => [],
  },
}));

import { useApp } from './store';

function session(id: string, workspaceId: string): Session {
  return {
    id,
    workspaceId,
    title: id,
    createdAt: '',
    updatedAt: '',
    modelCardId: '',
  };
}

function msg(id: string, sessionId: string, role: Message['role'], content: string): Message {
  return { id, sessionId, role, content, createdAt: '' };
}

beforeEach(() => {
  slots.clear();
  useApp.setState({
    workspaces: [
      { id: 'wsA', name: 'A', path: '/a', createdAt: '', lastOpenedAt: '' },
      { id: 'wsB', name: 'B', path: '/b', createdAt: '', lastOpenedAt: '' },
    ],
    sessions: [session('a1', 'wsA'), session('b1', 'wsB')],
    messages: [],
    messagesBySession: {},
    runs: {},
    activeWorkspaceId: 'wsA',
    activeSessionId: 'a1',
    running: false,
    streamingText: '',
    streamingReasoning: '',
  });
});

describe('按会话并行运行', () => {
  it('旧任务晚到的刷新和结束不能覆盖新任务', () => {
    const { setRun } = useApp.getState();
    setRun('a1', { runId: 'new', running: true, text: 'current' });
    setRun('a1', { running: false, text: 'late' }, 'old');
    expect(useApp.getState().streamingText).toBe('current');
    expect(useApp.getState().runs.a1?.running).toBe(true);
  });

  it('删除本轮回复后，迟到的更新不能改写前一条回复', () => {
    const { appendMessageTo, updateLastAssistantIn } = useApp.getState();
    appendMessageTo('a1', msg('first', 'a1', 'assistant', 'original'));
    updateLastAssistantIn('a1', { content: 'late' }, 'deleted');
    expect(useApp.getState().messages[0]?.content).toBe('original');
  });

  it('快速切回工作区时以最后选择的会话为准', async () => {
    const { selectWorkspace, setRun } = useApp.getState();
    setRun('a1', { running: true, text: 'A' });
    setRun('b1', { running: true, text: 'B' });
    await Promise.all([
      selectWorkspace('wsB', { sessionId: 'b1' }),
      selectWorkspace('wsA', { sessionId: 'a1' }),
    ]);
    expect(useApp.getState().activeSessionId).toBe('a1');
    expect(useApp.getState().streamingText).toBe('A');
  });

  it('A 在跑时，B 的运行态是独立的', () => {
    const { setRun } = useApp.getState();
    setRun('a1', { running: true, text: '正在做 A 的活' });
    setRun('b1', { running: true, text: '正在做 B 的活' });

    const st = useApp.getState();
    expect(st.runs.a1?.running).toBe(true);
    expect(st.runs.b1?.running).toBe(true);
    expect(st.runs.a1?.text).toBe('正在做 A 的活');
    expect(st.runs.b1?.text).toBe('正在做 B 的活');
  });

  it('只有活动会话的运行态会同步到界面字段', () => {
    const { setRun } = useApp.getState();
    setRun('b1', { running: true, text: 'B 在跑' });
    // 当前活动是 a1，所以界面字段不该被 b1 影响
    expect(useApp.getState().running).toBe(false);
    expect(useApp.getState().streamingText).toBe('');

    useApp.setState({ activeSessionId: 'b1' });
    setRun('b1', { text: 'B 又推进了' });
    expect(useApp.getState().streamingText).toBe('B 又推进了');
  });

  it('消息写到各自的会话，不会串到当前界面', () => {
    const { appendMessageTo } = useApp.getState();
    appendMessageTo('b1', msg('m1', 'b1', 'user', 'B 的消息'));
    appendMessageTo('a1', msg('m2', 'a1', 'user', 'A 的消息'));

    const st = useApp.getState();
    expect(st.messagesBySession.b1?.map((m) => m.content)).toEqual(['B 的消息']);
    expect(st.messagesBySession.a1?.map((m) => m.content)).toEqual(['A 的消息']);
    // 活动会话是 a1 → 界面上的 messages 只反映 a1
    expect(st.messages.map((m) => m.content)).toEqual(['A 的消息']);
  });

  it('切到 B 能看到 B 的完整消息与运行态，切回 A 也还在', async () => {
    const { appendMessageTo, setRun, selectSession } = useApp.getState();
    appendMessageTo('a1', msg('a1-1', 'a1', 'user', 'A 第一步'));
    appendMessageTo('b1', msg('b1-1', 'b1', 'user', 'B 第一步'));
    setRun('a1', { running: true, text: 'A 正在写报告' });

    await selectSession('b1');
    expect(useApp.getState().messages.map((m) => m.content)).toEqual(['B 第一步']);
    expect(useApp.getState().running).toBe(false);

    await selectSession('a1');
    expect(useApp.getState().messages.map((m) => m.content)).toEqual(['A 第一步']);
    // 切回来能立刻看到 A 还在跑、跑到哪了
    expect(useApp.getState().running).toBe(true);
    expect(useApp.getState().streamingText).toBe('A 正在写报告');
  });

  it('更新最后一条 assistant 只影响指定会话', () => {
    const { appendMessageTo, updateLastAssistantIn } = useApp.getState();
    appendMessageTo('a1', msg('a-a', 'a1', 'assistant', 'A 的回复'));
    appendMessageTo('b1', msg('b-a', 'b1', 'assistant', 'B 的回复'));
    updateLastAssistantIn('b1', { content: 'B 改过了' });

    const st = useApp.getState();
    expect(st.messagesBySession.b1?.[0]?.content).toBe('B 改过了');
    expect(st.messagesBySession.a1?.[0]?.content).toBe('A 的回复');
  });

  it('插话落在指定消息前面，多次插入按先后排好（不是挂到整条回复后面）', () => {
    const { appendMessageTo, insertMessageBeforeIn } = useApp.getState();
    appendMessageTo('a1', msg('u1', 'a1', 'user', '主对话'));
    // 这一轮正在生成的 assistant 占位消息
    appendMessageTo('a1', msg('as1', 'a1', 'assistant', ''));

    insertMessageBeforeIn('a1', 'as1', { ...msg('i1', 'a1', 'user', '插入1'), inserted: true });
    insertMessageBeforeIn('a1', 'as1', { ...msg('i2', 'a1', 'user', '插入2'), inserted: true });
    insertMessageBeforeIn('a1', 'as1', { ...msg('i3', 'a1', 'user', '插入3'), inserted: true });

    expect(useApp.getState().messagesBySession.a1?.map((m) => m.id)).toEqual([
      'u1',
      'i1',
      'i2',
      'i3',
      'as1',
    ]);
    // 活动会话的镜像也同步了
    expect(useApp.getState().messages.map((m) => m.id)).toEqual(['u1', 'i1', 'i2', 'i3', 'as1']);
  });

  it('锚点找不到时退回追加（宁可位置不完美，也不能丢消息）', () => {
    const { appendMessageTo, insertMessageBeforeIn } = useApp.getState();
    appendMessageTo('a1', msg('u1', 'a1', 'user', '主对话'));
    insertMessageBeforeIn('a1', '不存在', msg('i1', 'a1', 'user', '插入1'));
    expect(useApp.getState().messagesBySession.a1?.map((m) => m.id)).toEqual(['u1', 'i1']);
  });
});
