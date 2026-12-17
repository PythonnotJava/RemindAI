// Web 搜索 —— Tavily / Brave / 百度千帆（V1 支持的三个都保留）。
//
// 都走纯前端 fetch：无状态的单次 HTTP 请求，不需要经过 Rust。

import { call } from '@/ui/api';
import { dbg } from '@/core/debug';

export type SearchProvider = 'none' | 'tavily' | 'brave' | 'baidu';

export interface SearchConfig {
  provider: SearchProvider;
  tavilyKey: string;
  braveKey: string;
  baiduKey: string;
}

export interface SearchResult {
  title: string;
  url: string;
  snippet: string;
}

export interface SearchResponse {
  answer: string;
  results: SearchResult[];
}

export const EMPTY_SEARCH_CONFIG: SearchConfig = {
  provider: 'none',
  tavilyKey: '',
  braveKey: '',
  baiduKey: '',
};

export function isSearchReady(cfg: SearchConfig): boolean {
  switch (cfg.provider) {
    case 'tavily':
      return cfg.tavilyKey.trim().length > 0;
    case 'brave':
      return cfg.braveKey.trim().length > 0;
    case 'baidu':
      return cfg.baiduKey.trim().length > 0;
    default:
      return false;
  }
}

const TIMEOUT_MS = 30_000;

/**
 * 带超时的 fetch。
 *
 * 关键点：signal 必须真正传给 fetch，否则超时只是"不再等待"，
 * 底层连接不会被中止，长时间挂起的请求会堆积。
 */
/**
 * 走 Rust 发请求，返回一个够用的 Response 替身。
 *
 * 这里原来直接 fetch —— 本机 webview 发不出任何外部请求，
 * 所以设置里点「测试搜索」永远是 Failed to fetch。跟 key 无关。
 */
async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs = TIMEOUT_MS,
): Promise<Response> {
  const method = (init.method ?? 'GET').toUpperCase();
  const hdrs: Record<string, string> = {};
  if (init.headers) {
    for (const [k, v] of Object.entries(init.headers as Record<string, string>)) {
      hdrs[k] = v;
    }
  }
  const body = typeof init.body === 'string' ? init.body : '';

  const res = await call<{ status: number; body: string }>('http_request', {
    method,
    url,
    headers: hdrs,
    body,
    timeoutSecs: Math.round(timeoutMs / 1000),
  });

  const text = res.body;
  return {
    ok: res.status >= 200 && res.status < 300,
    status: res.status,
    text: async () => text,
    json: async () => JSON.parse(text) as unknown,
  } as unknown as Response;
}

export async function search(
  cfg: SearchConfig,
  query: string,
  maxResults = 5,
): Promise<SearchResponse> {
  dbg('search', `${cfg.provider} q="${query}" n=${maxResults}`);
  switch (cfg.provider) {
    case 'tavily':
      return searchTavily(cfg.tavilyKey, query, maxResults);
    case 'brave':
      return searchBrave(cfg.braveKey, query, maxResults);
    case 'baidu':
      return searchBaidu(cfg.baiduKey, query, maxResults);
    default:
      throw new Error('未选择搜索引擎，请先在设置里配置');
  }
}

async function searchTavily(
  key: string,
  query: string,
  maxResults: number,
): Promise<SearchResponse> {
  const res = await fetchWithTimeout('https://api.tavily.com/search', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${key}`,
    },
    body: JSON.stringify({
      query,
      max_results: Math.min(maxResults, 10),
      include_answer: true,
    }),
  });

  if (!res.ok) {
    throw new Error(`Tavily 返回 HTTP ${res.status}：${(await res.text()).slice(0, 200)}`);
  }

  const json = (await res.json()) as {
    answer?: string;
    results?: Array<{ title?: string; url?: string; content?: string }>;
  };

  return {
    answer: json.answer ?? '',
    results: (json.results ?? []).map((r) => ({
      title: r.title ?? '',
      url: r.url ?? '',
      snippet: r.content ?? '',
    })),
  };
}

async function searchBrave(
  key: string,
  query: string,
  maxResults: number,
): Promise<SearchResponse> {
  const url = new URL('https://api.search.brave.com/res/v1/web/search');
  url.searchParams.set('q', query);
  url.searchParams.set('count', String(Math.min(maxResults, 20)));

  const res = await fetchWithTimeout(url.toString(), {
    headers: {
      Accept: 'application/json',
      'X-Subscription-Token': key,
    },
  });

  if (!res.ok) {
    throw new Error(`Brave 返回 HTTP ${res.status}：${(await res.text()).slice(0, 200)}`);
  }

  const json = (await res.json()) as {
    web?: { results?: Array<{ title?: string; url?: string; description?: string }> };
  };

  return {
    answer: '',
    results: (json.web?.results ?? []).map((r) => ({
      title: r.title ?? '',
      url: r.url ?? '',
      snippet: r.description ?? '',
    })),
  };
}

async function searchBaidu(
  key: string,
  query: string,
  maxResults: number,
): Promise<SearchResponse> {
  // 百度千帆 AI 搜索的模型名与开关是固定约定，不作为可配置项
  const res = await fetchWithTimeout(
    'https://qianfan.baidubce.com/v2/ai_search/chat/completions',
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${key}`,
      },
      body: JSON.stringify({
        messages: [{ role: 'user', content: query }],
        model: 'ernie-4.5-turbo-32k',
        search_source: 'baidu_search_v2',
        search_mode: 'required',
        max_results: Math.min(maxResults, 10),
      }),
    },
  );

  if (!res.ok) {
    throw new Error(`百度搜索返回 HTTP ${res.status}：${(await res.text()).slice(0, 200)}`);
  }

  const json = (await res.json()) as {
    choices?: Array<{ message?: { content?: string } }>;
    references?: Array<{ title?: string; url?: string; content?: string }>;
  };

  return {
    answer: json.choices?.[0]?.message?.content ?? '',
    results: (json.references ?? []).map((r) => ({
      title: r.title ?? '',
      url: r.url ?? '',
      snippet: r.content ?? '',
    })),
  };
}

/** 把搜索结果格式化成给模型看的文本 */
export function formatSearchResponse(r: SearchResponse): string {
  const parts: string[] = [];
  if (r.answer) parts.push(`## 摘要\n${r.answer}`);
  if (r.results.length > 0) {
    parts.push('## 来源');
    r.results.forEach((item, i) => {
      parts.push(`${i + 1}. ${item.title}\n   ${item.url}\n   ${item.snippet}`);
    });
  }
  return parts.join('\n\n') || '（没有搜索到结果）';
}

/** 测试连接 */
export async function testSearch(cfg: SearchConfig): Promise<string> {
  if (!isSearchReady(cfg)) throw new Error('该搜索服务商还没填 API Key');
  const r = await search(cfg, 'test', 1);
  return `连接正常，返回 ${r.results.length} 条结果`;
}
