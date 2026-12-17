import { describe, expect, it } from 'vitest';
import { modelsUrl, pickModelIds } from './list_models';

describe('modelsUrl', () => {
  it('openai 裸域名补 /v1', () => {
    expect(modelsUrl('openai', 'https://api.openai.com')).toBe(
      'https://api.openai.com/v1/models',
    );
  });

  it('已带版本段的不重复拼接', () => {
    expect(modelsUrl('openai', 'https://x.com/v1')).toBe('https://x.com/v1/models');
    expect(modelsUrl('anthropic', 'https://x.com/v1/')).toBe('https://x.com/v1/models');
  });

  it('gemini 用 v1beta', () => {
    expect(modelsUrl('gemini', 'https://generativelanguage.googleapis.com')).toBe(
      'https://generativelanguage.googleapis.com/v1beta/models',
    );
    expect(modelsUrl('gemini', 'https://x.com/v1beta')).toBe('https://x.com/v1beta/models');
  });
});

describe('pickModelIds', () => {
  it('解析 openai 形状', () => {
    const ids = pickModelIds({
      object: 'list',
      data: [{ id: 'gpt-4o' }, { id: 'gpt-4o-mini' }],
    });
    expect(ids).toEqual(['gpt-4o', 'gpt-4o-mini']);
  });

  it('解析 gemini 形状并去掉 models/ 前缀', () => {
    const ids = pickModelIds({
      models: [
        { name: 'models/gemini-2.0-flash' },
        { name: 'models/gemini-1.5-pro' },
      ],
    });
    expect(ids).toEqual(['gemini-2.0-flash', 'gemini-1.5-pro']);
  });

  it('跳过没有 id 的条目', () => {
    const ids = pickModelIds({ data: [{ id: 'a' }, {}, { id: '' }, { id: 'b' }] });
    expect(ids).toEqual(['a', 'b']);
  });

  it('认不出的形状返回空数组', () => {
    expect(pickModelIds({})).toEqual([]);
    expect(pickModelIds(null)).toEqual([]);
    expect(pickModelIds('nope')).toEqual([]);
    expect(pickModelIds({ error: 'x' })).toEqual([]);
  });
});
