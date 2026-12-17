// 思考过程块。
//
// 借鉴 Fiveyu 的做法（src/packages/ui/src/chat/ThinkingBlock.tsx）：
//   · 思考中 —— 只看一行「正在想什么」，实时滚动，不把全文倒出来
//   · 结束后 —— 收成一行摘要，按需展开全文
//
// 之前这里是直接把累积的推理文本全渲染出来，长任务会把屏幕刷满。

import { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown, ChevronRight, Loader2 } from 'lucide-react';
import { useT } from '@/ui/i18n';

export interface ThinkingBlockProps {
  text: string;
  /** 流式中：标题显示转圈 + 计时，正文跟一行实时摘要 */
  streaming?: boolean;
}

export function ThinkingBlock({ text, streaming }: ThinkingBlockProps) {
  const t = useT();
  const live = streaming === true;
  const [open, setOpen] = useState(false);
  const [elapsedMs, setElapsedMs] = useState(0);
  const startedAt = useRef<number | null>(null);
  const lastElapsed = useRef(0);

  useEffect(() => {
    if (!live) {
      startedAt.current = null;
      // 结束后保留最终耗时，归零会让「思考 8.4s」突然变「思考」
      setElapsedMs(lastElapsed.current);
      return;
    }
    if (startedAt.current === null) startedAt.current = Date.now();
    const timer = window.setInterval(() => {
      const ms = Date.now() - (startedAt.current ?? Date.now());
      lastElapsed.current = ms;
      setElapsedMs(ms);
    }, 200);
    return () => window.clearInterval(timer);
  }, [live]);

  const chars = text.length;

  // 思考中取尾部（当前在想什么），结束后取头部（结论）
  const summary = useMemo(() => {
    const flat = text.replace(/\s+/g, ' ').trim();
    if (!flat) return '';
    return live ? flat.slice(-140) : flat.slice(0, 140);
  }, [text, live]);

  const seconds = (elapsedMs / 1000).toFixed(1);

  return (
    <div className={`think-block${live ? ' is-live' : ''}`}>
      <button
        type="button"
        className="think-head"
        onClick={() => setOpen((v) => !v)}
        title={open ? t('chat.thinkCollapse') : t('chat.thinkExpand')}
        aria-expanded={open}
      >
        {live ? <Loader2 size={11} className="spin" /> : <span className="think-dot" />}
        <span className="think-label">
          {live ? t('chat.thinkingLive') : t('chat.thought')}
        </span>
        <span className="think-meta">
          {elapsedMs > 0 ? `${seconds}s · ` : ''}
          {t('chat.thinkChars', { n: chars })}
        </span>
        {open ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
      </button>

      {/* 思考中：不展开也能看到「在想什么」，跟上进度 */}
      {live && summary && !open && (
        <div className="think-live" aria-live="polite">
          …{summary}
        </div>
      )}

      {open && <div className="think-body">{text}</div>}
    </div>
  );
}
