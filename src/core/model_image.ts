// 给模型看的图片：把本地图片读出来、缩成小尺寸 JPEG data URL。
//
// 为什么这么做：
//   - 模型要"看见"界面，就必须把像素塞进上下文（OpenAI image_url / Anthropic
//     image block / Gemini inline_data）；
//   - 但原图往往是 1920x1080 的 PNG（几百 KB ~ 几 MB，base64 再涨 4/3）——
//     直接塞会把上下文和钱包一起爆掉。缩到 1024px 的 JPEG（~100KB）足够看清
//     界面上的报错文字，代价小一个数量级。
//
// 注意：只有模型卡勾了「支持图片」时 loop 才会把这些图真的送进上下文
// （见 loop.ts 的 acceptsImages）。

import { call } from '@/ui/api';

/** 给模型看的图片最长边（px） */
export const MODEL_IMAGE_MAX_SIDE = 1024;
/** JPEG 质量：0.82 时界面文字依然清晰，体积只有 PNG 的十分之一 */
const MODEL_IMAGE_QUALITY = 0.82;

/** 把任意 data URL 缩成小 JPEG data URL；失败返回 null（宁可没图，也别抛错） */
export async function shrinkForModel(
  dataUrl: string,
  maxSide = MODEL_IMAGE_MAX_SIDE,
): Promise<string | null> {
  try {
    const img = new Image();
    img.src = dataUrl;
    await img.decode();
    const w = img.naturalWidth;
    const h = img.naturalHeight;
    if (!w || !h) return null;
    const scale = Math.min(1, maxSide / Math.max(w, h));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(w * scale));
    canvas.height = Math.max(1, Math.round(h * scale));
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL('image/jpeg', MODEL_IMAGE_QUALITY);
  } catch {
    return null;
  }
}

/** 读本地图片文件 → 给模型看的小 JPEG data URL；失败返回 null */
export async function modelImageFromPath(
  path: string,
  maxSide = MODEL_IMAGE_MAX_SIDE,
): Promise<string | null> {
  try {
    const dataUrl = await call<string>('read_image_b64', { path });
    if (typeof dataUrl !== 'string' || !dataUrl.startsWith('data:')) return null;
    return await shrinkForModel(dataUrl, maxSide);
  } catch {
    return null;
  }
}
