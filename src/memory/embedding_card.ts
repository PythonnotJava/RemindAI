// 嵌入模型从模型卡里取。
//
// 以前设置页有一套独立的「嵌入模型」（Base URL / API Key / Model），
// 和模型卡是两套凭据，改一处忘一处。现在统一：谁标了 kind='embedding'，
// 知识库和记忆就用谁。

import type { ModelCard } from '@/core/types';
import type { EmbeddingConfig } from '@/memory/embedding';

/** 名字里带这些的模型，即使没标 kind 也当作嵌入模型（bge / m3 / embedding…） */
const LOOKS_LIKE_EMBEDDING = /(^|[^a-z])(bge|m3|embed|gte|e5)([^a-z]|$)/i;

/**
 * 找出用来做向量化的模型卡。
 *
 * 优先级：设置里点名的那张 → 标了 embedding 的卡 → 名字像嵌入模型的卡 → null。
 * 返回 null 时调用方要给出「去模型页加一张嵌入卡」的提示，而不是静默失败。
 *
 * 为什么允许点名：用户可以有好几张嵌入卡（本地 bge、云端 m3…），
 * 维度不同、账单不同，用哪张得他说了算，不能永远取第一张。
 */
export function embeddingCard(
  cards: ModelCard[],
  preferredId?: string,
): ModelCard | null {
  const want = (preferredId ?? '').trim();
  if (want) {
    const picked = cards.find((c) => c.id === want);
    if (picked) return picked;
    // 点名的卡被删了 → 落回自动，不要让整条链路哑掉
  }
  const marked = cards.find((c) => c.kind === 'embedding');
  if (marked) return marked;
  return cards.find((c) => LOOKS_LIKE_EMBEDDING.test(c.modelId)) ?? null;
}

/** 可以直接用的嵌入卡（设置页的下拉里只列这些） */
export function embeddingCandidates(cards: ModelCard[]): ModelCard[] {
  return cards.filter(
    (c) =>
      c.kind === 'embedding' ||
      LOOKS_LIKE_EMBEDDING.test(c.modelId) ||
      LOOKS_LIKE_EMBEDDING.test(c.name ?? ''),
  );
}

/** 直接给出 embedding 客户端需要的配置；没有可用卡就是 null */
export function embeddingConfigFrom(
  cards: ModelCard[],
  preferredId?: string,
): EmbeddingConfig | null {
  const card = embeddingCard(cards, preferredId);
  if (!card) return null;
  if (!card.baseUrl.trim() || !card.modelId.trim()) return null;
  return { baseUrl: card.baseUrl, apiKey: card.apiKey, model: card.modelId };
}
