// 自动延续的判定逻辑。
//
// 这是「Loop 改成自动 Loop」的核心：用户不再需要看到一个 Loop 开关，
// 也不需要手动说"继续"。但自动延续必须足够克制，否则会无人值守地烧钱。
//
// 判定依据（按优先级）：
// 1. 用户中断 / 出错 / 无进展 → 永不续
// 2. 已经续过太多次 → 停（防止无限自我加码）
// 3. 模型明确表示完成 → 停
// 4. 其余情况 → 续
//
// 之所以把「模型明确表示完成」放在最后而不是唯一依据，是因为
// 模型经常在任务没做完时就说"已完成"。反过来，只靠轮次又太蠢。
// 折中方案：看这一轮的综合信号。

import type { LoopState, StopReason } from '@/core/types';

export interface ContinuationInput {
  /** 上一轮 run 的终止原因 */
  stopReason: StopReason;
  /** 循环状态 */
  state: LoopState;
  /** 上一轮的最终文本 */
  finalText: string;
  /**
   * 上一轮是否调用过工具。
   *
   * 为什么这个比文本关键词可靠：循环的完成信号本来就是「本轮没有工具调用」。
   * 没有工具调用的轮次 = 模型在回答，不是「活干到一半」。
   * 之前只看文本，一句「你好呀」既不命中 looksComplete 也不命中
   * looksLikeQuestion，就被判成"没做完"，连续自动续了 27 轮，
   * 白烧 17 万 prompt token。
   *
   * 「宣告了下一步却没动手」的情况由 loop 内部的 intent nudge 兜住，
   * 不需要外层再续。
   */
  lastTurnHadToolCalls?: boolean;
  /** 已经自动续期过几次（run 级别） */
  roundsSoFar: number;
  /** 最多自动续期几次 */
  maxAutoRounds: number;
}

/**
 * 延续决策的原因编码。与 budget.ts 同理：逻辑层只产出码，UI 自己翻译。
 */
export type ContinuationReasonCode =
  | 'user_cancelled'
  | 'error'
  | 'no_progress'
  | 'conversational'
  | 'no_progress_state'
  | 'max_rounds'
  | 'completed'
  | 'waiting_user'
  | 'continue';

export interface ContinuationDecision {
  cont: boolean;
  reasonCode: ContinuationReasonCode;
  reasonParams?: Record<string, string | number>;
  /** 开发者可读的英文描述，只进日志 */
  reason: string;
}

/**
 * 模型是否在文本里明确表达了「完成」。
 *
 * 这里用正面短语而不是"没有工具调用"来判断，因为无工具调用只能说明
 * 这一轮没动手，不代表任务做完了（可能是模型在解释、在问问题）。
 */
const DONE_PATTERNS = [
  /(?:已|全部|都)(?:经)?完成/,
  /任务(?:已)?完成/,
  /已经(?:全部)?做完/,
  /没有(?:其他|其他需要|需要)(?:要)?(?:做|处理)的/,
  /^(?:done|finished|completed)\b/i,
  /\ball done\b/i,
  /以上就是(?:全部|所有)/,
];

/**
 * 模型是否在提问（在等用户回答，不该自动续）。
 */
const QUESTION_PATTERNS = [
  /[?？]\s*$/,
  /(?:请问|请确认|是否(?:需要|要)|要不要|需要我)/,
];

export function looksComplete(text: string): boolean {
  const t = text.trim();
  if (!t) return false;
  return DONE_PATTERNS.some((re) => re.test(t));
}

export function looksLikeQuestion(text: string): boolean {
  const t = text.trim();
  if (!t) return false;
  return QUESTION_PATTERNS.some((re) => re.test(t));
}

/**
 * 决定是否自动开下一轮。
 */
export function decideContinuation(input: ContinuationInput): ContinuationDecision {
  const { stopReason, state, finalText, roundsSoFar, maxAutoRounds } = input;

  // 用户主动中断：绝不自动续
  if (stopReason === 'user_cancelled') {
    return { cont: false, reasonCode: 'user_cancelled', reason: 'user cancelled' };
  }

  // 出错：不自动续，避免在错误状态下反复重试烧钱
  if (stopReason === 'error') {
    return { cont: false, reasonCode: 'error', reason: 'previous round errored' };
  }

  // 无进展：原地打转，续了也没用
  if (stopReason === 'no_progress') {
    return { cont: false, reasonCode: 'no_progress', reason: 'no progress' };
  }

  // 循环状态里已经记录了无进展：双重保险
  if (state.noProgressStreak >= 3) {
    return {
      cont: false,
      reasonCode: 'no_progress_state',
      reasonParams: { rounds: state.noProgressStreak },
      reason: `no progress for ${state.noProgressStreak} rounds`,
    };
  }

  // 自动续期次数用尽
  if (roundsSoFar >= maxAutoRounds) {
    return {
      cont: false,
      reasonCode: 'max_rounds',
      reasonParams: { max: maxAutoRounds },
      reason: `max auto rounds reached (${maxAutoRounds})`,
    };
  }

  // 本轮没调工具 = 模型在回答，不是没干完（寒暄、问答、解释都走这条）
  if (input.lastTurnHadToolCalls === false) {
    return {
      cont: false,
      reasonCode: 'conversational',
      reason: 'no tool calls in the last round — treated as a final answer',
    };
  }

  // 模型明确说完成了
  if (looksComplete(finalText)) {
    return { cont: false, reasonCode: 'completed', reason: 'model reported completion' };
  }

  // 模型在提问，等用户回答
  if (looksLikeQuestion(finalText)) {
    return { cont: false, reasonCode: 'waiting_user', reason: 'model is asking a question' };
  }

  // 其余情况：继续（这正是 V1 需要用户手动说"继续"的场景）
  return { cont: true, reasonCode: 'continue', reason: 'task not wrapped up, continuing' };
}

/** 默认最多自动续几轮。够处理绝大多数多步骤任务，又不至于失控。 */
export const DEFAULT_MAX_AUTO_ROUNDS = 6;
