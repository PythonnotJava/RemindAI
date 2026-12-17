// 区域截图：选区 + 标注 + 保存。
//
// 流程：Rust 抓全屏 → 全屏 overlay 展示 → 拖选区域 → 在选区内标注 → 保存 PNG
//
// 标注用 Canvas 2D：画笔、矩形、椭圆、箭头、文字，配 8 色板与粗细。
// 撤销/重做用「快照栈」，每完成一笔压一张 ImageData，简单但可靠。

import { useCallback, useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { save } from '@tauri-apps/plugin-dialog';
import {
  X,
  Undo2,
  Redo2,
  Trash2,
  Download,
  Square,
  Circle,
  ArrowRight,
  Type,
  Pencil,
  Grid2x2,
} from 'lucide-react';
import { useT } from '@/ui/i18n';

import { t as i18nT } from '@/core/i18n';
interface Env<T> {
  ok: boolean;
  data: T | null;
  error: string | null;
}

async function call<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  const res = await invoke<Env<T>>(cmd, args);
  if (!res.ok) throw new Error(res.error ?? i18nT('app.cmdFailed', { cmd }));
  return res.data as T;
}

interface ScreenCapture {
  png_base64: string;
  width: number;
  height: number;
  scale_factor: number;
}

type Tool = 'select' | 'pen' | 'rect' | 'ellipse' | 'arrow' | 'text' | 'mosaic';

interface MonitorInfo {
  index: number;
  name: string;
  width: number;
  height: number;
  x: number;
  y: number;
  scale_factor: number;
  is_primary: boolean;
}

const PALETTE = ['#f85149', '#d29922', '#3fb950', '#58a6ff', '#8b7cf6', '#ffffff', '#000000', '#ff8c42'];

export interface ScreenshotEditorProps {
  onClose: () => void;
  onSaved?: (path: string) => void;
}

export function ScreenshotEditor({ onClose, onSaved }: ScreenshotEditorProps) {
  const t = useT();
  const [shot, setShot] = useState<ScreenCapture | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [monitors, setMonitors] = useState<MonitorInfo[]>([]);
  const [monitorIndex, setMonitorIndex] = useState<number | null>(null);

  // 选区（用物理像素坐标，避免高分屏下错位）
  const [sel, setSel] = useState<{ x: number; y: number; w: number; h: number } | null>(null);
  const [dragging, setDragging] = useState(false);
  const dragStart = useRef<{ x: number; y: number } | null>(null);

  const [tool, setTool] = useState<Tool>('pen');
  const [color, setColor] = useState(PALETTE[0]!);
  const [width, setWidth] = useState(3);

  const canvasRef = useRef<HTMLCanvasElement>(null);
  const bgRef = useRef<HTMLImageElement | null>(null);
  const [undoStack, setUndoStack] = useState<ImageData[]>([]);
  const [redoStack, setRedoStack] = useState<ImageData[]>([]);
  const drawing = useRef<{ x: number; y: number } | null>(null);
  const [textPrompt, setTextPrompt] = useState<{ x: number; y: number } | null>(null);
  const [textValue, setTextValue] = useState('');

  // 抓屏
  const loadShot = useCallback(async (index: number | null) => {
    try {
      setSel(null);
      setErr(null);
      const cap = await call<ScreenCapture>('screenshot_capture', {
        monitorIndex: index,
      });
      setShot(cap);
      const img = new Image();
      img.onload = () => {
        bgRef.current = img;
      };
      img.src = `data:image/png;base64,${cap.png_base64}`;
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    }
  }, []);

  useEffect(() => {
    void (async () => {
      // 先列显示器：多屏时让用户选一个，单屏直接抓
      try {
        const list = await call<MonitorInfo[]>('screenshot_monitors');
        setMonitors(list);
        const primary = list.find((m) => m.is_primary) ?? list[0];
        const idx = primary ? primary.index : null;
        setMonitorIndex(idx);
        await loadShot(idx);
      } catch {
        // 列不出来就退化为抓默认屏
        await loadShot(null);
      }
    })();
  }, [loadShot]);

  // 显示坐标 → 物理像素坐标
  const toPhysical = useCallback(
    (clientX: number, clientY: number) => {
      if (!shot) return { x: 0, y: 0 };
      const sx = shot.width / window.innerWidth;
      const sy = shot.height / window.innerHeight;
      return { x: Math.round(clientX * sx), y: Math.round(clientY * sy) };
    },
    [shot],
  );

  // 选区画到 canvas
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !sel || !bgRef.current) return;
    canvas.width = sel.w;
    canvas.height = sel.h;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.drawImage(
      bgRef.current,
      sel.x,
      sel.y,
      sel.w,
      sel.h,
      0,
      0,
      sel.w,
      sel.h,
    );
    setUndoStack([ctx.getImageData(0, 0, sel.w, sel.h)]);
    setRedoStack([]);
  }, [sel]);

  const pushUndo = () => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext('2d');
    if (!canvas || !ctx) return;
    setUndoStack((s) => [...s, ctx.getImageData(0, 0, canvas.width, canvas.height)]);
    setRedoStack([]);
  };

  const undo = () => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext('2d');
    if (!canvas || !ctx || undoStack.length <= 1) return;
    const last = undoStack[undoStack.length - 1]!;
    setRedoStack((s) => [...s, last]);
    const next = undoStack.slice(0, -1);
    setUndoStack(next);
    const top = next[next.length - 1];
    if (top) ctx.putImageData(top, 0, 0);
  };

  const redo = () => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext('2d');
    if (!canvas || !ctx || redoStack.length === 0) return;
    const item = redoStack[redoStack.length - 1]!;
    setRedoStack((s) => s.slice(0, -1));
    setUndoStack((s) => [...s, item]);
    ctx.putImageData(item, 0, 0);
  };

  const clearAll = () => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext('2d');
    if (!canvas || !ctx || !sel || !bgRef.current) return;
    ctx.drawImage(bgRef.current, sel.x, sel.y, sel.w, sel.h, 0, 0, sel.w, sel.h);
    setUndoStack([ctx.getImageData(0, 0, sel.w, sel.h)]);
    setRedoStack([]);
  };

  // ── 选区拖拽 ──
  const onOverlayDown = (e: React.PointerEvent) => {
    if (!shot || sel) return;
    const p = toPhysical(e.clientX, e.clientY);
    dragStart.current = p;
    setDragging(true);
    (e.target as HTMLElement).setPointerCapture(e.pointerId);
  };

  const onOverlayMove = (e: React.PointerEvent) => {
    if (!dragging || !dragStart.current) return;
    const p = toPhysical(e.clientX, e.clientY);
    const s = dragStart.current;
    const w = Math.abs(p.x - s.x);
    const h = Math.abs(p.y - s.y);

    // 阈值以内不建选区。
    //
    // 之前是先建后清：鼠标动 1px 就 setSel({w:1,h:1})，等到 pointerup
    // 才判「太小」清掉。中间那一帧下游已经拿 0×0 去开画布、
    // ctx.drawImage 画 0 尺寸 —— 表现出来就是单击一下整屏变白。
    if (w < 8 || h < 8) {
      if (sel) setSel(null);
      return;
    }

    setSel({
      x: Math.min(s.x, p.x),
      y: Math.min(s.y, p.y),
      w,
      h,
    });
  };

  const onOverlayUp = () => {
    setDragging(false);
    dragStart.current = null;
    // 太小当成误触
    if (sel && (sel.w < 8 || sel.h < 8)) setSel(null);
  };

  // ── 标注绘制 ──
  const canvasPoint = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const scaleX = e.currentTarget.width / rect.width;
    const scaleY = e.currentTarget.height / rect.height;
    return {
      x: (e.clientX - rect.left) * scaleX,
      y: (e.clientY - rect.top) * scaleY,
    };
  };

  const onCanvasDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const ctx = canvasRef.current?.getContext('2d');
    if (!ctx) return;
    const p = canvasPoint(e);

    if (tool === 'text') {
      setTextPrompt(p);
      setTextValue('');
      return;
    }

    pushUndo();
    drawing.current = p;
    ctx.strokeStyle = color;
    ctx.fillStyle = color;
    ctx.lineWidth = width;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';

    if (tool === 'pen') {
      ctx.beginPath();
      ctx.moveTo(p.x, p.y);
    }
  };

  const onCanvasMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!drawing.current) return;
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext('2d');
    if (!canvas || !ctx) return;
    const p = canvasPoint(e);
    const start = drawing.current;

    if (tool === 'pen') {
      ctx.lineTo(p.x, p.y);
      ctx.stroke();
      return;
    }

    // 形状类：先把上一张快照贴回来再画，避免拖拽时叠影
    const snapshot = undoStack[undoStack.length - 1];
    if (snapshot) ctx.putImageData(snapshot, 0, 0);

    ctx.strokeStyle = color;
    ctx.fillStyle = color;
    ctx.lineWidth = width;

    if (tool === 'rect') {
      ctx.strokeRect(start.x, start.y, p.x - start.x, p.y - start.y);
    } else if (tool === 'ellipse') {
      const cx = (start.x + p.x) / 2;
      const cy = (start.y + p.y) / 2;
      const rx = Math.abs(p.x - start.x) / 2;
      const ry = Math.abs(p.y - start.y) / 2;
      ctx.beginPath();
      ctx.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2);
      ctx.stroke();
    } else if (tool === 'arrow') {
      drawArrow(ctx, start, p, width);
    } else if (tool === 'mosaic') {
      const x = Math.min(start.x, p.x);
      const y = Math.min(start.y, p.y);
      const w = Math.abs(p.x - start.x);
      const h = Math.abs(p.y - start.y);
      if (w > 2 && h > 2) {
        // 马赛克块随笔画粗细变化：细笔更细的格子
        applyMosaic(ctx, x, y, w, h, Math.max(4, width * 3));
      }
    }
  };

  const onCanvasUp = () => {
    drawing.current = null;
  };

  const commitText = () => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext('2d');
    if (!canvas || !ctx || !textPrompt) return;
    if (textValue.trim()) {
      pushUndo();
      ctx.fillStyle = color;
      ctx.font = `${Math.max(14, width * 5)}px "Noto Sans SC", system-ui, sans-serif`;
      ctx.fillText(textValue, textPrompt.x, textPrompt.y);
    }
    setTextPrompt(null);
    setTextValue('');
  };

  // 保存
  const doSave = async () => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    try {
      const dataUrl = canvas.toDataURL('image/png');
      const b64 = dataUrl.split(',')[1] ?? '';
      const target = await save({
        defaultPath: `screenshot-${Date.now()}.png`,
        filters: [{ name: 'PNG', extensions: ['png'] }],
      });
      if (!target) return;
      await call<number>('screenshot_save', { pngBase64: b64, outPath: target });
      onSaved?.(target);
      onClose();
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    }
  };

  if (err) {
    return (
      <div className="modal-mask" onClick={onClose}>
        <div className="modal" onClick={(e) => e.stopPropagation()}>
          <h3>{t('shot.failed')}</h3>
          <div className="modal-desc">{err}</div>
          <div className="modal-actions">
            <button onClick={onClose}>{t('common.close')}</button>
          </div>
        </div>
      </div>
    );
  }

  if (!shot) {
    return <div className="loading">{t('common.loading')}</div>;
  }

  const TOOLS: Array<{ id: Tool; icon: typeof Pencil; label: string }> = [
    { id: 'pen', icon: Pencil, label: t('shot.pen') },
    { id: 'rect', icon: Square, label: t('shot.rect') },
    { id: 'ellipse', icon: Circle, label: t('shot.ellipse') },
    { id: 'arrow', icon: ArrowRight, label: t('shot.arrow') },
    { id: 'text', icon: Type, label: t('shot.text') },
    { id: 'mosaic', icon: Grid2x2, label: t('shot.mosaic') },
  ];

  return (
    <div
      style={{ position: 'fixed', inset: 0, zIndex: 2000, background: '#000' }}
      onPointerDown={onOverlayDown}
      onPointerMove={onOverlayMove}
      onPointerUp={onOverlayUp}
    >
      {/* 背景：未选区时显示整屏截图，选区后变暗 */}
      <img
        src={`data:image/png;base64,${shot.png_base64}`}
        alt=""
        style={{
          position: 'absolute',
          inset: 0,
          width: '100%',
          height: '100%',
          objectFit: 'fill',
          opacity: sel ? 0.35 : 1,
          pointerEvents: 'none',
          userSelect: 'none',
        }}
      />

      {/* 多显示器切换：只在有多个屏时出现 */}
      {monitors.length > 1 && !sel && (
        <div
          onPointerDown={(e) => e.stopPropagation()}
          style={{
            position: 'absolute',
            top: 20,
            left: '50%',
            transform: 'translateX(-50%)',
            display: 'flex',
            gap: 6,
            background: 'var(--bg-elev)',
            border: '1px solid var(--border)',
            borderRadius: 10,
            padding: 6,
            zIndex: 2010,
          }}
        >
          <span style={{ fontSize: 12, color: 'var(--text-faint)', alignSelf: 'center', padding: '0 6px' }}>
            {t('shot.monitor')}
          </span>
          {monitors.map((m) => (
            <button
              key={m.index}
              className={monitorIndex === m.index ? 'primary' : 'ghost'}
              style={{ padding: '4px 10px', fontSize: 12 }}
              onClick={() => {
                setMonitorIndex(m.index);
                void loadShot(m.index);
              }}
              title={`${m.width}×${m.height}`}
            >
              {m.is_primary ? `${m.name} ★` : m.name}
            </button>
          ))}
        </div>
      )}

      {/* 选区提示 */}
      {!sel && (
        <div
          style={{
            position: 'absolute',
            top: '50%',
            left: '50%',
            transform: 'translate(-50%,-50%)',
            color: '#fff',
            fontSize: 15,
            background: 'rgba(0,0,0,0.6)',
            padding: '10px 18px',
            borderRadius: 8,
            pointerEvents: 'none',
          }}
        >
          {t('shot.selectHint')}
        </div>
      )}

      {/* 选区边框 */}
      {sel && (
        <div
          style={{
            position: 'absolute',
            left: `${(sel.x / shot.width) * 100}%`,
            top: `${(sel.y / shot.height) * 100}%`,
            width: `${(sel.w / shot.width) * 100}%`,
            height: `${(sel.h / shot.height) * 100}%`,
            border: '2px solid var(--accent)',
            boxShadow: '0 0 0 9999px rgba(0,0,0,0.55)',
            pointerEvents: 'none',
          }}
        />
      )}

      {/* 标注画布：盖在选区上 */}
      {sel && (
        <canvas
          ref={canvasRef}
          onPointerDown={onCanvasDown}
          onPointerMove={onCanvasMove}
          onPointerUp={onCanvasUp}
          style={{
            position: 'absolute',
            left: `${(sel.x / shot.width) * 100}%`,
            top: `${(sel.y / shot.height) * 100}%`,
            width: `${(sel.w / shot.width) * 100}%`,
            height: `${(sel.h / shot.height) * 100}%`,
            cursor: 'crosshair',
          }}
        />
      )}

      {/* 工具栏 */}
      {sel && (
        <div
          onPointerDown={(e) => e.stopPropagation()}
          style={{
            position: 'absolute',
            bottom: 24,
            left: '50%',
            transform: 'translateX(-50%)',
            display: 'flex',
            alignItems: 'center',
            gap: 6,
            background: 'var(--bg-elev)',
            border: '1px solid var(--border)',
            borderRadius: 10,
            padding: '8px 10px',
            boxShadow: '0 10px 30px rgba(0,0,0,0.5)',
          }}
        >
          {TOOLS.map((item) => {
            const Icon = item.icon;
            return (
              <button
                key={item.id}
                className={tool === item.id ? 'primary' : 'ghost'}
                title={item.label}
                onClick={() => setTool(item.id)}
                style={{ padding: '5px 8px' }}
              >
                <Icon size={14} />
              </button>
            );
          })}

          <div style={{ width: 1, height: 22, background: 'var(--border)', margin: '0 4px' }} />

          {PALETTE.map((c) => (
            <button
              key={c}
              onClick={() => setColor(c)}
              title={c}
              style={{
                width: 18,
                height: 18,
                borderRadius: '50%',
                background: c,
                border: color === c ? '2px solid var(--accent)' : '1px solid var(--border)',
                padding: 0,
              }}
            />
          ))}

          <div style={{ width: 1, height: 22, background: 'var(--border)', margin: '0 4px' }} />

          <input
            type="range"
            min={1}
            max={12}
            value={width}
            onChange={(e) => setWidth(Number(e.target.value))}
            style={{ width: 70 }}
            title={t('shot.width')}
          />

          <div style={{ width: 1, height: 22, background: 'var(--border)', margin: '0 4px' }} />

          <button className="ghost" onClick={undo} disabled={undoStack.length <= 1} title={t('shot.undo')}>
            <Undo2 size={14} />
          </button>
          <button className="ghost" onClick={redo} disabled={redoStack.length === 0} title={t('shot.redo')}>
            <Redo2 size={14} />
          </button>
          <button className="ghost" onClick={clearAll} title={t('shot.clear')}>
            <Trash2 size={14} />
          </button>

          <button className="primary" onClick={() => void doSave()} title={t('shot.save')}>
            <Download size={14} style={{ verticalAlign: -2, marginRight: 4 }} />
            {t('shot.save')}
          </button>
          <button className="ghost" onClick={onClose} title={t('common.close')}>
            <X size={14} />
          </button>
        </div>
      )}

      {/* 文本输入 */}
      {textPrompt && (
        <div
          onPointerDown={(e) => e.stopPropagation()}
          style={{
            position: 'absolute',
            left: `${((sel!.x + textPrompt.x) / shot.width) * 100}%`,
            top: `${((sel!.y + textPrompt.y) / shot.height) * 100}%`,
            background: 'var(--bg-elev)',
            border: '1px solid var(--border)',
            borderRadius: 8,
            padding: 8,
            display: 'flex',
            gap: 6,
            zIndex: 2010,
          }}
        >
          <input
            autoFocus
            value={textValue}
            onChange={(e) => setTextValue(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') commitText();
              if (e.key === 'Escape') setTextPrompt(null);
            }}
            placeholder={t('shot.textHint')}
            style={{ width: 180 }}
          />
          <button className="primary" onClick={commitText}>
            {t('common.confirm')}
          </button>
        </div>
      )}
    </div>
  );
}

function drawArrow(
  ctx: CanvasRenderingContext2D,
  from: { x: number; y: number },
  to: { x: number; y: number },
  lineWidth: number,
) {
  const headLen = Math.max(10, lineWidth * 4);
  const angle = Math.atan2(to.y - from.y, to.x - from.x);

  ctx.beginPath();
  ctx.moveTo(from.x, from.y);
  ctx.lineTo(to.x, to.y);
  ctx.stroke();

  ctx.beginPath();
  ctx.moveTo(to.x, to.y);
  ctx.lineTo(
    to.x - headLen * Math.cos(angle - Math.PI / 7),
    to.y - headLen * Math.sin(angle - Math.PI / 7),
  );
  ctx.lineTo(
    to.x - headLen * Math.cos(angle + Math.PI / 7),
    to.y - headLen * Math.sin(angle + Math.PI / 7),
  );
  ctx.closePath();
  ctx.fill();
}

/**
 * 马赛克：把区域缩小再放大回去，得到像素化效果。
 *
 * 关掉 imageSmoothingEnabled 是关键——否则放大时浏览器会做双线性插值，
 * 出来的是模糊而不是马赛克。
 */
function applyMosaic(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  blockSize: number,
) {
  const sw = Math.max(1, Math.round(w / blockSize));
  const sh = Math.max(1, Math.round(h / blockSize));

  const off = document.createElement('canvas');
  off.width = sw;
  off.height = sh;
  const octx = off.getContext('2d');
  if (!octx) return;

  octx.drawImage(ctx.canvas, x, y, w, h, 0, 0, sw, sh);

  const prevSmoothing = ctx.imageSmoothingEnabled;
  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(off, 0, 0, sw, sh, x, y, w, h);
  ctx.imageSmoothingEnabled = prevSmoothing;
}
