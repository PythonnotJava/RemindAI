// 预算进度条。
//
// 四个维度（轮次 / 工具调用 / token / 时长）各画一条细进度条。
// 只在用量可见时才显示，避免空闲界面被一堆条占满。
//
// 为什么四维都要露出来：模型跑飞时，用户需要知道是被哪一维卡住的，
// 只显示「预算用尽」帮助不大。

import { useT } from '@/ui/i18n';
import type { AgentEvent } from '@/core/types';

type BudgetEvent = Extract<AgentEvent, { type: 'budget' }>;

export interface BudgetBarProps {
  state: BudgetEvent | null;
  /** 因预算停止时显示「继续」按钮 */
  stopped?: boolean;
  onResume?: () => void;
}

function pct(used: number, limit: number): number {
  if (limit <= 0) return 0;
  const raw = Math.min(100, Math.round((used / limit) * 100));
  // 用了一点就别显示 0%：1M 窗口下 5000 token 会四舍五入成 0，
  // 看起来像"根本没在算"。有量就至少 1%。
  if (raw === 0 && used > 0) return 1;
  return raw;
}

function fmtDuration(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  return `${m}m${String(s % 60).padStart(2, '0')}s`;
}

function fmtTokens(n: number): string {
  if (n < 1000) return String(n);
  if (n < 1_000_000) return `${(n / 1000).toFixed(1)}k`;
  return `${(n / 1_000_000).toFixed(2)}M`;
}

export function BudgetBar({ state, stopped, onResume }: BudgetBarProps) {
  const t = useT();
  if (!state) return null;

  // token 维度用上下文窗口（模型卡的 1M），不是 run 的累计上限 ——
  // 显示 20M 会让用户以为"还有 20M 可用"，实际窗口只有 1M。
  const ctxLimit = state.limit.contextWindow ?? state.limit.maxTokens;

  const dims = [
    {
      key: 'turns',
      label: t('budget.turns'),
      used: state.used.turns,
      limit: state.limit.maxTurns,
      text: `${state.used.turns}/${state.limit.maxTurns}`,
    },
    {
      key: 'tools',
      label: t('budget.tools'),
      used: state.used.toolCalls,
      limit: state.limit.maxToolCalls,
      text: `${state.used.toolCalls}/${state.limit.maxToolCalls}`,
    },
    {
      key: 'tokens',
      label: t('budget.tokens'),
      used: state.used.promptTokens ?? state.used.tokens,
      limit: ctxLimit,
      text: `${fmtTokens(state.used.promptTokens ?? state.used.tokens)}/${fmtTokens(ctxLimit)}`,
    },
    {
      key: 'time',
      label: t('budget.time'),
      used: state.used.durationMs,
      limit: state.limit.maxDurationMs,
      text: `${fmtDuration(state.used.durationMs)}/${fmtDuration(state.limit.maxDurationMs)}`,
    },
  ];

  // 拆成两组，语义不同：
  //   loop —— 循环本身跑了几轮、调了几次工具（「干到哪了」）
  //   ctx  —— token 占模型上下文的比例（「还剩多少余量」）
  // 之前四条细条平铺，看不出哪两条属于同一件事。
  const loopDims = dims.filter((d) => d.key === 'turns' || d.key === 'tools');
  const timeDim = dims.find((d) => d.key === 'time')!;

  // 上下文占用看「最近一次请求塞了多少」，不是整轮累计消耗。
  // 压缩发生之后这个数字会回落，条子往回退 —— 这才叫占用率。
  const ctxUsed = state.used.promptTokens ?? state.used.tokens;
  const ctxPct = pct(ctxUsed, ctxLimit);
  const summary = dims.map((d) => `${d.label} ${d.text}`).join('\n');
  // 缓存命中率：prompt 里有多少是提供方缓存承接的（命中的钱最省）。
  // 拿不到 prompt 数（上游不报 usage）时整段不显示，别编一个 0% 出来。
  const cachePrompt = state.used.promptTokens ?? 0;
  const cacheRead = state.used.cacheReadTokens ?? 0;
  const cachePct = cachePrompt > 0 ? Math.round((cacheRead / cachePrompt) * 100) : 0;
  const cacheTitle =
    cachePrompt <= 0
      ? ''
      : cacheRead > 0
        ? t('budget.cacheHit', {
            pct: cachePct,
            prompt: fmtTokens(cachePrompt),
            read: fmtTokens(cacheRead),
          })
        : t('budget.cacheMiss');

  return (
    <div className={`budget-bar compact${stopped ? ' stopped' : ''}`} title={summary}>
      {/* 循环状态 */}
      <div className="budget-group">
        <span className="budget-group-label">{t('budget.loop')}</span>
        {loopDims.map((d) => {
          const p = pct(d.used, d.limit);
          return (
            <span
              key={d.key}
              className={`budget-mini-track${p >= 100 ? ' full' : p >= 80 ? ' warn' : ''}`}
              title={`${d.label} ${d.text}`}
            >
              <span className="budget-mini-fill" style={{ width: `${p}%` }} />
            </span>
          );
        })}
        <span className="budget-group-text">
          {state.used.turns}/{state.limit.maxTurns}
        </span>
      </div>

      {/* 上下文占用：直接给百分比，比两条进度条直观 */}
      <div className="budget-group">
        <span className="budget-group-label">{t('budget.context')}</span>
        <span
          className={`budget-mini-track${ctxPct >= 100 ? ' full' : ctxPct >= 80 ? ' warn' : ''}`}
          title={t('budget.contextUsage', { used: fmtTokens(ctxUsed), limit: fmtTokens(ctxLimit) })}
        >
          <span className="budget-mini-fill" style={{ width: `${ctxPct}%` }} />
        </span>
        <span className="budget-group-text">{ctxPct}%</span>
      </div>

      {cachePrompt > 0 && (
        <div className="budget-group">
          <span className="budget-group-label">{t('budget.cache')}</span>
          <span className="budget-group-text" title={cacheTitle}>
            {cachePct}%
          </span>
        </div>
      )}

      {/* 时长只在逼近上限时才露出来，平时不占地方 */}
      {pct(timeDim.used, timeDim.limit) >= 60 && (
        <div className="budget-group">
          <span className="budget-group-label">{t('budget.duration')}</span>
          <span className="budget-group-text">{timeDim.text}</span>
        </div>
      )}

      {stopped && onResume && (
        <div className="budget-resume">
          <span>{t('budget.exhausted')}</span>
          {/* 「继续」的 tooltip：用尽前已经做了什么（多少轮 / 多少次工具 / 多少 token / 多久） */}
          <button
            className="primary"
            onClick={onResume}
            title={t('budget.exhaustedSummary', {
              turns: state.used.turns,
              tools: state.used.toolCalls,
              tokens: fmtTokens(state.used.tokens),
              time: fmtDuration(state.used.durationMs),
            })}
          >
            {t('budget.continue')}
          </button>
        </div>
      )}
    </div>
  );
}
