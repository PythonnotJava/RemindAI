// 自动延续决策的测试。
//
// 重点是这条回归：一句「你好」曾经触发 27 次请求（白烧 17 万 prompt token），
// 因为只看文本关键词判断"是否做完"。现在加了「本轮有没有调工具」这个硬信号。

import { describe, expect, it } from 'vitest';
import { decideContinuation, looksComplete, looksLikeQuestion } from './continuation';
import type { LoopState, StopReason } from '@/core/types';

function state(over: Partial<LoopState> = {}): LoopState {
  return {
    turn: 1,
    toolCallCount: 0,
    tokensUsed: 0,
    lastPromptTokens: 0,
    startedAt: Date.now(),
    noProgressStreak: 0,
    ...over,
  };
}

function decide(over: Partial<Parameters<typeof decideContinuation>[0]> = {}) {
  return decideContinuation({
    stopReason: 'completed' as StopReason,
    state: state(),
    finalText: '',
    roundsSoFar: 0,
    maxAutoRounds: 10,
    ...over,
  });
}

describe('自动延续', () => {
  it('寒暄不续（本轮没调工具）', () => {
    const d = decide({
      finalText: '你好呀，有什么可以帮你的？',
      lastTurnHadToolCalls: false,
    });
    expect(d.cont).toBe(false);
    expect(d.reasonCode).toBe('conversational');
  });

  it('寒暄但模型没写问号也不续', () => {
    // 这条就是事故现场：不含问号、不含完成标记，以前会一路续下去
    const d = decide({
      finalText: '你好！我是 RemindAI，随时可以帮你写代码、查资料。',
      lastTurnHadToolCalls: false,
    });
    expect(d.cont).toBe(false);
  });

  it('调了工具但活没说完 → 继续', () => {
    const d = decide({
      finalText: '现在我看一下这个文件的其余部分。',
      lastTurnHadToolCalls: true,
    });
    expect(d.cont).toBe(true);
  });

  it('调了工具且明确完成 → 停', () => {
    const d = decide({ finalText: '任务已完成。', lastTurnHadToolCalls: true });
    expect(d.cont).toBe(false);
    expect(d.reasonCode).toBe('completed');
  });

  it('调了工具但在提问 → 停', () => {
    const d = decide({ finalText: '需要我把测试也补上吗？', lastTurnHadToolCalls: true });
    expect(d.cont).toBe(false);
    expect(d.reasonCode).toBe('waiting_user');
  });

  it('用户中断 / 出错 一律不续', () => {
    expect(decide({ stopReason: 'user_cancelled', lastTurnHadToolCalls: true }).cont).toBe(false);
    expect(decide({ stopReason: 'error', lastTurnHadToolCalls: true }).cont).toBe(false);
  });

  it('续期次数用尽就停', () => {
    const d = decide({
      finalText: '继续处理中',
      lastTurnHadToolCalls: true,
      roundsSoFar: 10,
      maxAutoRounds: 10,
    });
    expect(d.cont).toBe(false);
    expect(d.reasonCode).toBe('max_rounds');
  });

  it('不传 lastTurnHadToolCalls 时退回旧行为（保持兼容）', () => {
    const d = decide({ finalText: '继续处理中' });
    expect(d.cont).toBe(true);
  });
});

describe('文本启发式本身', () => {
  it('完成/提问识别', () => {
    expect(looksComplete('任务已完成，无需继续。')).toBe(true);
    expect(looksComplete('你好呀')).toBe(false);
    expect(looksLikeQuestion('要我继续吗？')).toBe(true);
    expect(looksLikeQuestion('你好呀')).toBe(false);
  });
});
