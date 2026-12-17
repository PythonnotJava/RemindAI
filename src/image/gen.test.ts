import { describe, expect, it } from 'vitest';
import { extOf, geminiUrl, openaiUrl } from './gen';

describe('extOf', () => {
  it('识别常见图片类型', () => {
    expect(extOf('image/png')).toBe('png');
    expect(extOf('image/jpeg')).toBe('jpg');
    expect(extOf('image/jpg')).toBe('jpg');
    expect(extOf('image/webp')).toBe('webp');
    expect(extOf('image/gif')).toBe('gif');
  });

  it('未知类型退回 png', () => {
    expect(extOf('application/octet-stream')).toBe('png');
    expect(extOf('')).toBe('png');
  });
});

describe('openaiUrl', () => {
  it('裸域名补 /v1', () => {
    expect(openaiUrl('https://api.openai.com')).toBe(
      'https://api.openai.com/v1/images/generations',
    );
  });

  it('已经带 /v1 的不重复拼接', () => {
    expect(openaiUrl('https://api.openai.com/v1')).toBe(
      'https://api.openai.com/v1/images/generations',
    );
  });

  it('尾斜杠被吃掉', () => {
    expect(openaiUrl('https://x.com/v1/')).toBe('https://x.com/v1/images/generations');
    expect(openaiUrl('https://x.com///')).toBe('https://x.com/v1/images/generations');
  });

  it('带路径的网关也正确处理', () => {
    expect(openaiUrl('https://gw.example.com/openai/v1')).toBe(
      'https://gw.example.com/openai/v1/images/generations',
    );
  });
});

describe('geminiUrl', () => {
  it('裸域名补 /v1beta 并带上模型', () => {
    expect(geminiUrl('https://generativelanguage.googleapis.com', 'imagen-3.0')).toBe(
      'https://generativelanguage.googleapis.com/v1beta/models/imagen-3.0:generateContent',
    );
  });

  it('已经带 /v1beta 的不重复拼接', () => {
    expect(geminiUrl('https://x.com/v1beta', 'm')).toBe(
      'https://x.com/v1beta/models/m:generateContent',
    );
  });
});
