import { describe, expect, it } from 'vitest';
import { classifyLlmError } from './error_text';

describe('上游错误分类', () => {
  it('真实案例：TLS 被掐断', () => {
    const r = classifyLlmError(
      '请求失败：https://direct.wcnmb.fun/v1/chat/completions: Connection Failed: tls connection init failed: unexpected end of file',
    );
    expect(r.kind).toBe('network');
    // 噪音（"请求失败"和 URL）要剥掉，只留可读信息
    expect(r.detail).toBe('Connection Failed: tls connection init failed: unexpected end of file');
    expect(r.detail).not.toContain('http');
  });

  it('鉴权失败不被当成网络问题重试', () => {
    expect(classifyLlmError('401 Unauthorized: InvalidApiKey').kind).toBe('auth');
    expect(classifyLlmError('invalid api key provided').kind).toBe('auth');
  });

  it('限流单独一类', () => {
    expect(classifyLlmError('429 Too Many Requests').kind).toBe('rate');
    expect(classifyLlmError('rate limit exceeded, retry later').kind).toBe('rate');
  });

  it('上下文超长单独一类', () => {
    expect(classifyLlmError('maximum context length is 128000 tokens').kind).toBe('context');
    expect(classifyLlmError('prompt is too long: 357702 tokens').kind).toBe('context');
  });

  it('超时与 5xx 分开', () => {
    expect(classifyLlmError('request timed out after 60s').kind).toBe('timeout');
    expect(classifyLlmError('504 Gateway Timeout').kind).toBe('timeout');
    expect(classifyLlmError('502 Bad Gateway').kind).toBe('server');
    expect(classifyLlmError('500 internal server error').kind).toBe('server');
  });

  it('认不出来的落到 other，但仍然给出可读详情', () => {
    const r = classifyLlmError('模型返回了无法解析的 JSON');
    expect(r.kind).toBe('other');
    expect(r.detail).toBe('模型返回了无法解析的 JSON');
  });

  it('空消息不会炸', () => {
    expect(classifyLlmError('').kind).toBe('other');
  });

  it('循环层的「没有进展 / 空回复」兜底报错单独一类（stalled）', () => {
    const r = classifyLlmError(
      '没有进展：连续几轮工具都失败或没有产出，已自动重试 3 次仍未成功。最后一次失败：shell_exec: exit 1 · command failed',
    );
    expect(r.kind).toBe('stalled');
    // 即使最后一次失败的详情里带 timeout 字样，也还是 stalled（不能被归成请求超时）
    expect(
      classifyLlmError('没有进展：请求 timed out（已自动重试 3 次仍未成功）').kind,
    ).toBe('stalled');
  });
});
