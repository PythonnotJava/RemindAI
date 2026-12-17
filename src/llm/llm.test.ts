// LLM 层关键逻辑的单元测试。
//
// 这些函数出错的表现都是"静默错误"——不崩溃，但结果不对，
// 所以必须用测试钉住行为。

import { describe, it, expect } from 'vitest';
import { repairJson } from './openai';
import { normalizeOpenAiUrl, normalizeAnthropicUrl, normalizeGeminiUrl } from './urls';
import {
  parseContextLimitFromError,
  looksLikeContextOverflow,
  looksLikeMaxTokensRejected,
  isRetryableStatus,
} from './types';
import { SseParser } from './sse';

describe('repairJson', () => {
  it('原样返回合法 JSON', () => {
    expect(repairJson('{"a":1}')).toBe('{"a":1}');
  });

  it('去掉尾部逗号', () => {
    expect(repairJson('{"a":1,')).toBe('{"a":1}');
  });

  it('补齐缺失的右括号', () => {
    expect(repairJson('{"a":{"b":1')).toBe('{"a":{"b":1}}');
  });

  it('补齐缺失的右方括号', () => {
    expect(repairJson('{"a":[1,2')).toBe('{"a":[1,2]}');
  });

  it('空串降级为空对象', () => {
    expect(repairJson('')).toBe('{}');
  });

  it('无法修复时降级为空对象而不是抛异常', () => {
    expect(repairJson('not json at all')).toBe('{}');
  });
});

describe('URL 规范化', () => {
  it('OpenAI：裸域名补 /v1/chat/completions', () => {
    expect(normalizeOpenAiUrl('https://api.x.com')).toBe('https://api.x.com/v1/chat/completions');
  });

  it('OpenAI：已有 /v1 不再重复', () => {
    expect(normalizeOpenAiUrl('https://api.x.com/v1')).toBe(
      'https://api.x.com/v1/chat/completions',
    );
  });

  it('OpenAI：已是完整路径则原样保留', () => {
    const full = 'https://api.x.com/v1/chat/completions';
    expect(normalizeOpenAiUrl(full)).toBe(full);
  });

  it('OpenAI：去掉尾部斜杠', () => {
    expect(normalizeOpenAiUrl('https://api.x.com/v1/')).toBe(
      'https://api.x.com/v1/chat/completions',
    );
  });

  it('Anthropic：补 /v1/messages', () => {
    expect(normalizeAnthropicUrl('https://api.anthropic.com')).toBe(
      'https://api.anthropic.com/v1/messages',
    );
  });

  it('Gemini：拼模型与 key', () => {
    const url = normalizeGeminiUrl('https://generativelanguage.googleapis.com/v1beta', 'gemini-2.0-flash', 'k');
    expect(url).toContain('/models/gemini-2.0-flash:streamGenerateContent');
    expect(url).toContain('alt=sse');
    expect(url).toContain('key=k');
  });

  it('Gemini：去掉 models/ 前缀避免重复', () => {
    const url = normalizeGeminiUrl('https://x/v1beta', 'models/gemini-pro', 'k');
    expect(url).toContain('/models/gemini-pro:');
    expect(url).not.toContain('models/models/');
  });
});

describe('上下文限制解析', () => {
  it('识别 OpenAI 措辞', () => {
    expect(
      parseContextLimitFromError(
        "This model's maximum context length is 128000 tokens. However, your messages resulted in 150000 tokens.",
      ),
    ).toBe(128000);
  });

  it('识别 Anthropic 措辞', () => {
    expect(parseContextLimitFromError('prompt is too long: 210000 tokens > 200000 maximum')).toBe(
      200000,
    );
  });

  it('无匹配返回 null', () => {
    expect(parseContextLimitFromError('connection reset')).toBeNull();
  });
});

describe('错误分类', () => {
  it('上下文超限识别', () => {
    expect(looksLikeContextOverflow('maximum context length exceeded')).toBe(true);
    expect(looksLikeContextOverflow('prompt is too long')).toBe(true);
    expect(looksLikeContextOverflow('rate limit')).toBe(false);
  });

  it('max_tokens 被拒识别', () => {
    expect(looksLikeMaxTokensRejected('max_tokens is too large')).toBe(true);
    expect(looksLikeMaxTokensRejected('invalid request')).toBe(false);
  });

  it('可重试状态码', () => {
    expect(isRetryableStatus(502)).toBe(true);
    expect(isRetryableStatus(429)).toBe(true);
    expect(isRetryableStatus(400)).toBe(false);
    expect(isRetryableStatus(401)).toBe(false);
  });
});

describe('SseParser', () => {
  it('解析单条事件', () => {
    const p = new SseParser();
    const events = p.push('data: hello\n\n');
    expect(events).toEqual([{ data: 'hello' }]);
  });

  it('处理 \\r\\n 换行', () => {
    const p = new SseParser();
    const events = p.push('data: hi\r\n\r\n');
    expect(events).toEqual([{ data: 'hi' }]);
  });

  it('事件跨网络分片时正确缓冲', () => {
    const p = new SseParser();
    expect(p.push('data: par')).toEqual([]);
    expect(p.push('tial\n\n')).toEqual([{ data: 'partial' }]);
  });

  it('带 event 字段', () => {
    const p = new SseParser();
    const events = p.push('event: message_stop\ndata: {}\n\n');
    expect(events).toEqual([{ event: 'message_stop', data: '{}' }]);
  });

  it('多行 data 用换行拼接', () => {
    const p = new SseParser();
    const events = p.push('data: line1\ndata: line2\n\n');
    expect(events).toEqual([{ data: 'line1\nline2' }]);
  });

  it('忽略注释行与空行', () => {
    const p = new SseParser();
    const events = p.push(': heartbeat\n\ndata: real\n\n');
    expect(events).toEqual([{ data: 'real' }]);
  });

  it('data: 后无空格也能解析', () => {
    const p = new SseParser();
    expect(p.push('data:tight\n\n')).toEqual([{ data: 'tight' }]);
  });
});
