// 上下文压缩的行为测试。
//
// 这些用例对应几个真实会踩的坑：
//   · 切点落在「assistant(toolCalls) + tool 结果」中间 → 请求被协议层拒绝
//   · 自动召回注入的 system 消息被一起摘要掉 → 当轮记忆丢失
//   · 挡位改了但保留轮数没变 → 设置形同虚设

import { describe, expect, it, vi } from 'vitest';
import {
  KEEP_TURNS,
  compactMessages,
  estimateMessagesTokens,
  estimateText,
  renderForSummary,
  summaryInstruction,
} from './context';
import type { WireMessage } from '@/llm/types';

function user(text: string): WireMessage {
  return { role: 'user', content: text };
}
function assistant(text: string, toolCalls?: WireMessage['toolCalls']): WireMessage {
  return toolCalls ? { role: 'assistant', content: text, toolCalls } : { role: 'assistant', content: text };
}
function tool(callId: string, text: string): WireMessage {
  return { role: 'tool', content: text, toolCallId: callId };
}

/** 造 n 轮对话，每轮 = user + assistant(+工具往返) */
function conversation(rounds: number): WireMessage[] {
  const out: WireMessage[] = [];
  for (let i = 0; i < rounds; i++) {
    out.push(user(`第 ${i + 1} 轮问题`));
    out.push(
      assistant('', [{ id: `c${i}`, name: 'fs_read', arguments: '{"path":"a.txt"}' }]),
    );
    out.push(tool(`c${i}`, `第 ${i + 1} 轮工具结果`));
    out.push(assistant(`第 ${i + 1} 轮回答`));
  }
  return out;
}

const fakeSummary = async () => '摘要：前面聊了若干轮。';

describe('token 估算', () => {
  it('中文比英文更费 token', () => {
    expect(estimateText('中文内容')).toBeGreaterThan(0);
    // 4 个汉字 ≈ 3 token（4 / 1.5 向上取整）
    expect(estimateText('四个汉字')).toBe(3);
    // 8 个 ASCII 字符 = 2 token
    expect(estimateText('abcdefgh')).toBe(2);
  });

  it('空串是 0', () => {
    expect(estimateText('')).toBe(0);
  });

  it('统计包含工具参数', () => {
    const a = estimateMessagesTokens([user('hi')]);
    const b = estimateMessagesTokens([assistant('', [
      { id: 'x', name: 'shell_exec', arguments: '{"cmd":"ls -la"}' },
    ])]);
    expect(b).toBeGreaterThan(a);
  });
});

describe('压缩挡位', () => {
  it('三个挡位保留的轮数递增', () => {
    expect(KEEP_TURNS.compact).toBe(2);
    expect(KEEP_TURNS.balanced).toBe(4);
    expect(KEEP_TURNS.faithful).toBe(8);
  });

  it('挡位真的影响保留长度', async () => {
    const msgs = conversation(10);
    const compact = await compactMessages(msgs, {
      fidelity: 'compact',
      targetTokens: 100_000,
      summarize: fakeSummary,
    });
    const faithful = await compactMessages(msgs, {
      fidelity: 'faithful',
      targetTokens: 100_000,
      summarize: fakeSummary,
    });
    expect(compact.dropped).toBeGreaterThan(faithful.dropped);
    expect(compact.messages.length).toBeLessThan(faithful.messages.length);
  });

  it('摘要指令随挡位变化', () => {
    expect(summaryInstruction('compact')).toContain('不超过 8 条要点');
    expect(summaryInstruction('balanced')).toContain('## 用户目标');
    expect(summaryInstruction('faithful')).toContain('## 关键决策与理由');
  });
});

describe('压缩不破坏消息结构', () => {
  it('不会把 assistant(toolCalls) 和 tool 结果切开', async () => {
    const msgs = conversation(6);
    const res = await compactMessages(msgs, {
      fidelity: 'compact',
      targetTokens: 10_000,
      summarize: fakeSummary,
    });
    // 摘要之后的第一条不能是 tool —— 否则协议层拒绝
    const first = res.messages[0];
    expect(first?.role === 'system' || first?.role === 'user').toBe(true);
    // 每条 tool 都必须能找到对应的 assistant toolCall（结构自查）
    for (let i = 0; i < res.messages.length; i++) {
      const m = res.messages[i]!;
      if (m.role === 'tool') {
        let found = false;
        for (let j = i - 1; j >= 0; j--) {
          const prev = res.messages[j]!;
          if (prev.toolCalls?.some((tc) => tc.id === m.toolCallId)) {
            found = true;
            break;
          }
        }
        expect(found).toBe(true);
      }
    }
  });

  it('开头的 system（自动召回）保留原样', async () => {
    const recall: WireMessage = { role: 'system', content: '相关记忆：用户喜欢 TypeScript' };
    const msgs = [recall, ...conversation(6)];
    const res = await compactMessages(msgs, {
      fidelity: 'compact',
      targetTokens: 5_000,
      summarize: fakeSummary,
    });
    expect(res.messages[0]).toEqual(recall);
    // 摘要作为第二条 system 出现
    expect(res.messages[1]?.role).toBe('system');
    expect(res.messages[1]?.content).toContain('已压缩');
  });

  it('没有更早的消息时不压缩', async () => {
    const msgs = [user('只有一轮'), assistant('回答')];
    const res = await compactMessages(msgs, {
      fidelity: 'compact',
      targetTokens: 100,
      summarize: fakeSummary,
    });
    expect(res.dropped).toBe(0);
    expect(res.messages).toEqual(msgs);
  });
});

describe('压缩到目标 token', () => {
  it('摘要本身很大时会继续砍保留段', async () => {
    const msgs = conversation(12);
    const res = await compactMessages(msgs, {
      fidelity: 'faithful',
      targetTokens: 200,
      summarize: async () => '长'.repeat(4000),
    });
    // 目标 200 token：摘要要按目标截断，不能因为摘要长就放任
    expect(res.after).toBeLessThanOrEqual(400);
    // 至少留一轮，不会砍成空
    expect(res.messages.some((m) => m.role === 'user')).toBe(true);
  });
});

describe('摘要渲染', () => {
  it('把工具调用和结果都摊平进文本', () => {
    const text = renderForSummary(conversation(1));
    expect(text).toContain('【用户】第 1 轮问题');
    expect(text).toContain('【助手调用工具】fs_read');
    expect(text).toContain('【工具结果】');
  });
});

describe('summarizeWithModel', () => {
  it('发给模型的是「摘要指令 + 摊平的对话」', async () => {
    const captured: unknown[] = [];
    vi.doMock('@/llm/client', () => ({
      streamWithRecovery: async function* (args: { messages: WireMessage[] }) {
        captured.push(args.messages);
        yield { type: 'text', text: '要点一' };
        yield { type: 'text', text: '；要点二' };
        yield { type: 'done', toolCalls: [] };
      },
    }));
    vi.resetModules();
    const mod = await import('./context');
    const out = await mod.summarizeWithModel(
      {
        protocol: 'openai',
        baseUrl: 'http://x',
        apiKey: 'k',
        modelId: 'm',
      },
      conversation(2),
      'balanced',
    );
    expect(out).toBe('要点一；要点二');
    const sent = captured[0] as WireMessage[];
    expect(sent[0]?.role).toBe('system');
    expect(sent[0]?.content).toContain('## 用户目标');
    expect(sent[1]?.role).toBe('user');
    expect(sent[1]?.content).toContain('【用户】');
    vi.doUnmock('@/llm/client');
  });
});
