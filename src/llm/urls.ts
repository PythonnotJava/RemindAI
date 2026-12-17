// 各协议 URL 规范化。
//
// 单独成文件而不是放在各客户端里，是因为：这些函数是纯函数，
// 值得被单元测试直接覆盖；而客户端模块顶层有 fetch 依赖，
// 在测试环境里 import 会牵连更多东西。

/** OpenAI 兼容：baseUrl 可能带或不带 /v1，也可能已是完整路径 */
export function normalizeOpenAiUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, '');
  if (/\/chat\/completions$/.test(trimmed)) return trimmed;
  if (/\/v\d+(beta)?$/.test(trimmed)) return `${trimmed}/chat/completions`;
  return `${trimmed}/v1/chat/completions`;
}

/** Anthropic：必须是完整的 /v1/messages */
export function normalizeAnthropicUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, '');
  if (/\/messages$/.test(trimmed)) return trimmed;
  if (/\/v\d+$/.test(trimmed)) return `${trimmed}/messages`;
  return `${trimmed}/v1/messages`;
}

/** Gemini：路径里带模型名与 key */
export function normalizeGeminiUrl(
  baseUrl: string,
  modelId: string,
  apiKey: string,
): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, '');
  const base = /\/v\d+(beta)?$/.test(trimmed)
    ? trimmed
    : /generativelanguage\.googleapis\.com$/.test(trimmed)
      ? `${trimmed}/v1beta`
      : trimmed;
  const model = modelId.replace(/^models\//, '');
  return `${base}/models/${model}:streamGenerateContent?alt=sse&key=${encodeURIComponent(apiKey)}`;
}
