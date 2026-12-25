/** 仅用于日志。未上报不代表没有命中，不能据此推算费用。 */
export function cacheUsageLog(hit: number | undefined, promptTokens?: number): string {
  if (hit == null) return '上游未返回缓存命中数据';
  if (hit === 0) return '缓存命中 0（上游明确返回 0）';
  if (promptTokens === undefined) return `缓存命中 ${hit}`;
  const rate = promptTokens > 0 ? Math.round((hit / promptTokens) * 100) : 0;
  return `缓存命中 ${hit}·${rate}%`;
}
