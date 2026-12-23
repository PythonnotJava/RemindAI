import { describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

vi.mock('@tauri-apps/api/core', () => ({
  invoke: async () => undefined,
  convertFileSrc: (p: string) => `asset://localhost/${p}`,
}));

const { BudgetBar } = await import('./BudgetBar');

type BudgetState = Parameters<typeof BudgetBar>[0]['state'];

function budget(used: Record<string, number>) {
  return {
    type: 'budget',
    used: {
      turns: 3,
      toolCalls: 5,
      tokens: 1_000_000,
      durationMs: 5000,
      ...used,
    },
    limit: {
      maxTurns: 400,
      maxToolCalls: 2000,
      maxTokens: 20_000_000,
      maxDurationMs: 600_000,
      contextWindow: 1_000_000,
    },
  } as BudgetState;
}

const html = (state: BudgetState) => renderToStaticMarkup(createElement(BudgetBar, { state }));

describe('预算条上的缓存命中率', () => {
  it('命中 90% 就显示 90%，title 里写清 prompt / 命中数', () => {
    const out = html(budget({ promptTokens: 1000, cacheReadTokens: 900 }));
    expect(out).toContain('缓存');
    expect(out).toContain('90%');
    expect(out).toContain('缓存命中 90%');
  });

  it('一次都没命中要显式写 0%（提示前缀不稳定），不是藏着不说', () => {
    const out = html(budget({ promptTokens: 1000, cacheReadTokens: 0 }));
    expect(out).toContain('0%');
    expect(out).toContain('缓存命中 0%');
  });

  it('拿不到 prompt 数（上游不报 usage）就不显示这一段，不编一个 0% 出来', () => {
    const out = html(budget({}));
    expect(out).not.toContain('缓存');
  });
});

describe('预算用尽时「继续」按钮的 tooltip', () => {
  it('写着用尽前已经做了什么：轮次 / 工具调用 / token / 用时', () => {
    const out = renderToStaticMarkup(
      createElement(BudgetBar, {
        state: budget({ turns: 189, toolCalls: 206, tokens: 100_223_319, durationMs: 1_886_000 }),
        stopped: true,
        onResume: () => undefined,
      }),
    );
    expect(out).toContain('预算已用尽');
    expect(out).toContain('继续');
    // tooltip 在按钮的 title 上
    expect(out).toMatch(/<button[^>]*title="[^"]*用尽前/);
    expect(out).toContain('189 轮');
    expect(out).toContain('206 次工具调用');
    expect(out).toContain('100.22M tok');
    expect(out).toContain('31m26s');
  });

  it('没到预算（stopped 未置位）就没有这个按钮', () => {
    const out = html(budget({}));
    expect(out).not.toContain('预算已用尽');
  });
});
