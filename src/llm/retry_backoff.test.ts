// 重试退避 + 重试日志。
//
// 背景（2026-12-20）：网关连着几次 HTTP 502。当时退避只有 0.5s / 1.5s / 3s（总共 5 秒），
// 上游那波抖动还没缓过来就 3 次全撞 502 → 错误卡片把一轮正在跑的任务打断了；
// 而且重试过程完全静默（日志里一条都看不到）。
// 现在：退避 5s → 15s → 45s（约 1 分钟），502 / 503 / 504 / 429 / 传输层断线共用这一套，
// 每次重试、最终放弃、重试成功都要写进日志系统。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let attempts = 0;
let failWith: { status?: number; message: string } | null = null;
let emitBeforeFail = false;

vi.mock('./openai', () => ({
  streamOpenAi: async function* () {
    attempts++;
    if (failWith) {
      if (emitBeforeFail) yield { type: 'text', text: '半截' };
      const e = new Error(failWith.message) as Error & { status?: number };
      if (failWith.status !== undefined) e.status = failWith.status;
      throw e;
    }
    yield { type: 'text', text: 'ok' };
    yield {
      type: 'done',
      text: 'ok',
      reasoning: '',
      toolCalls: [],
      finishReason: 'stop',
      promptTokens: 1,
      completionTokens: 1,
    };
  },
}));

interface LogRow {
  level: string;
  scope: string;
  message: string;
}
const logged: LogRow[] = [];

vi.mock('@/core/log', () => ({
  log: (level: string, scope: string, message: string) => {
    logged.push({ level, scope, message });
  },
  logInfo: (scope: string, message: string) => {
    logged.push({ level: 'info', scope, message });
  },
  logError: (scope: string, message: string) => {
    logged.push({ level: 'error', scope, message });
  },
}));

const { streamWithRecovery } = await import('./client');

const base = {
  protocol: 'openai' as const,
  baseUrl: 'http://x',
  apiKey: 'k',
  modelId: 'm',
  messages: [],
  tools: [],
  signal: new AbortController().signal,
};

const req = () => ({ ...base, maxOutputTokens: 1000 });

/** 把流跑完：正常返回 null，抛错返回那个 Error */
async function collect(g: AsyncGenerator<unknown>): Promise<Error | null> {
  try {
    for await (const _ of g) void _;
    return null;
  } catch (e) {
    return e as Error;
  }
}

describe('重试退避 5s → 15s → 45s', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    attempts = 0;
    emitBeforeFail = false;
    logged.length = 0;
    failWith = {
      status: 502,
      message:
        'HTTP 502: {"error":{"message":"openai_error","type":"bad_response_status_code","param":"","code":"bad_response_status_code"}}',
    };
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('502：重试 3 次（5s / 15s / 45s），用尽才抛出——不是 5 秒就放弃', async () => {
    const p = collect(streamWithRecovery(req()));

    await vi.advanceTimersByTimeAsync(0);
    expect(attempts).toBe(1);

    // 4.999s 还不该动（旧实现 0.5s 就重试了）
    await vi.advanceTimersByTimeAsync(4_999);
    expect(attempts).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(attempts).toBe(2);

    await vi.advanceTimersByTimeAsync(14_999);
    expect(attempts).toBe(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(attempts).toBe(3);

    await vi.advanceTimersByTimeAsync(44_999);
    expect(attempts).toBe(3);
    await vi.advanceTimersByTimeAsync(1);
    expect(attempts).toBe(4);

    const err = await p;
    expect(err).toBeInstanceOf(Error);
    expect(err!.message).toContain('HTTP 502');
  });

  it('每次重试都写日志（含退避秒数 / 第几次），放弃时也写一条', async () => {
    const p = collect(streamWithRecovery(req()));
    await vi.advanceTimersByTimeAsync(70_000);
    await p;

    const warns = logged.filter((l) => l.level === 'warn');
    expect(warns).toHaveLength(3);
    expect(warns[0]!.message).toContain('HTTP 502');
    expect(warns[0]!.message).toContain('5 秒后第 1/3 次重试');
    expect(warns[1]!.message).toContain('15 秒后第 2/3 次重试');
    expect(warns[2]!.message).toContain('45 秒后第 3/3 次重试');
    expect(warns[0]!.scope).toBe('llm');

    const errs = logged.filter((l) => l.level === 'error');
    expect(errs).toHaveLength(1);
    expect(errs[0]!.message).toContain('重试 3 次仍失败');
  });

  it.each([503, 504, 429])('%i 也走同一套退避（不是只对 502 特殊对待）', async (code) => {
    failWith = { status: code, message: `HTTP ${code}: upstream busy` };
    const p = collect(streamWithRecovery(req()));
    await vi.advanceTimersByTimeAsync(0);
    expect(attempts).toBe(1);

    failWith = null; // 第二次尝试就成功
    await vi.advanceTimersByTimeAsync(5_000);
    expect(attempts).toBe(2);

    expect(await p).toBeNull();
    expect(logged.some((l) => l.level === 'info' && l.message.includes('重试 1 次后成功'))).toBe(true);
  });

  it('传输层断线（没有 HTTP 状态码）也按同一套退避重试', async () => {
    failWith = {
      message:
        '读取响应失败：peer closed connection without sending TLS close_notify: https://docs.rs/rustls/latest/rustls/manual/_03_howto/index.html#unexpected-eof',
    };
    const p = collect(streamWithRecovery(req()));
    await vi.advanceTimersByTimeAsync(0);
    expect(attempts).toBe(1);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(attempts).toBe(2);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(attempts).toBe(3);
    await vi.advanceTimersByTimeAsync(45_000);
    expect(attempts).toBe(4);
    expect(await p).toBeInstanceOf(Error);
  });

  it('401 这类重试也没用的：一次就抛，不白打上游', async () => {
    failWith = { status: 401, message: 'HTTP 401: invalid api key' };
    const err = await collect(streamWithRecovery(req()));
    expect(err!.message).toContain('401');
    expect(attempts).toBe(1);
    expect(logged).toHaveLength(0);
  });

  it('已经吐过字（emitted）之后不重试：不重复计费', async () => {
    emitBeforeFail = true;
    const err = await collect(streamWithRecovery(req()));
    expect(err).toBeInstanceOf(Error);
    expect(attempts).toBe(1);
  });
});
