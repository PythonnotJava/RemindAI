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

const { MessageList, groupTurns, foldableTurnKeys } = await import('./MessageList');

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

it('主请求还没返回时就显示助手占位和当前状态', () => {
  const html = render({
    messages: [{ ...liveAssistant, id: 'u1', role: 'user', content: '开始' }, liveAssistant],
    phaseLabel: '准备中…', streamingText: '', streamingReasoning: '', running: true,
  });
  expect(html).toContain('class="msg assistant"');
  expect(html).toContain('准备中…');
  expect(html).not.toContain('正在整理历史上下文');
});

describe('用户消息的发送时间', () => {
  it.each([false, true])('使用发送时的本地时间，悬停显示日期（插入：%s）', (inserted) => {
    const createdAt = new Date(2026, 0, 2, 0, 5, 9).toISOString();
    const html = render({
      messages: [
        { ...liveAssistant, id: 'u1', role: 'user', content: '开始', createdAt, inserted },
        liveAssistant,
      ],
      streamingText: '',
      streamingReasoning: '',
      running: inserted,
    });
    const header = html.match(/<div class="msg-role">(.*?)<\/div>/s)?.[1] ?? '';
    expect(header).toContain(`dateTime="${createdAt}"`);
    expect(header).toContain('title="2026-01-02 00:05:09">00:05:09</time>');
    if (inserted) expect(header).toContain('inserted-tag');
    expect(html.match(/<time\b/g)).toHaveLength(1);
  });

  it('时间缺失或无效时仍显示原消息，不补当前时间', () => {
    const html = render({
      messages: [
        { id: 'u1', role: 'user', content: '旧消息' },
        { id: 'u2', role: 'user', content: '补充说明', createdAt: 'invalid' },
      ],
      streamingText: '', streamingReasoning: '', running: false,
    });
    expect(html).toContain('旧消息');
    expect(html).toContain('补充说明');
    expect(html).not.toContain('<time');
  });
});

describe('本轮产出文件：点击用系统默认应用打开', () => {
  it('文件按钮的提示改成「打开」，文件名仍显示，不再写旧的「点击复制路径」', () => {
    const html = render({
      messages: [
        {
          ...liveAssistant,
          content: '写好了',
          producedFiles: ['out\\report.md', 'C:\\Users\\me\\Desktop\\chart.png'],
        },
      ],
      streamingText: '',
      streamingReasoning: '',
      running: false,
    });
    expect(html).toContain('turn-files');
    expect(html).toContain('turn-file');
    expect(html).toContain('>report.md</button>');
    expect(html).toContain('>chart.png</button>');
    expect(html).toContain('点击用系统默认应用打开');
    expect(html).toContain('右键复制路径');
    expect(html).toContain('out\\report.md');
    expect(html).not.toContain('点击复制路径');
  });
});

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

  it('报错原文放进卡片里的折叠块（默认不展开）', () => {
    const html = render({
      messages: [
        {
          ...liveAssistant,
          content: '半截',
          error: {
            kind: 'network',
            message: '连接中断，请求没发出去',
            hint: '网络或网关断了。点「继续」可以接着跑。',
            detail: 'Connection Failed: tls connection init failed: unexpected end of file',
          },
        },
      ],
      streamingText: '',
      streamingReasoning: '',
      running: false,
      onContinue: () => undefined,
    });
    // 原文在卡片里
    expect(html).toContain('msg-error-detail');
    expect(html).toContain('Connection Failed: tls connection init failed: unexpected end of file');
    expect(html).toContain('报错详情');
    // 默认折叠：<details> 不带 open
    expect(html).toMatch(/<details[^>]*class="msg-error-detail"/);
    expect(html).not.toMatch(/<details[^>]*\bopen\b/);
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

  it('任务完成标记后面带结束时间点（本地时分秒，悬停显示完整日期）', () => {
    const completedAt = new Date(2026, 0, 2, 0, 5, 9).toISOString();
    const html = render({
      messages: [
        {
          ...liveAssistant,
          content: '都弄好了',
          completed: true,
          completedAt,
        },
      ],
      streamingText: '',
      streamingReasoning: '',
      running: false,
    });
    const done = html.match(/<div class="msg-done"[^>]*>(.*?)<\/div>/s)?.[1] ?? '';
    expect(done).toContain('任务完成');
    expect(done).toContain(`dateTime="${completedAt}"`);
    expect(done).toContain('title="2026-01-02 00:05:09">00:05:09</time>');
    // 结束时间在「任务完成」文字后面
    expect(done.indexOf('任务完成')).toBeLessThan(done.indexOf('<time'));
  });

  it('老消息没有结束时间（没有 completedAt）→ 仍只显示 🎉 任务完成，不补时间', () => {
    const html = render({
      messages: [{ ...liveAssistant, content: '都弄好了', completed: true }],
      streamingText: '',
      streamingReasoning: '',
      running: false,
    });
    expect(html).toContain('msg-done');
    expect(html).not.toContain('<time');
  });
});

describe('中断后继续：之前的工具卡不能凭空消失', () => {
  /** 被打断/出错的那条：content 还是空的，只剩下工具卡 */
  const interrupted = {
    ...liveAssistant,
    id: 'a0',
    interrupted: true,
    toolCalls: [
      { id: 'c1', name: 'fs_list', arguments: { path: '.' }, result: '[]', ok: true },
      { id: 'c2', name: 'shell_exec', arguments: { command: 'npm test' } },
    ],
  };
  /** 点「继续」后新起的那条占位消息（content 空） */
  const live = { ...liveAssistant, id: 'a1' };

  it('继续运行期间，上一条只剩工具卡的消息照样渲染', () => {
    const html = render({
      messages: [interrupted, live],
      streamingText: '',
      streamingReasoning: '',
      streamingToolCalls: [],
      running: true,
    });
    // 旧的工具卡还在（fs_list / shell_exec 都要看到）
    expect(html).toContain('fs_list');
    expect(html).toContain('shell_exec');
    expect(html).toContain('已中断');
  });

  it('只有末尾那条正在跑的占位消息被 running 块代画（不重复画两遍）', () => {
    const html = render({
      messages: [interrupted, live],
      streamingText: '接着干',
      streamingReasoning: '',
      streamingToolCalls: [{ id: 'c9', name: 'run_python', arguments: { code: 'print(1)' } }],
      running: true,
    });
    // 运行态的那张卡只出现一次（来自 running 块，不是又把占位消息渲染一遍）
    expect(html.split('run_python').length - 1).toBe(1);
  });
});

describe('对话折叠（按轮收起整轮内容）', () => {
  const at = liveAssistant.createdAt;
  const input = (id: string, content: string, extra: Record<string, unknown> = {}) =>
    ({ ...liveAssistant, id, role: 'user', content, createdAt: at, ...extra }) as never;

  it('按「根用户消息」切轮：中途插入的输入、回答都算同一轮；分页切开的半轮不折叠', () => {
    const groups = groupTurns([
      { ...liveAssistant, id: 'a0', content: '分页切开的半轮' },
      input('u1', '问'),
      input('i1', '插入的话', { inserted: true }),
      { ...liveAssistant, id: 'a1', content: '回答' },
      input('u2', '再问'),
    ]);
    expect(groups).toHaveLength(3);
    expect(groups[0]!.head).toBeUndefined();
    expect(groups[1]!.key).toBe('u1');
    expect(groups[1]!.rest.map((m) => m.id)).toEqual(['i1', 'a1']);
    expect(groups[2]!.key).toBe('u2');
    expect(groups[2]!.rest).toEqual([]);
  });

  it('折叠后：这一轮只剩根用户消息 + 汇总行，其余轮照常显示', () => {
    vi.stubGlobal('localStorage', {
      getItem: (k: string) =>
        k === 'remindai.folded-turns.v1' ? JSON.stringify(['u1']) : null,
      setItem: () => undefined,
    });
    try {
      const html = render({
        messages: [
          { ...liveAssistant, id: 'u1', role: 'user', content: '第一个问题', createdAt: at },
          {
            ...liveAssistant,
            id: 'i1',
            role: 'user',
            content: '插入补充的话',
            inserted: true,
            createdAt: at,
          },
          {
            ...liveAssistant,
            id: 'a1',
            content: '第一轮回答正文',
            toolCalls: [
              { id: 'c1', name: 'fs_read', arguments: { path: 'a' }, result: '{}', ok: true },
              { id: 'c2', name: 'fs_write', arguments: { path: 'b' }, result: '{}', ok: true },
            ],
          },
          { ...liveAssistant, id: 'u2', role: 'user', content: '第二个问题', createdAt: at },
          { ...liveAssistant, id: 'a2', content: '第二轮回答正文' },
        ],
        streamingText: '',
        streamingReasoning: '',
        running: false,
      });
      // 根用户消息还在
      expect(html).toContain('第一个问题');
      expect(html).toContain('第二个问题');
      // 折叠掉的是这一轮的插入输入 + 工具卡 + 正文
      expect(html).not.toContain('插入补充的话');
      expect(html).not.toContain('第一轮回答正文');
      expect(html).not.toContain('fs_read');
      // 汇总行
      expect(html).toContain('msg-fold-summary');
      expect(html).toContain('已折叠本轮 2 条消息 · 2 次工具调用 · 点击展开');
      // 另一轮正常展开
      expect(html).toContain('第二轮回答正文');
      // 抬头按钮状态：u1 已折叠（aria-expanded=false），u2 展开
      expect(html).toContain('aria-expanded="false"');
      expect(html).toContain('aria-expanded="true"');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('foldableTurnKeys：本会话可折叠的轮 = 后面还有内容的根用户消息', () => {
    const msgs = [
      { ...liveAssistant, id: 'u1', role: 'user', content: '第一个问题', createdAt: at },
      { ...liveAssistant, id: 'i1', role: 'user', content: '插入补充', inserted: true, createdAt: at },
      { ...liveAssistant, id: 'a1', content: '回答' },
      { ...liveAssistant, id: 'u2', role: 'user', content: '第二个问题', createdAt: at },
    ] as never[];
    expect(foldableTurnKeys(msgs)).toEqual(['u1']);
    // 只有 assistant（没根用户消息）→ 没有可折叠的轮
    expect(foldableTurnKeys([{ ...liveAssistant, id: 'a1', content: '只有回答' }])).toEqual([]);
  });

  it('折叠状态可由上层传入（foldedTurns）；列表顶部不再有全部折叠/展开按钮', () => {
    const html = render({
      messages: [
        { ...liveAssistant, id: 'u1', role: 'user', content: '第一个问题', createdAt: at },
        { ...liveAssistant, id: 'a1', content: '第一轮回答正文' },
        { ...liveAssistant, id: 'u2', role: 'user', content: '第二个问题', createdAt: at },
        { ...liveAssistant, id: 'a2', content: '第二轮回答正文' },
      ],
      foldedTurns: new Set(['u2']),
      onToggleFold: () => undefined,
      streamingText: '',
      streamingReasoning: '',
      running: false,
    });
    // 第一轮照常展开
    expect(html).toContain('第一轮回答正文');
    // 第二轮已折叠：只剩根消息 + 汇总
    expect(html).toContain('第二个问题');
    expect(html).not.toContain('第二轮回答正文');
    expect(html).toContain('已折叠本轮 1 条消息 · 0 次工具调用 · 点击展开');
    // 「全部折叠 / 全部展开」已挪到 ChatPage 顶栏，列表里不再有
    expect(html).not.toContain('全部折叠');
    expect(html).not.toContain('全部展开');
  });
});
