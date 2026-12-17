// Embedding 客户端 —— 记忆与知识库共用的向量化能力。
//
// 走 OpenAI 兼容的 POST {base}/embeddings，这是事实标准：
// OpenAI、DeepSeek、Qwen、本地 Ollama/vLLM、各类中转站都支持。
//
// 为什么放前端而不是 Rust：网络请求和错误处理逻辑与 LLM 客户端高度相似，
// 复用同一套重试与超时语义更一致；向量拿到后传给 Rust 做相似度计算。

import { call } from '@/ui/api';

export interface EmbeddingConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
}

export class EmbeddingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EmbeddingError';
  }
}

/** 单次请求的最大批量。太大容易被上游拒绝，太小则慢。 */
const BATCH_SIZE = 32;


/** 向量化单条文本 */
export async function embedOne(
  cfg: EmbeddingConfig,
  text: string,
  signal?: AbortSignal,
): Promise<number[]> {
  const out = await embedBatch(cfg, [text], signal);
  const first = out[0];
  if (!first) throw new EmbeddingError('上游没有返回向量');
  return first;
}

/**
 * 批量向量化。
 *
 * 内部按 BATCH_SIZE 自动分批，顺序严格保持与输入一致——
 * 调用方靠下标把向量和文本对应起来，顺序错了会静默错配。
 */
export async function embedBatch(
  cfg: EmbeddingConfig,
  texts: string[],
  signal?: AbortSignal,
  onProgress?: (done: number, total: number) => void,
): Promise<number[][]> {
  if (texts.length === 0) return [];
  if (!cfg.baseUrl.trim() || !cfg.apiKey.trim() || !cfg.model.trim()) {
    throw new EmbeddingError('嵌入模型未配置完整（需要 Base URL / API Key / Model）');
  }

  const result: number[][] = [];

  for (let i = 0; i < texts.length; i += BATCH_SIZE) {
    const batch = texts.slice(i, i + BATCH_SIZE);
    const vecs = await requestBatch(cfg, batch, signal);
    result.push(...vecs);
    // 大文件要跑很久，调用方据此显示进度，别让用户以为卡死了
    onProgress?.(Math.min(i + batch.length, texts.length), texts.length);
  }

  return result;
}

/**
 * 一批向量。
 *
 * 走 Rust 而不是 fetch：webview 里跨域请求会被掐断，
 * 前端只能看到 "Failed to fetch"（知识库导入就是这么失败的）。
 */
async function requestBatch(
  cfg: EmbeddingConfig,
  batch: string[],
  _signal?: AbortSignal,
): Promise<number[][]> {
  if (!cfg.baseUrl.trim() || !cfg.apiKey.trim() || !cfg.model.trim()) {
    throw new EmbeddingError('嵌入模型未配置完整（需要 Base URL / API Key / Model）');
  }

  const vecs = await call<number[][]>('embed_texts', {
    baseUrl: cfg.baseUrl.trim(),
    apiKey: cfg.apiKey.trim(),
    model: cfg.model.trim(),
    texts: batch,
  });

  if (!Array.isArray(vecs) || vecs.length !== batch.length) {
    throw new EmbeddingError(
      `上游返回的向量数量不匹配：期望 ${batch.length}，实际 ${vecs?.length ?? 0}`,
    );
  }
  return vecs;
}

/** 余弦相似度（前端侧偶尔需要，比如给召回结果排序展示） */
export function cosine(a: number[], b: number[]): number {
  if (a.length !== b.length || a.length === 0) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    const x = a[i] ?? 0;
    const y = b[i] ?? 0;
    dot += x * y;
    na += x * x;
    nb += y * y;
  }
  if (na <= 1e-9 || nb <= 1e-9) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}
