// 本地图片渲染。
//
// 不能直接用 asset 协议：这台机器的 WebView2 加载 `http://asset.localhost`
// 一律失败（fetch / 自定义协议 / 本地端口全都失败，是同一个环境问题）。
// 所以图片交给 Rust 读成 data URL —— 不经过网络栈，稳定可显示。

import { useT } from '@/ui/i18n';
import { useEffect, useState } from 'react';
import { call } from '@/ui/api';

/** 已读过的图片缓存：同一张图在长对话里可能出现多次 */
const cache = new Map<string, string>();
const CACHE_LIMIT = 80;

export interface LocalImageProps {
  /** 绝对路径（调用方负责把相对路径解析好） */
  path: string;
  alt?: string;
  /** 打开大图查看器 */
  onOpen: (dataUrl: string) => void;
  /** 右键：另存为 / 系统打开 */
  onContextMenu: (e: React.MouseEvent) => void;
  onBroken: (msg: string) => void;
}

export function LocalImage({ path, alt, onOpen, onContextMenu, onBroken }: LocalImageProps) {
  const t = useT();
  const [src, setSrc] = useState<string | null>(() => cache.get(path) ?? null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    const hit = cache.get(path);
    if (hit) {
      setSrc(hit);
      return;
    }
    setSrc(null);
    setError(null);

    call<string>('read_image_b64', { path })
      .then((url) => {
        if (!alive) return;
        if (cache.size >= CACHE_LIMIT) {
          const oldest = cache.keys().next().value;
          if (oldest) cache.delete(oldest);
        }
        cache.set(path, url);
        setSrc(url);
      })
      .catch((e) => {
        if (!alive) return;
        const msg = e instanceof Error ? e.message : String(e);
        setError(msg);
        onBroken(msg);
      });

    return () => {
      alive = false;
    };
  }, [path, onBroken]);

  if (error) {
    return (
      <span className="md-img-broken" title={`${error}\n${path}`}>
        {t('md.imageFailed')}
      </span>
    );
  }

  if (!src) {
    return <span className="md-img-loading">{t('md.imageLoading')}</span>;
  }

  return (
    <img
      className="md-img"
      src={src}
      alt={alt ?? ''}
      decoding="async"
      onClick={() => onOpen(src)}
      onContextMenu={onContextMenu}
      title={alt ?? path}
    />
  );
}
