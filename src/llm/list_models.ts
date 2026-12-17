// 查询某个端点上可用的模型列表。
//
// 三种协议的返回形状都不一样：
// - openai：{ data: [{ id }] }
// - anthropic：{ data: [{ id }] }（同样的形状，但鉴权头不同）
// - gemini：{ models: [{ name: "models/xxx", displayName }] }
//
// 这里统一成 string[]，界面上只关心 id。

import type { LlmProtocol } from '@/core/types';

function rootOf(baseUrl: string): string {
  return baseUrl.trim().replace(/\/+$/, '');
}

export interface ListModelsResult {
  ids: string[];
  /** 出错时的可读原因 */
  error?: string;
}

/** 该协议的模型列表端点 */
export function modelsUrl(protocol: LlmProtocol, baseUrl: string): string {
  const root = rootOf(baseUrl);
  const hasVer = /\/v\d+(beta)?$/.test(root);

  if (protocol === 'gemini') {
    return hasVer ? `${root}/models` : `${root}/v1beta/models`;
  }
  // openai 与 anthropic 都是 /v1/models
  return hasVer ? `${root}/models` : `${root}/v1/models`;
}

/** 从各家响应里挑出 id 列表 */
export function pickModelIds(json: unknown): string[] {
  if (!json || typeof json !== 'object') return [];
  const o = json as Record<string, unknown>;

  // openai / anthropic
  const data = o.data;
  if (Array.isArray(data)) {
    return data
      .map((x) => (x && typeof x === 'object' ? (x as Record<string, unknown>).id : null))
      .filter((x): x is string => typeof x === 'string' && x.length > 0);
  }

  // gemini
  const models = o.models;
  if (Array.isArray(models)) {
    return models
      .map((x) => (x && typeof x === 'object' ? (x as Record<string, unknown>).name : null))
      .filter((x): x is string => typeof x === 'string' && x.length > 0)
      // gemini 返回 "models/gemini-pro"，调用时要的是后半段
      .map((n) => (n.startsWith('models/') ? n.slice(7) : n));
  }

  return [];
}
