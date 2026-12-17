import { describe, it, expect } from 'vitest';
import {
  decideExtension,
  isBudgetStop,
  DEFAULT_EXTENSION_POLICY,
  type ExtensionPolicy,
} from './budget';
import type { LoopBudget, LoopState } from '@/core/types';
import {
  decideContinuation,
  looksComplete,
  looksLikeQuestion,
  DEFAULT_MAX_AUTO_ROUNDS,
} from './continuation';

const baseBudget: LoopBudget = {
  maxTurns: 40,
  maxToolCalls: 120,
  maxTokens: 800_000,
  maxDurationMs: 20 * 60 * 1000,
  noProgressLimit: 3,
};

function state(patch: Partial<LoopState> = {}): LoopState {
  return {
    turn: 0,
    toolCallCount: 0,
    tokensUsed: 0,
    lastPromptTokens: 0,
    startedAt: 0,
    noProgressStreak: 0,
    ...patch,
  };
}

describe('decideExtension', () => {
  it('未触及任何软上限时不续期', () => {
    const d = decideExtension(state({ turn: 5 }), baseBudget, 1000);
    expect(d.extend).toBe(false);
    expect(d.reasonCode).toBe('not_triggered');
    expect(d.dimensions).toEqual([]);
  });

  it('触及轮次上限且有进展时续期', () => {
    const s = state({ turn: 40, noProgressStreak: 0 });
    const d = decideExtension(s, baseBudget, 1000);
    expect(d.extend).toBe(true);
    expect(d.reasonCode).toBe('extended');
    expect(d.dimensions).toContain('turns');
    expect(d.budget.maxTurns).toBeGreaterThan(baseBudget.maxTurns);
  });

  it('触及工具调用上限且有进展时续期', () => {
    const s = state({ toolCallCount: 120 });
    const d = decideExtension(s, baseBudget, 1000);
    expect(d.extend).toBe(true);
    expect(d.dimensions).toContain('toolCalls');
  });

  it('连续无进展时即使触及上限也不续期', () => {
    const s = state({ turn: 40, noProgressStreak: 3 });
    const d = decideExtension(s, baseBudget, 1000);
    expect(d.extend).toBe(false);
    expect(d.reasonCode).toBe('no_progress');
    expect(d.reasonParams?.rounds).toBe(3);
  });

  it('无进展优先于续期：预算充裕但打转也停', () => {
    const s = state({ turn: 10, noProgressStreak: 5 });
    const d = decideExtension(s, baseBudget, 1000);
    expect(d.extend).toBe(false);
  });

  it('触及时长上限也续期', () => {
    const s = state({ startedAt: 0 });
    const d = decideExtension(s, baseBudget, 20 * 60 * 1000);
    expect(d.extend).toBe(true);
    expect(d.dimensions).toContain('duration');
  });

  it('到达硬天花板时不再续期', () => {
    const policy: ExtensionPolicy = {
      ...DEFAULT_EXTENSION_POLICY,
      hardMaxTurns: 40,
    };
    const s = state({ turn: 40 });
    const d = decideExtension(s, baseBudget, 1000, policy);
    expect(d.extend).toBe(false);
    expect(d.reasonCode).toBe('hard_ceiling');
  });

  it('续期后预算不超过硬上限', () => {
    const policy: ExtensionPolicy = {
      ...DEFAULT_EXTENSION_POLICY,
      turnStep: 1000,
      hardMaxTurns: 200,
    };
    const s = state({ turn: 40 });
    const d = decideExtension(s, baseBudget, 1000, policy);
    expect(d.extend).toBe(true);
    expect(d.budget.maxTurns).toBe(200);
  });

  it('续期保留 noProgressLimit 不变', () => {
    const s = state({ turn: 40 });
    const d = decideExtension(s, baseBudget, 1000);
    expect(d.budget.noProgressLimit).toBe(baseBudget.noProgressLimit);
  });

  it('不续期时原样返回预算对象', () => {
    const d = decideExtension(state(), baseBudget, 1000);
    expect(d.budget).toBe(baseBudget);
  });

  it('reason 只写英文，不产出中文（保证逻辑层不生产 UI 文案）', () => {
    const cases = [
      decideExtension(state({ turn: 40 }), baseBudget, 1000),
      decideExtension(state({ turn: 40, noProgressStreak: 9 }), baseBudget, 1000),
      decideExtension(state(), baseBudget, 1000),
    ];
    for (const d of cases) {
      expect(d.reason).toMatch(/^[a-z0-9 /._%()-]+$/i);
      expect(d.reason).not.toMatch(/[\u4e00-\u9fff]/);
    }
  });
});

describe('isBudgetStop', () => {
  it('预算类终止原因返回 true', () => {
    expect(isBudgetStop('max_turns')).toBe(true);
    expect(isBudgetStop('max_tool_calls')).toBe(true);
    expect(isBudgetStop('token_budget')).toBe(true);
    expect(isBudgetStop('time_budget')).toBe(true);
  });

  it('非预算类返回 false', () => {
    expect(isBudgetStop('completed')).toBe(false);
    expect(isBudgetStop('user_cancelled')).toBe(false);
    expect(isBudgetStop('error')).toBe(false);
  });
});

describe('looksComplete', () => {
  it('识别常见完成表述', () => {
    expect(looksComplete('任务已完成。')).toBe(true);
    expect(looksComplete('全部完成，共修改了 3 个文件')).toBe(true);
    expect(looksComplete('Done.')).toBe(true);
    expect(looksComplete('以上就是全部内容')).toBe(true);
  });

  it('未完成表述不误判', () => {
    expect(looksComplete('我正在修改文件')).toBe(false);
    expect(looksComplete('')).toBe(false);
  });
});

describe('looksLikeQuestion', () => {
  it('问号结尾判定为提问', () => {
    expect(looksLikeQuestion('需要我现在执行吗？')).toBe(true);
    expect(looksLikeQuestion('你希望用哪种方案?')).toBe(true);
  });

  it('含询问词的也判定为提问', () => {
    expect(looksLikeQuestion('请确认是否要删除这个目录')).toBe(true);
  });

  it('陈述句不误判', () => {
    expect(looksLikeQuestion('我已经改好了')).toBe(false);
  });
});

describe('decideContinuation', () => {
  const okState = state({ turn: 3 });

  it('用户中断时不续', () => {
    const d = decideContinuation({
      stopReason: 'user_cancelled',
      state: okState,
      finalText: '',
      roundsSoFar: 0,
      maxAutoRounds: 6,
    });
    expect(d.cont).toBe(false);
    expect(d.reasonCode).toBe('user_cancelled');
  });

  it('出错时不续', () => {
    const d = decideContinuation({
      stopReason: 'error',
      state: okState,
      finalText: '出错了',
      roundsSoFar: 0,
      maxAutoRounds: 6,
    });
    expect(d.cont).toBe(false);
    expect(d.reasonCode).toBe('error');
  });

  it('无进展时不续', () => {
    const d = decideContinuation({
      stopReason: 'no_progress',
      state: okState,
      finalText: '在转圈',
      roundsSoFar: 0,
      maxAutoRounds: 6,
    });
    expect(d.cont).toBe(false);
    expect(d.reasonCode).toBe('no_progress');
  });

  it('续期次数用尽时不续', () => {
    const d = decideContinuation({
      stopReason: 'completed',
      state: okState,
      finalText: '还没做完',
      roundsSoFar: 6,
      maxAutoRounds: 6,
    });
    expect(d.cont).toBe(false);
    expect(d.reasonCode).toBe('max_rounds');
    expect(d.reasonParams?.max).toBe(6);
  });

  it('模型说完成时不续', () => {
    const d = decideContinuation({
      stopReason: 'completed',
      state: okState,
      finalText: '任务已完成，所有测试通过。',
      roundsSoFar: 0,
      maxAutoRounds: 6,
    });
    expect(d.cont).toBe(false);
    expect(d.reasonCode).toBe('completed');
  });

  it('模型提问时不续', () => {
    const d = decideContinuation({
      stopReason: 'completed',
      state: okState,
      finalText: '这个目录下有两个同名文件，需要我删哪个？',
      roundsSoFar: 0,
      maxAutoRounds: 6,
    });
    expect(d.cont).toBe(false);
    expect(d.reasonCode).toBe('waiting_user');
  });

  it('任务未收尾时自动续（V1 需手动说继续的场景）', () => {
    const d = decideContinuation({
      stopReason: 'completed',
      state: okState,
      finalText: '已经写好了第一个模块，接下来处理测试。',
      roundsSoFar: 0,
      maxAutoRounds: 6,
    });
    expect(d.cont).toBe(true);
    expect(d.reasonCode).toBe('continue');
  });

  it('循环状态里无进展累积到 3 轮时也会拦下', () => {
    const d = decideContinuation({
      stopReason: 'completed',
      state: state({ noProgressStreak: 3 }),
      finalText: '继续中',
      roundsSoFar: 0,
      maxAutoRounds: 6,
    });
    expect(d.cont).toBe(false);
    expect(d.reasonCode).toBe('no_progress_state');
  });

  it('reason 只写英文', () => {
    const cases = [
      { stopReason: 'user_cancelled' as const, text: '' },
      { stopReason: 'error' as const, text: 'x' },
      { stopReason: 'completed' as const, text: '继续做' },
    ];
    for (const c of cases) {
      const d = decideContinuation({
        stopReason: c.stopReason,
        state: okState,
        finalText: c.text,
        roundsSoFar: 0,
        maxAutoRounds: 6,
      });
      expect(d.reason).not.toMatch(/[\u4e00-\u9fff]/);
    }
  });

  it('默认续期上限是 6', () => {
    expect(DEFAULT_MAX_AUTO_ROUNDS).toBe(6);
  });
});
