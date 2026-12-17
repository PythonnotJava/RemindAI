// data URL → (mime, base64)。
//
// 三个协议的多模态格式不一样，但源头都是同一种东西：`data:image/jpeg;base64,...`。
// 这里统一拆开，序列化时各取所需（OpenAI 直接整条 url 给它就行，另外两家要拆）。

export interface ParsedImage {
  mime: string;
  /** 纯 base64（不带 data: 前缀） */
  data: string;
}

const DATA_URL_RE = /^data:([^;,]+)?(;base64)?,(.*)$/is;

/** 拆不开（不是 data URL、不是 base64）就返回 null —— 调用方跳过这张图 */
export function parseDataUrl(url: string): ParsedImage | null {
  const m = DATA_URL_RE.exec((url ?? '').trim());
  if (!m) return null;
  const mime = (m[1] ?? '').trim() || 'image/png';
  if (!m[2]) return null; // 只认 base64 的 data URL
  const data = (m[3] ?? '').replace(/\s+/g, '');
  if (!data) return null;
  return { mime, data };
}
