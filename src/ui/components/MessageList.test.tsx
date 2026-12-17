import { describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

// 渲染层不依赖真实 Tauri：asset 协议与 opener 在 Node 下会碰 window
vi.mock('@tauri-apps/api/core', () => ({
  convertFileSrc: (p: string) => `asset://localhost/${p}`,
  invoke: async () => undefined,
}));
vi.mock('@tauri-apps/plugin-opener', () => ({
  openUrl: async () => undefined,
  openPath: async () => undefined,
}));

const { MessageList } = await import('./MessageList');

const render = (props: Record<string, unknown>): string =>
  renderToStaticMarkup(createElement(MessageList, props as never));

/** 运行中的那条 assistant 消息：content 还是空的（正文要等整轮结束才落库） */
const liveAssistant = {
  id: 'a1',
  sessionId: 's1',
  role: 'assistant' as const,
  content: '',
  createdAt: '2026-01-01T00:00:00.000Z',
};

describe('运行中的工具调用', () => {
  it('边思考边调工具时，工具卡当场就渲染（不再等整轮结束）', () => {
    const html = render({
      messages: [liveAssistant],
      streamingText: '',
      streamingReasoning: '先看看目录里有什么',
      streamingToolCalls: [{ id: 'c1', name: 'fs_list', arguments: { path: '.' } }],
      running: true,
    });
    expect(html).toContain('fs_list');
    // 工具卡的参数概要也在
    expect(html).toContain('tool-card');
    // 还没有结果 → 标"运行中"，而不是一片空白
    expect(html).toContain('运行中');
    // 跑着的时候：卡片带 running 描边 + 图标在转（spin 动画类）
    expect(html).toMatch(/class="tool-card[^"]*\brunning\b/);
    expect(html).toContain('spin tool-spin');
    // 思考区没被工具卡挤掉
    expect(html).toContain('reasoning');
  });

  it('思考块排在工具卡和正文下面（「正在思考 x.xs · x 字」挪到这一块最底部）', () => {
    const html = render({
      messages: [liveAssistant],
      streamingText: '开始干活了',
      streamingReasoning: '先看看目录里有什么',
      streamingToolCalls: [{ id: 'c1', name: 'fs_list', arguments: { path: '.' } }],
      running: true,
    });
    const tool = html.indexOf('tool-card');
    const think = html.indexOf('think-block');
    expect(tool).toBeGreaterThan(-1);
    expect(think).toBeGreaterThan(tool);
    // 收尾的历史消息也是：工具卡在上、思考块在正文之后
    const done = render({
      messages: [
        {
          ...liveAssistant,
          content: '查完了',
          reasoning: '我先读一遍目录',
          toolCalls: [{ id: 'c1', name: 'fs_list', arguments: { path: '.' }, result: '[]', ok: true }],
        },
      ],
      streamingText: '',
      streamingReasoning: '',
      streamingToolCalls: [],
      running: false,
    });
    expect(done.indexOf('think-block')).toBeGreaterThan(done.indexOf('tool-card'));
    expect(done.indexOf('think-block')).toBeGreaterThan(done.indexOf('msg-body'));
  });

  it('工具跑完之后不再转圈（没有 running / spin 残留）', () => {
    const html = render({
      messages: [liveAssistant],
      streamingText: '',
      streamingReasoning: '',
      streamingToolCalls: [
        {
          id: 'c3',
          name: 'fs_list',
          arguments: { path: '.' },
          result: '[]',
          ok: true,
        },
      ],
      // 结果到了就不再算"现场"——live 只有运行中那一轮才会带
      running: true,
    });
    expect(html).toContain('fs_list');
    expect(html).not.toMatch(/class="tool-card[^"]*\brunning\b/);
    expect(html).not.toContain('spin tool-spin');
  });

  it('工具跑完的失败结果画在卡上（ok=false 立刻标红，不用等收尾）', () => {
    const html = render({
      messages: [liveAssistant],
      streamingText: '',
      streamingReasoning: '',
      streamingToolCalls: [
        {
          id: 'c2',
          name: 'generate_image',
          arguments: { prompt: '一只猫' },
          result: JSON.stringify({ error: 'IMAGE_GEN_FAILED', message: '写入失败' }),
          ok: false,
        },
      ],
      running: true,
    });
    expect(html).toContain('generate_image');
    expect(html).toContain('failed');
  });

  it('没有工具调用时仍显示「思考中」占位', () => {
    const html = render({
      messages: [liveAssistant],
      streamingText: '',
      streamingReasoning: '',
      streamingToolCalls: [],
      running: true,
    });
    expect(html).toContain('思考中');
  });

  it('收尾后工具卡由消息自己渲染，运行态不再重复画一遍', () => {
    const html = render({
      messages: [
        {
          ...liveAssistant,
          content: '查完了',
          toolCalls: [{ id: 'c1', name: 'fs_list', arguments: { path: '.' }, result: '[]', ok: true }],
        },
      ],
      streamingText: '',
      streamingReasoning: '',
      streamingToolCalls: [],
      running: false,
    });
    expect(html.split('fs_list').length - 1).toBe(1);
  });

  it('出错消息的按钮是「继续」而不是「重试」（保留现场，接着干）', () => {
    const html = render({
      messages: [
        {
          ...liveAssistant,
          content: '我先看看目录',
          error: { kind: 'network', message: '网络中断', hint: '检查网络后继续' },
          toolCalls: [{ id: 'c1', name: 'fs_list', arguments: { path: '.' }, result: '[]', ok: true }],
        },
      ],
      streamingText: '',
      streamingReasoning: '',
      running: false,
      onContinue: () => undefined,
      onRegenerate: () => undefined,
    });
    expect(html).toContain('msg-error');
    expect(html).toContain('继续');
    expect(html).not.toContain('重试');
    // 出错前跑出来的工具卡还在（不是被截掉重来）
    expect(html).toContain('fs_list');
  });

  it('没有 onContinue 时退回旧的「重试」（不丢功能）', () => {
    const html = render({
      messages: [
        {
          ...liveAssistant,
          content: '半截',
          error: { kind: 'network', message: '网络中断', hint: '' },
        },
      ],
      streamingText: '',
      streamingReasoning: '',
      running: false,
      onRegenerate: () => undefined,
    });
    expect(html).toContain('重试');
  });

  it('点过「继续」之后按钮变成「已继续」并且置灰（不能一直点）', () => {
    const html = render({
      messages: [
        {
          ...liveAssistant,
          content: '半截',
          error: { kind: 'network', message: '网络中断', hint: '', continued: true },
        },
      ],
      streamingText: '',
      streamingReasoning: '',
      running: false,
      onContinue: () => undefined,
    });
    expect(html).toContain('已继续');
    // 按钮带 disabled，且文案里不再出现可点的「继续」按钮字样
    expect(html).toMatch(/<button[^>]*class="ghost msg-continue"[^>]*disabled/);
    expect(html).not.toContain('>继续<');
  });

  it('报错块排在这一轮的最下面（工具卡/正文/操作行之后），不再顶到思考区', () => {
    const html = render({
      messages: [
        {
          ...liveAssistant,
          content: '我已经跑了两步',
          reasoning: '先想想怎么做',
          error: { kind: 'network', message: '网络中断', hint: '检查网络后继续' },
          toolCalls: [
            { id: 'c1', name: 'fs_list', arguments: { path: '.' }, result: '[]', ok: true },
          ],
        },
      ],
      streamingText: '',
      streamingReasoning: '',
      running: false,
      onContinue: () => undefined,
      onRegenerate: () => undefined,
    });
    const iErr = html.indexOf('msg-error');
    expect(iErr).toBeGreaterThan(-1);
    // 在思考区之后
    expect(iErr).toBeGreaterThan(html.indexOf('class="reasoning"'));
    // 在工具卡、正文、操作行之后
    expect(iErr).toBeGreaterThan(html.indexOf('tool-card'));
    expect(iErr).toBeGreaterThan(html.indexOf('msg-body'));
    expect(iErr).toBeGreaterThan(html.indexOf('msg-actions'));
  });

  it('中途插入的话带 inserted 样式和「插入」标签（缩进挂在主对话下面）', () => {
    const html = render({
      messages: [
        {
          ...liveAssistant,
          id: 'i1',
          role: 'user',
          content: '改成 8 张，横版',
          inserted: true,
        },
      ],
      streamingText: '',
      streamingReasoning: '',
      running: false,
    });
    expect(html).toContain('msg user inserted');
    expect(html).toContain('inserted-tag');
    expect(html).toContain('插入');
  });

  it('任务完成时在整轮最下面挂个 🎉 标记（普通闲聊/出错不挂）', () => {
    const html = render({
      messages: [
        {
          ...liveAssistant,
          content: '都弄好了',
          toolCalls: [
            { id: 'c1', name: 'fs_write', arguments: { path: 'a.txt' }, result: '{}', ok: true },
          ],
          completed: true,
        },
      ],
      streamingText: '',
      streamingReasoning: '',
      running: false,
      onContinue: () => undefined,
      onRegenerate: () => undefined,
    });
    expect(html).toContain('msg-done');
    expect(html).toContain('🎉');
    expect(html).toContain('任务完成');
    // 位置：正文 / 工具卡 / 操作行之后 —— 整轮的最下面
    const at = html.indexOf('msg-done');
    expect(at).toBeGreaterThan(html.indexOf('msg-body'));
    expect(at).toBeGreaterThan(html.indexOf('tool-card'));
    expect(at).toBeGreaterThan(html.indexOf('msg-actions'));

    // 没有 completed（普通一问一答）→ 不挂
    const plain = render({
      messages: [{ ...liveAssistant, content: '普通回答' }],
      streamingText: '',
      streamingReasoning: '',
      running: false,
    });
    expect(plain).not.toContain('msg-done');

    // 出错的那一轮也不挂（错误条自己会说话）
    const failed = render({
      messages: [
        {
          ...liveAssistant,
          content: '跑了一半',
          completed: true,
          error: { kind: 'network', message: '网络中断' },
        },
      ],
      streamingText: '',
      streamingReasoning: '',
      running: false,
    });
    expect(failed).not.toContain('msg-done');
  });
});
