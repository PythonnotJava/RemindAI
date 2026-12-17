// 图片查看器：点击图片放大，可缩放、平移、另存为、用默认程序打开。
//
// 之前只有「看一下 + 在浏览器打开」两个动作，存图和用本地程序打开都做不到。
// 这里统一成一个组件，Markdown 里的图片和对话里生成的图共用。

import { useCallback, useEffect, useRef, useState } from 'react';
import { save } from '@tauri-apps/plugin-dialog';
import { X, ZoomIn, ZoomOut, Download, ExternalLink } from 'lucide-react';
import { useT } from '@/ui/i18n';
import { call } from '@/ui/api';
import { openUrl } from '@tauri-apps/plugin-opener';

interface Props {
  /** 用于展示的 src（asset / data / http） */
  src: string;
  /** 本地磁盘路径；有它才能「另存为」和「用默认程序打开」 */
  path?: string;
  /** 另存为时的默认文件名 */
  fileName?: string;
  onClose: () => void;
}

const MIN_SCALE = 0.2;
const MAX_SCALE = 8;

export function ImageViewer({ src, path, fileName, onClose }: Props) {
  const t = useT();
  const [scale, setScale] = useState(1);
  const [offset, setOffset] = useState({ x: 0, y: 0 });
  const [err, setErr] = useState('');
  const dragging = useRef<{ x: number; y: number; ox: number; oy: number } | null>(null);

  const zoom = useCallback((factor: number) => {
    setScale((v) => {
      const next = Math.min(MAX_SCALE, Math.max(MIN_SCALE, v * factor));
      // 回到原始比例时把平移也复位，避免「放大了再缩回来位置歪了」
      if (next === 1) setOffset({ x: 0, y: 0 });
      return next;
    });
  }, []);

  // 滚轮缩放
  useEffect(() => {
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      zoom(e.deltaY < 0 ? 1.15 : 1 / 1.15);
    };
    window.addEventListener('wheel', onWheel, { passive: false });
    return () => window.removeEventListener('wheel', onWheel);
  }, [zoom]);

  // Esc 关闭
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
      if (e.key === '+' || e.key === '=') zoom(1.15);
      if (e.key === '-') zoom(1 / 1.15);
      if (e.key === '0') {
        setScale(1);
        setOffset({ x: 0, y: 0 });
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose, zoom]);

  const saveAs = async () => {
    setErr('');
    try {
      if (!path) {
        setErr(t('md.noLocalFile'));
        return;
      }
      const name = fileName || path.split(/[\\/]/).pop() || 'image.png';
      const dest = await save({ defaultPath: name });
      if (!dest) return;
      await call<number>('copy_file_to', { srcPath: path, destPath: dest });
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    }
  };

  const openWith = async () => {
    setErr('');
    try {
      if (path) {
        await call('open_path_external', { path });
      } else {
        await openUrl(src);
      }
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    }
  };

  return (
    <div className="modal-mask img-viewer-mask" onClick={onClose} style={{ zIndex: 1600 }}>
      <div className="img-viewer" onClick={(e) => e.stopPropagation()}>
        <div className="img-viewer-bar">
          <span className="img-viewer-scale">{Math.round(scale * 100)}%</span>
          <button className="ghost" onClick={() => zoom(1 / 1.15)} title={t('md.zoomOut')}>
            <ZoomOut size={14} />
          </button>
          <button
            className="ghost"
            onClick={() => {
              setScale(1);
              setOffset({ x: 0, y: 0 });
            }}
            title={t('md.zoomReset')}
          >
            1:1
          </button>
          <button className="ghost" onClick={() => zoom(1.15)} title={t('md.zoomIn')}>
            <ZoomIn size={14} />
          </button>
          <span className="img-viewer-gap" />
          <button className="ghost" onClick={() => void saveAs()} title={t('md.saveAs')}>
            <Download size={14} />
          </button>
          <button className="ghost" onClick={() => void openWith()} title={t('md.openExternal')}>
            <ExternalLink size={14} />
          </button>
          <button className="ghost" onClick={onClose} title={t('common.close')}>
            <X size={14} />
          </button>
        </div>

        {err && <div className="img-viewer-err">{err}</div>}

        <div
          className="img-viewer-stage"
          onPointerDown={(e) => {
            if (scale <= 1) return;
            dragging.current = { x: e.clientX, y: e.clientY, ox: offset.x, oy: offset.y };
            (e.target as HTMLElement).setPointerCapture(e.pointerId);
          }}
          onPointerMove={(e) => {
            const d = dragging.current;
            if (!d) return;
            setOffset({ x: d.ox + (e.clientX - d.x), y: d.oy + (e.clientY - d.y) });
          }}
          onPointerUp={() => {
            dragging.current = null;
          }}
          style={{ cursor: scale > 1 ? 'grab' : 'default' }}
        >
          <img
            src={src}
            alt=""
            draggable={false}
            style={{
              transform: `translate(${offset.x}px, ${offset.y}px) scale(${scale})`,
              transition: dragging.current ? 'none' : 'transform 0.12s',
            }}
          />
        </div>
      </div>
    </div>
  );
}
