import { describe, it, expect } from 'vitest';
import {
  EMPTY_SEARCH_CONFIG,
  formatSearchResponse,
  isSearchReady,
  type SearchConfig,
} from './service';

describe('isSearchReady', () => {
  it('未选择服务商时未就绪', () => {
    expect(isSearchReady(EMPTY_SEARCH_CONFIG)).toBe(false);
  });

  it('选中但没填 key 时未就绪', () => {
    expect(isSearchReady({ ...EMPTY_SEARCH_CONFIG, provider: 'tavily' })).toBe(false);
  });

  it('选中且填了对应 key 时就绪', () => {
    const cfg: SearchConfig = {
      ...EMPTY_SEARCH_CONFIG,
      provider: 'tavily',
      tavilyKey: 'tvly-xxx',
    };
    expect(isSearchReady(cfg)).toBe(true);
  });

  it('只填了别家的 key 不算就绪', () => {
    const cfg: SearchConfig = {
      ...EMPTY_SEARCH_CONFIG,
      provider: 'brave',
      tavilyKey: 'tvly-xxx',
    };
    expect(isSearchReady(cfg)).toBe(false);
  });

  it('空白 key 不算就绪', () => {
    const cfg: SearchConfig = {
      ...EMPTY_SEARCH_CONFIG,
      provider: 'baidu',
      baiduKey: '   ',
    };
    expect(isSearchReady(cfg)).toBe(false);
  });
});

describe('formatSearchResponse', () => {
  it('带摘要与来源', () => {
    const text = formatSearchResponse({
      answer: '这是摘要',
      results: [{ title: '标题', url: 'https://x', snippet: '片段' }],
    });
    expect(text).toContain('## 摘要');
    expect(text).toContain('这是摘要');
    expect(text).toContain('## 来源');
    expect(text).toContain('https://x');
  });

  it('只有结果没有摘要', () => {
    const text = formatSearchResponse({
      answer: '',
      results: [{ title: 'T', url: 'https://y', snippet: 'S' }],
    });
    expect(text).not.toContain('## 摘要');
    expect(text).toContain('https://y');
  });

  it('完全无结果时给明确提示', () => {
    const text = formatSearchResponse({ answer: '', results: [] });
    expect(text).toContain('没有搜索到结果');
  });

  it('多条结果带序号', () => {
    const text = formatSearchResponse({
      answer: '',
      results: [
        { title: 'A', url: 'https://a', snippet: '' },
        { title: 'B', url: 'https://b', snippet: '' },
      ],
    });
    expect(text).toContain('1. A');
    expect(text).toContain('2. B');
  });
});
