// 图像生成客户端。
//
// 两种协议：
// - openai：`POST {base}/v1/images/generations`（OpenAI 及大量兼容网关都支持）
// - gemini：`POST {base}/v1beta/models/{model}:generateContent`，图片在 inlineData 里
//
// 为什么要分两套：Gemini 的图片模型不走 images/generations，
// 用 OpenAI 那套打过去会 404。与其让用户猜，不如在模型卡里选协议。

import { call } from '@/ui/api';

export type ImageProtocol = 'openai' | 'gemini';

export interface ImageCard {
  id: string;
  name: string;
  protocol: ImageProtocol;
  baseUrl: string;
  apiKey: string;
  modelId: string;
  /** 默认尺寸，如 1024x1024 */
  size: string;
  isDefault?: boolean;
}

/** 图生图用的参考图。传 data URI 或纯 base64 都行。 */
export interface ReferenceImage {
  /** data:image/png;base64,... 或裸 base64 */
  data: string;
  mime: string;
}

export interface GenResult {
  /** data URI 或纯 base64 */
  base64: string;
  mime: string;
  /**
   * 服务端改写后的提示词。
   *
   * 有些网关真的会重写（补齐风格/构图词），有些只是原样回显 ——
   * 交给上层显示「实际画的是什么」，避免用户以为自己写错了。
   */
  revisedPrompt?: string;
}

/** 把各种 baseUrl 写法归一成不带尾斜杠的根 */
function rootOf(baseUrl: string): string {
  return baseUrl.trim().replace(/\/+$/, '');
}

/** openai 兼容端点：已经带 /v1 就不再重复拼 */
export function openaiUrl(baseUrl: string): string {
  const root = rootOf(baseUrl);
  return /\/v\d+$/.test(root)
    ? `${root}/images/generations`
    : `${root}/v1/images/generations`;
}

export function geminiUrl(baseUrl: string, model: string): string {
  const root = rootOf(baseUrl);
  return /\/v\d+(beta)?$/.test(root)
    ? `${root}/models/${model}:generateContent`
    : `${root}/v1beta/models/${model}:generateContent`;
}

/** 从响应里抽出 base64 与 mime */
function pickImage(json: unknown): GenResult | null {
  if (!json || typeof json !== 'object') return null;
  const o = json as Record<string, unknown>;

  // ── OpenAI 形状 ──
  const data = o.data;
  if (Array.isArray(data) && data.length > 0) {
    const first = data[0] as Record<string, unknown>;
    const revised =
      typeof first.revised_prompt === 'string' ? first.revised_prompt : undefined;
    if (typeof first.b64_json === 'string') {
      return { base64: first.b64_json, mime: 'image/png', revisedPrompt: revised };
    }
    if (typeof first.url === 'string') {
      // 有些网关只返回 URL，交给上层去下载
      return { base64: '', mime: `url:${first.url}`, revisedPrompt: revised };
    }
  }

  // ── Gemini 形状 ──
  const candidates = o.candidates;
  if (Array.isArray(candidates) && candidates.length > 0) {
    const parts = (candidates[0] as Record<string, unknown>)?.content as Record<string, unknown>;
    const arr = parts?.parts;
    if (Array.isArray(arr)) {
      for (const p of arr) {
        const inline = (p as Record<string, unknown>)?.inlineData ??
          (p as Record<string, unknown>)?.inline_data;
        if (inline && typeof inline === 'object') {
          const i = inline as Record<string, unknown>;
          const mime = typeof i.mimeType === 'string' ? i.mimeType : 'image/png';
          const b64 = typeof i.data === 'string' ? i.data : '';
          if (b64) return { base64: b64, mime };
        }
      }
    }
  }

  return null;
}

/** 去掉 data:...;base64, 前缀 */
function stripDataUriPrefix(s: string): string {
  const i = s.indexOf('base64,');
  return i >= 0 ? s.slice(i + 7) : s;
}

/** base64 → Uint8Array（multipart 上传用） */
function b64ToBytes(b64: string): Uint8Array<ArrayBuffer> {
  const raw = atob(stripDataUriPrefix(b64));
  // 显式分配 ArrayBuffer：TS 5.9 起 Uint8Array 带泛型，
  // 直接 new Uint8Array(n) 得到的是 ArrayBufferLike，不能当 BlobPart
  const buf = new ArrayBuffer(raw.length);
  const out = new Uint8Array(buf);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

/**
 * OpenAI 的图生图走 `/images/edits`，而且必须是 multipart/form-data，
 * 不能用 JSON —— 这是它跟文生图最大的不同。
 */
async function openaiEdit(
  card: ImageCard,
  prompt: string,
  size: string,
  ref: ReferenceImage,
  signal?: AbortSignal,
): Promise<GenResult> {
  const root = rootOf(card.baseUrl);
  const url = /\/v\d+$/.test(root) ? `${root}/images/edits` : `${root}/v1/images/edits`;

  const form = new FormData();
  form.append('model', card.modelId);
  form.append('prompt', prompt);
  form.append('n', '1');
  form.append('size', size);
  form.append('response_format', 'b64_json');
  const ext = extOf(ref.mime);
  form.append(
    'image',
    new Blob([b64ToBytes(ref.data)], { type: ref.mime }),
    `reference.${ext}`,
  );

  const res = await fetch(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${card.apiKey}` },
    body: form,
    signal,
  });

  const text = await res.text();
  if (!res.ok) {
    throw new Error(`图生图失败（${res.status}）：${text.slice(0, 300)}`);
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error('图生图接口返回的不是 JSON');
  }
  const out = pickImage(json);
  if (!out) throw new Error('响应里没有图片数据');
  if (!out.base64) throw new Error('只拿到图片地址，无法直接使用');
  return out;
}

/**
 * 由 Rust 代发 JSON POST 并解析。
 *
 * 之前这里是 fetch —— 本机 webview 发不出外部请求，
 * 所以「填了画图模型却画不出来」跟 key 无关，是通道问题。
 */
async function postJson(
  url: string,
  apiKey: string,
  protocol: 'openai' | 'gemini',
  body: unknown,
): Promise<unknown> {
  const text = await call<string>('http_post_json', {
    url,
    apiKey,
    protocol,
    body,
    timeoutSecs: 300,
  });
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new Error('图像接口返回的不是 JSON');
  }
}

export async function generateImage(
  card: ImageCard,
  prompt: string,
  opts?: { size?: string; reference?: ReferenceImage; signal?: AbortSignal },
): Promise<GenResult> {
  const size = opts?.size ?? card.size ?? '1024x1024';

  // 有参考图就走向图生图分支
  if (card.protocol === 'openai' && opts?.reference) {
    return openaiEdit(card, prompt, size, opts.reference, opts.signal);
  }

  if (card.protocol === 'openai') {
    // 走 Rust 代发：本机 webview 的 fetch 拿不到外部网络（连 example.com
    // 都失败），所以画图请求必须由 Rust 发。
    const json = await postJson(
      openaiUrl(card.baseUrl),
      card.apiKey,
      'openai',
      {
        model: card.modelId,
        prompt,
        n: 1,
        size,
        response_format: 'b64_json',
      },
    );
    const out = pickImage(json);
    if (!out) throw new Error('响应里没有图片数据');
    if (!out.base64) throw new Error(`只拿到图片地址，需要手动下载：${out.mime.slice(4)}`);
    return out;
  }

  // Gemini
  const res = await fetch(geminiUrl(card.baseUrl, card.modelId), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-goog-api-key': card.apiKey,
    },
    body: JSON.stringify({
      contents: [
        {
          role: 'user',
          parts: [
            { text: prompt },
            // 有参考图就一起送进去，Gemini 的图生图就是这么做的
            ...(opts?.reference
              ? [
                  {
                    inlineData: {
                      mimeType: opts.reference.mime,
                      data: stripDataUriPrefix(opts.reference.data),
                    },
                  },
                ]
              : []),
          ],
        },
      ],
      generationConfig: { responseModalities: ['TEXT', 'IMAGE'] },
    }),
    signal: opts?.signal,
  });

  const text = await res.text();
  if (!res.ok) {
    throw new Error(`图像生成失败（${res.status}）：${text.slice(0, 300)}`);
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error('图像接口返回的不是 JSON');
  }
  const out = pickImage(json);
  if (!out) throw new Error('响应里没有图片数据');
  return out;
}

/** 按 mime 猜扩展名 */
export function extOf(mime: string): string {
  if (mime.includes('jpeg') || mime.includes('jpg')) return 'jpg';
  if (mime.includes('webp')) return 'webp';
  if (mime.includes('gif')) return 'gif';
  return 'png';
}
