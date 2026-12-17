import { convertFileSrc } from '@tauri-apps/api/core';
import { t as i18nT } from '@/core/i18n';

// 头像压缩。
//
// 为什么在前端做：只要不引入图像处理库，100x100 的等比裁切用 canvas 十几行就够，
// 省掉一个很重的 Rust 依赖和一整轮编译。
//
// 关键点：源图必须是 data URI。如果用 `asset:` 协议加载本地文件，
// canvas 会被判定跨源污染，`toDataURL()` 直接抛 SecurityError。

/** 头像边长 */
export const AVATAR_SIZE = 100;

/** 头像文件大小上限（和界面提示保持一致） */
export const AVATAR_MAX_BYTES = 5 * 1024 * 1024;

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error(i18nT('app.imageParseFailed')));
    img.src = src;
  });
}

/**
 * 把任意图片压成 100x100 的 PNG data URI。
 *
 * 用 cover 裁切而不是拉伸：头像要的是正方形构图，
 * 直接压扁会让长图里的人脸变形。
 */
export async function compressToAvatar(dataUri: string): Promise<string> {
  const img = await loadImage(dataUri);

  const canvas = document.createElement('canvas');
  canvas.width = AVATAR_SIZE;
  canvas.height = AVATAR_SIZE;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error(i18nT('app.canvasUnavailable'));

  // 先铺白底：透明 PNG 做成头像会透出列表背景，很难看
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, AVATAR_SIZE, AVATAR_SIZE);

  const scale = Math.max(AVATAR_SIZE / img.width, AVATAR_SIZE / img.height);
  const w = img.width * scale;
  const h = img.height * scale;
  ctx.drawImage(img, (AVATAR_SIZE - w) / 2, (AVATAR_SIZE - h) / 2, w, h);

  return canvas.toDataURL('image/png');
}

/** 把字节数说成人话 */
export function humanSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}


/**
 * 把头头像字段变成能给 <img> 用的 src。
 *
 * 三种形态：data: 内联、http(s) 远程、本地路径走 asset 协议。
 */
export function avatarSrc(avatar: string): string {
  if (!avatar) return '';
  if (avatar.startsWith('data:')) return avatar;
  if (/^https?:\/\//i.test(avatar)) return avatar;
  return convertFileSrc(avatar);
}
