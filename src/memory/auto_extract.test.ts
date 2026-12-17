import { describe, expect, it, vi } from 'vitest';

let scriptedReply = '';

vi.mock('@/llm/client', () => ({
  streamWithRecovery: async function* () {
    yield { type: 'text', text: scriptedReply };
    yield {
      type: 'done',
      text: scriptedReply,
      reasoning: '',
      toolCalls: [],
      finishReason: 'stop',
      promptTokens: 1,
      completionTokens: 1,
    };
  },
}));

const { parseExtractedMemories, shouldAttemptExtract, extractMemoriesFromTurn } = await import(
  './auto_extract'
);

const target = { protocol: 'openai' as const, baseUrl: 'http://x', apiKey: 'k', modelId: 'm' };

describe('记忆抽取结果的解析', () => {
  it('干净的 JSON 数组', () => {
    const out = parseExtractedMemories('[{"text":"项目用 pnpm，不用 npm","kind":"convention"}]');
    expect(out).toEqual([{ text: '项目用 pnpm，不用 npm', kind: 'convention' }]);
  });

  it('带 ```json 围栏 / 前后解释文字也能解析', () => {
    const raw = '好的，结果如下：\n```json\n[{"text":"用户偏好中文回答","kind":"preference"}]\n```\n完毕';
    expect(parseExtractedMemories(raw)).toEqual([{ text: '用户偏好中文回答', kind: 'preference' }]);
  });

  it('解析失败 → 空数组（宁可不记，也不能乱记）', () => {
    expect(parseExtractedMemories('我没有要记的')).toEqual([]);
    expect(parseExtractedMemories('[{"text": ')).toEqual([]);
    expect(parseExtractedMemories('')).toEqual([]);
  });

  it('过滤太短/太长的条目、去重、未知 kind 丢掉、最多 5 条', () => {
    const raw = JSON.stringify([
      { text: 'a' },
      { text: '这是一条正常长度的记忆', kind: 'bogus' },
      { text: '这是一条正常长度的记忆' }, // 重复
      { text: 'x'.repeat(300) },
      ...Array.from({ length: 10 }, (_, i) => ({ text: `条目${i}：用户喜欢用 pnpm 管理依赖` })),
    ]);
    const out = parseExtractedMemories(raw);
    expect(out.length).toBeLessThanOrEqual(5);
    expect(out[0]).toEqual({ text: '这是一条正常长度的记忆' }); // 未知 kind 被丢
    expect(new Set(out.map((x) => x.text)).size).toBe(out.length);
  });

  it('supersedes 必须是数字数组', () => {
    const out = parseExtractedMemories(
      '[{"text":"项目改用 pnpm 了","kind":"decision","supersedes":["7","9",null]}]',
    );
    expect(out[0]?.supersedes).toEqual([7, 9]);
  });
});

describe('该不该抽', () => {
  it('太短的对话（一句话寒暄）不抽', () => {
    expect(shouldAttemptExtract('你好', '你好！有什么可以帮你？' + '嗯'.repeat(20))).toBe(false);
    expect(shouldAttemptExtract('帮我看看这个项目现在是什么状态', '')).toBe(false);
    expect(shouldAttemptExtract('帮我看看这个项目现在是什么状态', '这个项目是个 Tauri 桌面应用，目前有 21 个模块。')).toBe(true);
  });
});

describe('一轮结束后的自动抽取', () => {
  it('有值得记的 → 写入，且 supersedes 只认候选里真实存在的 id', async () => {
    scriptedReply = JSON.stringify([
      { text: '这个项目用 pnpm 管理依赖，不用 npm', kind: 'convention', supersedes: [7, 999] },
    ]);
    const stored: Array<unknown> = [];
    const r = await extractMemoriesFromTurn({
      target,
      userText: '以后这个项目都用 pnpm，别用 npm 了',
      assistantText: '好的，我记住这个约定：这个项目用 pnpm 管理依赖，后续都用 pnpm 命令。',
      scope: 'ws:1',
      embedding: null,
      recall: async () => [{ id: 7, text: '这个项目用 npm' }],
      store: async (m, meta) => {
        stored.push({ m, meta });
        return 1;
      },
    });
    expect(r.stored).toBe(1);
    expect(stored).toHaveLength(1);
    const first = stored[0] as { m: { text: string; supersedes?: number[] }; meta: { source: string } };
    expect(first.m.supersedes).toEqual([7]); // 999 被过滤掉
    expect(first.meta.source).toContain('pnpm');
  });

  it('模型判定没什么可记 → 不写', async () => {
    scriptedReply = '[]';
    let called = 0;
    const r = await extractMemoriesFromTurn({
      target,
      userText: '今天天气怎么样',
      assistantText: '今天晴，气温 12 到 20 度，适合出门走走。',
      scope: 'ws:1',
      embedding: null,
      recall: async () => [],
      store: async () => {
        called += 1;
        return 1;
      },
    });
    expect(r.stored).toBe(0);
    expect(called).toBe(0);
  });

  it('太短的一轮直接跳过（不花一次模型请求）', async () => {
    let recalled = 0;
    const r = await extractMemoriesFromTurn({
      target,
      userText: '在吗',
      assistantText: '在的。',
      scope: 'ws:1',
      embedding: null,
      recall: async () => {
        recalled += 1;
        return [];
      },
      store: async () => 1,
    });
    expect(r.stored).toBe(0);
    expect(recalled).toBe(0);
  });
});
