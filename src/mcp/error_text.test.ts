import { describe, expect, it } from 'vitest';
import { describeMcpError } from './error_text';

describe('MCP 报错分类', () => {
  it('真实案例：高德 Key 无效', () => {
    const r = describeMcpError(
      'MCP 服务返回 HTTP 401：{"request_id":"386c8430","code":"InvalidApiKey","message":"INVALID_USER_KEY"}',
    );
    expect(r.kind).toBe('auth');
    expect(r.detail).toContain('InvalidApiKey');
  });

  it('地址写错是 notfound，不是鉴权问题', () => {
    expect(describeMcpError('MCP 服务返回 HTTP 404：Not Found').kind).toBe('notfound');
  });

  it('stdio 命令不存在单独一类', () => {
    expect(describeMcpError('spawn npx: program not found').kind).toBe('spawn');
    expect(describeMcpError("'uvx' 不是内部或外部命令，也不是可运行的程序").kind).toBe('spawn');
  });

  it('连不上 / 超时分开', () => {
    expect(describeMcpError('connect ECONNREFUSED 127.0.0.1:8801').kind).toBe('network');
    expect(describeMcpError('tools/list timed out after 30s').kind).toBe('timeout');
  });

  it('握手阶段 JSON 解析失败算协议问题', () => {
    expect(describeMcpError('initialize 返回无法解析的 JSON').kind).toBe('protocol');
  });

  it('认不出来仍给原文', () => {
    const r = describeMcpError('未知错误');
    expect(r.kind).toBe('other');
    expect(r.detail).toBe('未知错误');
  });
});
