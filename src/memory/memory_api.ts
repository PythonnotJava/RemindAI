// 记忆与知识库的 IPC 封装。
//
// 所有语义计算（余弦相似度、排序）都在 Rust 侧，这里只负责
// 「取 embedding 向量 → 调 Rust → 拿结果」。

import { invoke } from '@tauri-apps/api/core';
import { embedBatch, embedOne, type EmbeddingConfig } from './embedding';

interface Env<T> {
  ok: boolean;
  data: T | null;
  error: string | null;
}

async function call<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  const res = await invoke<Env<T>>(cmd, args);
  if (!res.ok) throw new Error(res.error ?? `命令 ${cmd} 失败`);
  return res.data as T;
}

// ───────────────────────────── 类型 ─────────────────────────────

export interface MemoryHit {
  id: number;
  text: string;
  metadata: string;
  score: number;
  created_at: string;
  /** semantic = 语义检索（可信）；keyword = 关键词兜底（仅供参考） */
  source?: 'semantic' | 'keyword';
}

export interface KbSummary {
  id: string;
  name: string;
  description: string;
  embed_model: string;
  embed_dim: number;
  created_at: string;
  document_count: number;
}

export interface KbDocument {
  id: string;
  kb_id: string;
  filename: string;
  source_path: string;
  chunk_count: number;
  char_count: number;
  status: string;
  error: string;
  imported_at: string;
}

export interface KbHit {
  text: string;
  filename: string;
  document_id: string;
  chunk_index: number;
  score: number;
}

// ───────────────────────────── 记忆 ─────────────────────────────

/** 记忆作用域：V1 的 global_memory，V2 按工作区隔离更合理 */
export function memoryScope(workspaceId: string): string {
  return `ws:${workspaceId}`;
}

export async function addMemory(
  scope: string,
  text: string,
  cfg: EmbeddingConfig | null,
  metadata: Record<string, unknown> = {},
  /** 被这条新事实推翻的旧记忆 id（语义判断交给模型，别指望余弦阈值） */
  supersedes: number[] = [],
  /** 记忆配额（MB），0 = 不限。写超了就按队列清最旧的 */
  quotaMB = 2048,
): Promise<number> {
  // 有 embedding 配置就带向量；失败则退化为纯文本记忆（仍可关键词召回）
  let embedding: number[] | null = null;
  if (cfg) {
    try {
      embedding = await embedOne(cfg, text);
    } catch {
      embedding = null;
    }
  }

  return call<number>('memory_add', {
    scope,
    text,
    metadata: JSON.stringify(metadata),
    embedding,
    createdAt: new Date().toISOString(),
    supersedes: supersedes.length > 0 ? supersedes : null,
    // 必须是整数：0.02MB 这种配额算出来是 20971.52，Rust 侧要 i64
    quotaBytes: quotaMB > 0 ? Math.round(quotaMB * 1024 * 1024) : 0,
  });
}

export async function recallMemory(
  scope: string,
  query: string,
  cfg: EmbeddingConfig | null,
  topK = 5,
  threshold = 0.5,
): Promise<MemoryHit[]> {
  let embedding: number[] | null = null;
  if (cfg) {
    try {
      embedding = await embedOne(cfg, query);
    } catch {
      embedding = null;
    }
  }

  return call<MemoryHit[]>('memory_recall', {
    scope,
    queryText: query,
    queryEmbedding: embedding,
    topK,
    threshold,
  });
}

export async function listMemories(scope: string, limit = 200): Promise<MemoryHit[]> {
  return call<MemoryHit[]>('memory_list', { scope, limit });
}

/** 清空某个工作区的全部记忆，返回删除条数 */
export async function clearMemories(scope: string): Promise<number> {
  return call<number>('memory_clear', { scope });
}

export async function deleteMemory(id: number): Promise<void> {
  await call<boolean>('memory_delete', { id });
}

export async function countMemories(scope: string): Promise<number> {
  return call<number>('memory_count', { scope });
}

// ───────────────────────────── 知识库 ─────────────────────────────

export async function createKb(
  name: string,
  description: string,
  cfg: EmbeddingConfig | null,
): Promise<string> {
  const id = `kb_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  await call<boolean>('kb_create', {
    id,
    name,
    description,
    embedModel: cfg?.model ?? '',
    // 维度在第一次索引时才知道，先记 0
    embedDim: 0,
    createdAt: new Date().toISOString(),
  });
  return id;
}

export async function listKbs(): Promise<KbSummary[]> {
  return call<KbSummary[]>('kb_list');
}

export async function deleteKb(id: string): Promise<void> {
  await call<boolean>('kb_delete', { id });
}

export async function listKbDocuments(kbId: string): Promise<KbDocument[]> {
  return call<KbDocument[]>('kb_documents', { kbId });
}

export async function deleteKbDocument(id: string): Promise<void> {
  await call<boolean>('kb_delete_document', { id });
}

/**
 * 导入一个文档到知识库。
 *
 * 流程：Rust 切块 → 前端批量取 embedding → Rust 写入。
 * 切块放 Rust 是为了和检索用同一套参数，避免两边策略不一致。
 */
/** 每批写库的块数：既要少跑 IPC，又不能让单次负载太大 */
const WRITE_BATCH = 64;

export async function importDocument(
  kbId: string,
  filename: string,
  sourcePath: string,
  content: string,
  cfg: EmbeddingConfig,
  onProgress?: (done: number, total: number) => void,
): Promise<{ chunks: number; chars: number }> {
  const split = await call<{ chunks: string[]; char_count: number }>('kb_split_text', {
    text: content,
  });

  if (split.chunks.length === 0) {
    throw new Error('文档内容为空，无法切块');
  }

  const documentId = `doc_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  const createdAt = new Date().toISOString();
  const total = split.chunks.length;

  // 先落一条 indexing 记录：中途失败也能在列表里看到并重试
  await call<boolean>('kb_add_document', {
    document: {
      id: documentId,
      kb_id: kbId,
      filename,
      source_path: sourcePath,
      chunk_count: total,
      char_count: split.char_count,
      status: 'indexing',
      error: '',
      imported_at: createdAt,
    },
    chunks: [],
    embeddings: null,
    createdAt,
  });

  try {
    // 按批嵌入 + 按批写库：每次 IPC 只有几十 KB，界面不会卡
    let done = 0;
    for (let i = 0; i < total; i += WRITE_BATCH) {
      const texts = split.chunks.slice(i, i + WRITE_BATCH);
      const vecs = await embedBatch(cfg, texts);
      await call<boolean>('kb_append_chunks', {
        kbId,
        documentId,
        filename,
        start: i,
        chunks: texts,
        embeddings: vecs,
        createdAt,
      });
      done += texts.length;
      onProgress?.(done, total);
    }

    await call('kb_set_document_status', { id: documentId, status: 'done' });
    return { chunks: total, chars: split.char_count };
  } catch (e) {
    await call('kb_set_document_status', {
      id: documentId,
      status: 'failed',
    }).catch(() => undefined);
    throw e;
  }
}

export async function searchKb(
  kbId: string,
  query: string,
  cfg: EmbeddingConfig,
  topK = 5,
  threshold = 0.45,
): Promise<KbHit[]> {
  const embedding = await embedOne(cfg, query);
  return call<KbHit[]>('kb_search', {
    kbId,
    queryEmbedding: embedding,
    topK,
    threshold,
  });
}
