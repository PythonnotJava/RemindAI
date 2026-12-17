// 「截图真的进模型上下文」的开关：只有 acceptsImages 打开时，工具产出的图
// 才作为一条 user 消息（带 images）插进去；文本模型不受影响。

import { describe, expect, it, vi } from 'vitest';

interface SeenMessage {
  role: string;
  content: string;
  images?: string[];
  toolCallId?: string;
}

let requests: Array<{ messages: SeenMessage[] }> = [];
let callIndex = 0;

vi.mock('@/llm/client', () => ({
  streamWithRecovery: async function* (args: { messages: SeenMessage[] }) {
    requests.push({ messages: args.messages.map((m) => ({ ...m })) });
    const first = callIndex === 0;
    callIndex += 1;
    if (first) {
      yield { type: 'text', text: '我抓个图' };
      yield {
        type: 'done',
        text: '我抓个图',
        reasoning: '',
        toolCalls: [{ id: 'c1', name: 'window_capture', arguments: '{}' }],
        finishReason: 'tool_calls',
        promptTokens: 10,
        completionTokens: 5,
      };
      return;
    }
    yield { type: 'text', text: '看完了' };
    yield {
      type: 'done',
      text: '看完了',
      reasoning: '',
      toolCalls: [],
      finishReason: 'stop',
      promptTokens: 10,
      completionTokens: 5,
    };
  },
}));

const { runAgent } = await import('./loop');

const IMG = 'data:image/jpeg;base64,QUJD';

async function run(acceptsImages: boolean) {
  requests = [];
  callIndex = 0;
  const ac = new AbortController();
  for await (const _ev of runAgent(
    {
      protocol: 'openai',
      baseUrl: 'http://x',
      apiKey: 'k',
      modelId: 'm',
      maxOutputTokens: 1000,
      systemPrompt: '',
      tools: [],
      contextWindow: 100_000,
      acceptsImages,
      executeTool: async () => ({ ok: true, content: '{"saved":"shot.png"}', images: [IMG] }),
      budget: { maxTurns: 4, maxToolCalls: 10 },
    },
    [{ role: 'user', content: '看看这个界面' }],
    { signal: ac.signal, autoExtend: false },
  )) {
    void _ev;
  }
}

describe('截图进上下文', () => {
  it('模型支持图片：工具返回的图作为一条 user 消息（带 images）跟在 tool 后面', async () => {
    await run(true);
    const second = requests[1]?.messages ?? [];
    const withImg = second.find((m) => m.images?.length);
    expect(withImg).toBeTruthy();
    expect(withImg!.role).toBe('user');
    expect(withImg!.images![0]).toBe(IMG);
    // 顺序：tool 消息 → 图片消息
    const toolIdx = second.findIndex((m) => m.role === 'tool');
    const imgIdx = second.findIndex((m) => m.images?.length);
    expect(imgIdx).toBeGreaterThan(toolIdx);
  });

  it('模型不支持图片：图片不进上下文（只留工具返回的 JSON 文字）', async () => {
    await run(false);
    const second = requests[1]?.messages ?? [];
    expect(second.some((m) => m.images?.length)).toBe(false);
    expect(second.some((m) => m.role === 'tool')).toBe(true);
  });
});
