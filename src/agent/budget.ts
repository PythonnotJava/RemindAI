// 预算续期决策 —— 自动循环的核心。
//
// 为什么需要这个模块：
// V1 的痛点是「跑满 50 次工具调用就停，用户得手动说继续」。这说明
// 用固定上限来防死循环，代价是把正常工作也误杀了。
//
// V2 的做法借鉴 DSH：**分软硬两级**。
//   - 软上限到了：先看有没有进展。有进展就续期，没进展就停。
//   - 硬上限是绝对天花板，无论如何不越过，防止无人值守烧钱。
//
// 这个模块是纯函数，不碰 IO，所以可以被完整单测覆盖。

import type { LoopBudget, LoopState, StopReason } from '@/core/types';

/** 续期策略参数 */
export interface ExtensionPolicy {
  /** 每次续期时，轮次上限增加多少 */
  turnStep: number;
  /** 每次续期时，工具调用上限增加多少 */
  toolCallStep: number;
  /** 每次续期时，token 上限增加多少 */
  tokenStep: number;
  /** 每次续期时，时长上限增加多少毫秒 */
  durationStepMs: number;
  /** 硬上限：轮次最多能涨到这里 */
  hardMaxTurns: number;
  /** 硬上限：工具调用最多能涨到这里 */
  hardMaxToolCalls: number;
  /** 硬上限：token 最多能涨到这里 */
  hardMaxTokens: number;
  /** 硬上限：总时长最多能涨到这里 */
  hardMaxDurationMs: number;
  /** 连续无进展达到这次数就不再续期 */
  noProgressLimit: number;
}

export const DEFAULT_EXTENSION_POLICY: ExtensionPolicy = {
  // 续期步长。长任务（整本书翻译、大型重构）动辄几百轮，
  // 步长太小会导致一路续期几百次，每次都要决策一次。
  turnStep: 100,
  toolCallStep: 500,
  tokenStep: 10_000_000,
  durationStepMs: 60 * 60 * 1000,
  // 硬天花板：轮次 3000、调用 8000、1 亿 token、8 小时。
  //
  // 放这么宽是有意的：真正该限制的是「有没有进展」和「用户还在不在等」，
  // 而不是轮数。硬天花板只作为失控保险丝 —— 8 小时之后无论做什么都停，
  // 免得某个 bug 让循环通宵烧钱。
  hardMaxTurns: 3000,
  hardMaxToolCalls: 8000,
  hardMaxTokens: 100_000_000,
  hardMaxDurationMs: 8 * 60 * 60 * 1000,
  noProgressLimit: 3,
};

/**
 * 续期决策的原因编码。
 *
 * 为什么用编码而不是直接返回中文：这一层是逻辑层，不该生产界面文案。
 * UI 拿到码之后自己翻译，日志里也能按码做统计。
 */
export type ExtensionReasonCode =
  | 'not_triggered'
  | 'auto_disabled'
  | 'no_progress'
  | 'hard_ceiling'
  | 'extended';

export interface ExtensionDecision {
  /** 是否续期 */
  extend: boolean;
  /** 原因编码：UI 用它查 i18n，日志用它做统计 */
  reasonCode: ExtensionReasonCode;
  /** 原因的参数（如连续无进展的轮数） */
  reasonParams?: Record<string, string | number>;
  /** 开发者可读的英文描述，只进日志，不进 UI */
  reason: string;
  /** 续期后的预算（不续期时原样返回） */
  budget: LoopBudget;
  /** 触发续期的维度 */
  dimensions: Array<'turns' | 'toolCalls' | 'tokens' | 'duration'>;
}

/**
 * 判断是否应该给这次 run 续期预算。
 *
 * 判定顺序很重要：
 * 1. 无进展优先于一切 —— 原地打转时，即使预算还有余量也不该续
 * 2. 没触发软上限 → 不需要续
 * 3. 触发软上限但有进展 → 续期（除非已到硬天花板）
 */
export function decideExtension(
  state: LoopState,
  budget: LoopBudget,
  now: number,
  policy: ExtensionPolicy = DEFAULT_EXTENSION_POLICY,
): ExtensionDecision {
  const dimensions: ExtensionDecision['dimensions'] = [];

  if (state.turn >= budget.maxTurns) dimensions.push('turns');
  if (state.toolCallCount >= budget.maxToolCalls) dimensions.push('toolCalls');
  if (state.tokensUsed >= budget.maxTokens) dimensions.push('tokens');
  if (now - state.startedAt >= budget.maxDurationMs) dimensions.push('duration');

  // 没到软上限：不存在"续期"这件事
  if (dimensions.length === 0) {
    return {
      extend: false,
      reasonCode: 'not_triggered',
      reason: 'soft limit not reached',
      budget,
      dimensions,
    };
  }

  // 无进展优先判定：原地打转时不续期，哪怕预算还有空间
  if (state.noProgressStreak >= policy.noProgressLimit) {
    return {
      extend: false,
      reasonCode: 'no_progress',
      reasonParams: { rounds: state.noProgressStreak },
      reason: `no progress for ${state.noProgressStreak} rounds`,
      budget,
      dimensions,
    };
  }

  // 已经顶到硬天花板：不再续
  const atHardCeiling =
    state.turn >= policy.hardMaxTurns ||
    state.toolCallCount >= policy.hardMaxToolCalls ||
    state.tokensUsed >= policy.hardMaxTokens ||
    now - state.startedAt >= policy.hardMaxDurationMs;

  if (atHardCeiling) {
    return {
      extend: false,
      reasonCode: 'hard_ceiling',
      reason: 'hard ceiling reached',
      budget,
      dimensions,
    };
  }

  const next: LoopBudget = {
    maxTurns: Math.min(policy.hardMaxTurns, budget.maxTurns + policy.turnStep),
    maxToolCalls: Math.min(
      policy.hardMaxToolCalls,
      budget.maxToolCalls + policy.toolCallStep,
    ),
    maxTokens: Math.min(policy.hardMaxTokens, budget.maxTokens + policy.tokenStep),
    maxDurationMs: Math.min(
      policy.hardMaxDurationMs,
      budget.maxDurationMs + policy.durationStepMs,
    ),
    noProgressLimit: budget.noProgressLimit,
  };

  return {
    extend: true,
    reasonCode: 'extended',
    reasonParams: { dims: dimensions.join('/') },
    reason: `extended at ${dimensions.join('/')}`,
    budget: next,
    dimensions,
  };
}

/** 这个终止原因是否属于「预算耗尽」类（可以续期） */
export function isBudgetStop(reason: StopReason): boolean {
  return (
    reason === 'max_turns' ||
    reason === 'max_tool_calls' ||
    reason === 'token_budget' ||
    reason === 'time_budget'
  );
}
