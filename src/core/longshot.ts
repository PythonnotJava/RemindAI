// 长截图导出。
//
// V1 的做法是 Flutter 的 RepaintBoundary 按块截图再拼接（1000 逻辑宽 / 2× 倍率 / 超长自动降倍率 / 分页）。
// Web 里等价的做法是把整个消息区 DOM 一次性栅格化。
//
// 关键约束：
//   - 消息区是 overflow 滚动容器，直接截只能拿到可视区。所以要临时把容器
//     展开成自然高度，截完再还原，否则导出的是「屏幕上看得到的那一屏」。
//   - 超长内容会产生巨大的位图，按像素上限自动降倍率，避免内存爆掉。

import { toPng, getFontEmbedCSS } from 'html-to-image';
import { save, open } from '@tauri-apps/plugin-dialog';
import { call } from '@/ui/api';
import { logInfo } from '@/core/log';

/** 单张图的目标宽度（逻辑像素，V1 也是 1000） */
const TARGET_WIDTH = 1000;
/** 单张图的像素上限，超过就降倍率，避免几十 MB 的位图 */
const MAX_PIXELS = 40_000_000;
/**
 * 截失败时往下砍的粒度：太高的页面会把 SVG data URL 撑过浏览器上限，
 * 砍到这么矮还失败就认命（把原始错误抛出去）。
 */
const MIN_PAGE_HEIGHT = 400;

/**
 * 把 html-to-image 抛出来的东西变成一句人话。
 *
 * 它内部是 `img.onerror = reject` —— 抛出来的是 **Event**，
 * 直接 String(e) 只有 "[object Event]"，等于什么都没说（之前长截图失败
 * 提示里就只剩这六个字）。这里把事件类型/出错节点/图片地址捞出来。
 */
export function describeCaptureError(e: unknown): string {
  if (e instanceof Error) return e.message || e.name;
  if (typeof Event !== 'undefined' && e instanceof Event) {
    const t = e.target as { tagName?: string; src?: string } | null;
    const where = t?.tagName ? `（${t.tagName}）` : '';
    const src = typeof t?.src === 'string' && t.src
      ? ` ${t.src.slice(0, 60)}${t.src.length > 60 ? '…' : ''}`
      : '';
    return `渲染图加载失败：${e.type}${where}${src}`;
  }
  if (e && typeof e === 'object' && 'message' in e) {
    return String((e as { message: unknown }).message);
  }
  return String(e);
}

export interface LongShotOptions {
  /** 背景色，导出图不能是透明底 */
  background: string;
  /** 单页最大高度（CSS 像素）；0 表示不分页 */
  pageHeight?: number;
}

/**
 * asset 协议 URL → 本地绝对路径。
 *
 * Tauri 的 convertFileSrc 在 Windows 上是
 * `http://asset.localhost/<encodeURIComponent(整条路径)>`（也可能是 asset:// 形式）。
 */
export function assetUrlToPath(src: string): string | null {
  const m = /^(?:https?:\/\/asset\.localhost\/|asset:\/\/localhost\/)(.+)$/i.exec(src.trim());
  if (!m) return null;
  const raw = m[1] ?? '';
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

/** 把一个 src 转成 data URL；转不了返回 null（保持原样，让 html-to-image 自己试） */
async function srcToDataUrl(src: string): Promise<string | null> {
  const localPath = assetUrlToPath(src);
  if (localPath) {
    // 走 Rust 读文件，不碰网络栈：asset 协议在这台机器的 WebView2 上靠不住
    try {
      const url = await call<string>('read_image_b64', { path: localPath });
      return url.startsWith('data:') ? url : null;
    } catch {
      return null;
    }
  }
  if (/^(blob:|https?:)/i.test(src)) {
    try {
      const res = await fetch(src);
      if (!res.ok) return null;
      const blob = await res.blob();
      return await new Promise<string>((resolve, reject) => {
        const fr = new FileReader();
        fr.onerror = () => reject(new Error('blob 读取失败'));
        fr.onload = () => resolve(String(fr.result));
        fr.readAsDataURL(blob);
      });
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * 截图前把消息区里 `<img>` 的 src 就地换成 data URL，返回还原函数。
 *
 * 为什么必须自己来：html-to-image 只用 `fetch()` 去抓非 data: 的图片，
 * 抓不到就静默换成空串 → 克隆出来的 `<img src="">` 就是一块空白
 * （它还只记 console.warn，页面上什么提示都没有）。
 * 聊天里的**生成图**是 `convertFileSrc()` 出来的 asset URL —— 正好走这条死路，
 * 所以长截图里图片全是空白。换成 data URL 后 html-to-image 直接跳过抓取、原样带进 SVG。
 */
async function inlineImages(root: HTMLElement): Promise<{ restore: () => void; summary: string }> {
  const imgs = Array.from(root.querySelectorAll('img'));
  const restore: Array<() => void> = [];
  let data = 0;
  let asset = 0;
  let other = 0;
  let converted = 0;
  let failed = 0;

  // 一次转换完（长对话可能有几十张图，逐张 await 太慢），再统一替换
  const pending = imgs.map((img) => ({ img, src: img.getAttribute('src') ?? '' }));
  const convertedList = await Promise.all(
    pending.map(async (p) => {
      if (!p.src || p.src.startsWith('data:')) return null;
      return srcToDataUrl(p.src);
    }),
  );
  pending.forEach((p, i) => {
    if (!p.src) return;
    if (p.src.startsWith('data:')) {
      data += 1;
      return;
    }
    if (assetUrlToPath(p.src)) asset += 1;
    else other += 1;
    const dataUrl = convertedList[i];
    if (!dataUrl) {
      failed += 1;
      return;
    }
    p.img.setAttribute('src', dataUrl);
    converted += 1;
    const src = p.src;
    restore.push(() => p.img.setAttribute('src', src));
  });

  const summary =
    `图片 ${imgs.length} 张：data ${data}，asset ${asset}，其它 ${other}，` +
    `已转 data ${converted}，失败 ${failed}`;
  return { restore: () => restore.forEach((f) => f()), summary };
}

/**
 * 图片太大时按最大边缩一下。
 *
 * 为什么需要：整页会被序列化成一条 `data:image/svg+xml,...` URL，图片的 base64
 * 也在里面。图一多/一大会顶过 Chromium 的 URL 上限，导致整张渲染图加载失败
 * （上面砍页高的重试对"单张图本身很大"没用，砍高度也少不了它的 base64）。
 * 缩到 1100px 对长截图完全够看，URL 却小一个数量级。
 */
async function shrinkImages(root: HTMLElement, maxSide = 1100): Promise<() => void> {
  const restore: Array<() => void> = [];
  const imgs = Array.from(root.querySelectorAll('img'));
  await Promise.all(
    imgs.map(async (img) => {
      const src = img.getAttribute('src') ?? '';
      if (!src.startsWith('data:')) return;
      try {
        const im = new Image();
        im.src = src;
        await im.decode();
        const w = im.naturalWidth || 0;
        const h = im.naturalHeight || 0;
        if (w <= 0 || h <= 0) return;
        const scale = Math.min(1, maxSide / Math.max(w, h));
        if (scale >= 1 && src.length < 400_000) return; // 已经够小，不动
        const c = document.createElement('canvas');
        c.width = Math.max(1, Math.round(w * scale));
        c.height = Math.max(1, Math.round(h * scale));
        const ctx = c.getContext('2d');
        if (!ctx) return;
        ctx.drawImage(im, 0, 0, c.width, c.height);
        const next = c.toDataURL('image/png');
        if (next.length >= src.length) return; // 缩了反而更长就别缩
        img.setAttribute('src', next);
        restore.push(() => img.setAttribute('src', src));
      } catch {
        // 缩不了就算了，让上层按原来的错误抛出去
      }
    }),
  );
  return () => restore.forEach((f) => f());
}

/** 把滚动容器临时展开成完整高度，执行 fn 后还原 */
async function withExpanded<T>(
  el: HTMLElement,
  fn: (fullHeight: number) => Promise<T>,
): Promise<T> {
  const prev = {
    height: el.style.height,
    maxHeight: el.style.maxHeight,
    overflow: el.style.overflow,
    overflowY: el.style.overflowY,
  };

  // 展开：让容器按内容自然撑开
  el.style.height = 'auto';
  el.style.maxHeight = 'none';
  el.style.overflow = 'visible';
  el.style.overflowY = 'visible';

  // 等一帧，让布局生效
  await new Promise((r) => requestAnimationFrame(() => r(null)));

  const fullHeight = el.scrollHeight;

  try {
    return await fn(fullHeight);
  } finally {
    el.style.height = prev.height;
    el.style.maxHeight = prev.maxHeight;
    el.style.overflow = prev.overflow;
    el.style.overflowY = prev.overflowY;
  }
}

/** 根据宽高算出安全倍率 */
function safePixelRatio(width: number, height: number): number {
  const base = Math.min(2, Math.max(1, window.devicePixelRatio || 1));
  const pixels = width * height * base * base;
  if (pixels <= MAX_PIXELS) return base;
  // 按面积开方缩放
  const scaled = base * Math.sqrt(MAX_PIXELS / pixels);
  return Math.max(0.5, Number(scaled.toFixed(2)));
}

/**
 * 渲染一片（[top, top+h) 这一段）。
 *
 * 两处防坑：
 *   - 字体只嵌一次 woff2（fontEmbedCSS 由调用方传进来）。
 *     把文档里所有 @font-face 的全部格式都嵌进去，光字体 base64 就上百万字符 ——
 *     拼进 SVG data URL 后超过 Chromium 的 URL 上限（约 2MB），
 *     于是 `createImage(svg)` 加载失败，抛出来的就是一个 Event（"[object Event]"）。
 *     超长聊天正是最容易踩到这条线的：内容越多越容易越线。
 *   - 单张图片挂了不该让整次导出失败（onImageErrorHandler 兜住），留空位继续。
 */
async function renderPage(
  el: HTMLElement,
  o: {
    width: number;
    height: number;
    top: number;
    bg: string;
    fontEmbedCSS: string;
  },
): Promise<string> {
  const ratio = safePixelRatio(o.width, o.height);
  const base = {
    // html-to-image 的选项叫 backgroundColor；写 background 会被静默忽略，
    // 导出的 PNG 就是透明底。这个坑踩过一次。
    backgroundColor: o.bg,
    width: o.width,
    height: o.height,
    pixelRatio: ratio,
    // 把内部滚动条与选中态排除掉；分页时整段内容按 -top 往上挪，露出要截的那一段
    style:
      o.top === 0
        ? ({ overflow: 'visible' } as const)
        : ({ overflow: 'visible', transform: `translateY(-${o.top}px)` } as const),
    preferredFontFormat: 'woff2' as const,
    ...(o.fontEmbedCSS ? { fontEmbedCSS: o.fontEmbedCSS } : { skipFonts: true }),
    onImageErrorHandler: () => undefined,
  };
  try {
    return await toPng(el, base);
  } catch (err) {
    // 最后的退路：去掉字体嵌入再来一次（字体会回退到系统字体，但图能出来）
    if (o.fontEmbedCSS) {
      return await toPng(el, { ...base, skipFonts: true, fontEmbedCSS: undefined });
    }
    throw err;
  }
}

/**
 * 截取整个消息区。
 * 返回 PNG dataURL 列表：内容不长只有一张；超过 pageHeight 会切成多张。
 */
export async function captureConversation(
  el: HTMLElement,
  opts: LongShotOptions,
): Promise<string[]> {
  // 透明底在大多数看图工具里就是一片棋盘格，必须给个实色
  const bg = (opts.background || '').trim() || '#ffffff';

  return withExpanded(el, async (fullHeight) => {
    const width = Math.min(TARGET_WIDTH, el.scrollWidth || TARGET_WIDTH);

    // 字体只嵌一次（woff2），每一页复用 —— 既省时间也省数据 URL 的长度
    let fontEmbedCSS = '';
    try {
      fontEmbedCSS = await getFontEmbedCSS(el, { preferredFontFormat: 'woff2' });
    } catch {
      fontEmbedCSS = ''; // 嵌不了字体就不嵌，别让它把整次导出带崩
    }

    const page = opts.pageHeight ?? 0;
    const shots: string[] = [];
    // 图片先自己转 data URL（生成图是 asset URL，html-to-image 抓不到会变空白）
    const { restore, summary } = await inlineImages(el);
    logInfo('longshot', summary);
    let restoreShrink: (() => void) | null = null;
    let shrunk = false;
    try {
      let top = 0;
      while (top < fullHeight) {
        let h = page > 0 ? Math.min(page, fullHeight - top) : fullHeight;
        for (;;) {
          try {
            shots.push(
              await renderPage(el, { width, height: h, top, bg, fontEmbedCSS }),
            );
            top += h;
            break;
          } catch (err) {
            // 太高的页面 → SVG data URL 超限 → 图加载失败。砍半再来，直到能截出来。
            if (h > MIN_PAGE_HEIGHT) {
              h = Math.max(MIN_PAGE_HEIGHT, Math.floor(h / 2));
              continue;
            }
            // 已经切到最矮还失败：多半是单张图太大把 data URL 顶爆了 → 缩图再试一次
            if (!shrunk) {
              shrunk = true;
              restoreShrink = await shrinkImages(el);
              logInfo('longshot', '页面切到最矮仍失败，已缩小图片重试');
              continue;
            }
            throw err;
          }
        }
      }
      return shots;
    } finally {
      restoreShrink?.();
      restore();
    }
  });
}

/**
 * 保存一张图片：弹系统的「另存为」，用户自己选目录和文件名。
 *
 * 之前用的是 <a download>，在 WebView2 里要么静默落到默认下载目录、
 * 要么什么都没发生 —— 用户根本没机会决定存哪儿。改成原生保存框。
 *
 * 返回最终路径；用户取消时返回 null（不当成错误）。
 */
export async function saveImageAs(
  dataUrl: string,
  suggestedName: string,
  ext = 'png',
): Promise<string | null> {
  const target = await save({
    defaultPath: suggestedName,
    filters: [{ name: ext.toUpperCase(), extensions: [ext] }],
  });
  if (!target) return null;
  await call<number>('save_base64_file', { data: dataUrl, outPath: target });
  return target;
}

/**
 * 保存多张长截图。
 *
 * 只有一张时走「另存为」；多张时让用户选一个目录，文件名自动编号 ——
 * 否则要连续点 N 次保存框，很难用。
 */
export async function saveImages(
  dataUrls: string[],
  baseName: string,
  ext = 'png',
): Promise<string[]> {
  if (dataUrls.length === 0) return [];

  if (dataUrls.length === 1) {
    const one = await saveImageAs(dataUrls[0]!, `${baseName}.${ext}`, ext);
    return one ? [one] : [];
  }

  const dir = await open({ directory: true, multiple: false });
  if (typeof dir !== 'string') return [];

  const out: string[] = [];
  for (let i = 0; i < dataUrls.length; i++) {
    const sep = dir.includes('\\') ? '\\' : '/';
    const path = `${dir}${sep}${baseName}-${i + 1}.${ext}`;
    await call<number>('save_base64_file', { data: dataUrls[i]!, outPath: path });
    out.push(path);
  }
  return out;
}
