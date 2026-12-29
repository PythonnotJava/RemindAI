// 一起聊天：galgame 式的全屏对话框。
//
// 布局要点（按需求定的）：
//   · 整个界面盖一层灰蒙的模态
//   · 宠物立绘站在最左（可一键切到最右）
//   · 底部一条**通栏**对话栏，高度约占 1/4
//
// 为什么不用居中的卡片：galgame 的分量在于「角色 + 横幅台词」，
// 卡片会把角色挤成一个小框里的贴图，感觉就没了。

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { X, Volume2, Send, History } from 'lucide-react';
import { speakWithEngine, stopTts } from '@/core/tts';
import { shouldSpeak } from '@/core/system';
import { petSystemPrompt } from '@/core/pet_prompt';
import { bufferedResponse } from '@/llm/buffered';
import { useApp } from '@/state/store';
import { useT } from '@/ui/i18n';
import type { ModelCard } from '@/core/types';

interface Line {
  role: 'user' | 'pet';
  text: string;
}

/** 只带最近这些条给模型，避免上下文无限增长 */
const CONTEXT_TURNS = 12;

/**
 * 把模型偶尔漏出来的轻量 Markdown 去掉。
 *
 * 提示词已经要求不要 Markdown，但它时不时还会吐 `**加粗**`，
 * 在 galgame 的台词框里看着很跳戏。
 */
function plainLine(text: string): string {
  return text
    .replace(/\*\*(.+?)\*\*/g, '$1')
    .replace(/__(.+?)__/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/^\s*[-*]\s+/gm, '· ');
}

function pickCard(): ModelCard | null {
  const st = useApp.getState();
  const id = st.settings.pet.modelCardId;
  if (id) {
    const own = st.modelCards.find((c) => c.id === id);
    if (own) return own;
  }
  return st.modelCards.find((c) => c.isDefault) ?? st.modelCards[0] ?? null;
}

export function PetChatModal({ onClose }: { onClose: () => void }) {
  const t = useT();
  const toast = useApp((s) => s.toast);
  const settings = useApp((s) => s.settings);

  const [lines, setLines] = useState<Line[]>([]);
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [showHistory, setShowHistory] = useState(false);

  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const logRef = useRef<HTMLDivElement | null>(null);

  /** 当前展示的宠物台词（最后一条 pet） */
  const current = useMemo(() => {
    for (let i = lines.length - 1; i >= 0; i--) {
      const l = lines[i]!;
      if (l.role === 'pet') return l.text;
    }
    return '';
  }, [lines]);

  const lastUser = useMemo(() => {
    for (let i = lines.length - 1; i >= 0; i--) {
      const l = lines[i]!;
      if (l.role === 'user') return l.text;
    }
    return '';
  }, [lines]);

  // 打开就把焦点给输入框，Esc 退出
  useEffect(() => {
    inputRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        stopTts();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  // 关掉时停止朗读，别让声音留在背后
  useEffect(() => () => stopTts(), []);

  useEffect(() => {
    if (showHistory && logRef.current) {
      logRef.current.scrollTop = logRef.current.scrollHeight;
    }
  }, [lines, showHistory]);

  /** 朗读一段：这里**不受字数上限约束**，用户点一下就完整念出来 */
  const speakNow = useCallback(
    (text: string) => {
      const body = text.trim();
      if (!body) return;
      const P = settings.pet;
      if (P.ttsEngine === 'none') {
        toast('info', t('petchat.ttsOff'));
        return;
      }
      // 点下去就得有反应：合成要一两秒，没有提示会让人以为按钮坏了
      toast('info', t('petchat.speaking'));
      void speakWithEngine(body).then((r) => {
        if (!r.ok) {
          toast('error', `${t('petchat.ttsFailed')}${r.error ?? ''}`);
        } else if (r.fellBackTo === 'system') {
          toast('info', t('petchat.ttsFallback'));
        }
      });
    },
    [settings.pet, t, toast],
  );

  /** 自动朗读：走原来的字数上限设置（自然对话不该每次都念长段） */
  const autoSpeak = useCallback(
    (text: string) => {
      const P = settings.pet;
      if (P.ttsEngine === 'none') return;
      if (!shouldSpeak(text, P.ttsMaxLength)) return;
      void speakWithEngine(text).then((r) => {
        if (!r.ok) toast('error', `${t('petchat.ttsFailed')}${r.error ?? ''}`);
      });
    },
    [settings.pet, t, toast],
  );

  const send = useCallback(async () => {
    const text = input.trim();
    if (!text || busy) return;

    const card = pickCard();
    if (!card) {
      toast('error', t('pet.noModelForAsk'));
      return;
    }

    const nextLines: Line[] = [...lines, { role: 'user', text }];
    setLines(nextLines);
    setInput('');
    setBusy(true);

    const ac = new AbortController();
    const timer = window.setTimeout(() => ac.abort(), 60_000);
    let reply = '';
    try {
      const history = nextLines.slice(-CONTEXT_TURNS).map((l) => ({
        role: (l.role === 'user' ? 'user' : 'assistant') as 'user' | 'assistant',
        content: l.text,
      }));

      for await (const ev of bufferedResponse({
        protocol: card.protocol,
        baseUrl: card.baseUrl,
        apiKey: card.apiKey,
        modelId: card.modelId,
        messages: [{ role: 'system', content: petSystemPrompt('chat') }, ...history],
        tools: [],
        maxOutputTokens: Math.min(card.maxOutputTokens || 512, 800),
        signal: ac.signal,
      }, '宠物对话', useApp.getState().settings.networkRecovery !== false)) {
        if (ev.type === 'text') reply += ev.text;
        if (ev.type === 'done' && ev.text) reply = ev.text;
      }
    } catch (e) {
      reply = e instanceof Error ? e.message : String(e);
    } finally {
      window.clearTimeout(timer);
      setBusy(false);
    }

    const out = plainLine(reply.trim()) || t('pet.emptyReply');
    setLines((prev) => [...prev, { role: 'pet', text: out }]);
    autoSpeak(out);
  }, [autoSpeak, busy, input, lines, t, toast]);


  return (
    <div className="petchat-mask">
      {/*
        立绘不在这里画。
        桌宠本身就是唯一的 Live2D 实例，聊天打开时由它自己放大挪到舞台位置
        （见 FloatingPet）。这里开第二个实例会双双失效 —— 已经踩过：
        关掉聊天后桌宠直接消失。
      */}
      <div className="petchat-stage" />

      <button className="petchat-close ghost" onClick={onClose} title={t('common.close')}>
        <X size={16} />
      </button>

      {/* 记录面板：默认收起，需要回看时再展开 */}
      {showHistory && (
        <div className="petchat-history" ref={logRef}>
          {lines.length === 0 ? (
            <div className="petchat-history-empty">{t('petchat.hint')}</div>
          ) : (
            lines.map((l, i) => (
              <div key={i} className={`petchat-line ${l.role}`}>
                <span className="who">{l.role === 'user' ? t('petchat.you') : t('petchat.pet')}</span>
                <span className="text">{l.text}</span>
              </div>
            ))
          )}
        </div>
      )}

      {/* 通栏对话条 */}
      <div className="petchat-bar">
        <div className="petchat-bar-top">
          <span className="petchat-name">{t('petchat.pet')}</span>
          {lastUser && !showHistory && (
            <span className="petchat-echo" title={lastUser}>
              {lastUser}
            </span>
          )}
          <span className="spacer" />
          <button
            className={`petchat-tool ghost${showHistory ? ' on' : ''}`}
            onClick={() => setShowHistory((v) => !v)}
            title={t('petchat.history')}
          >
            <History size={14} />
          </button>
          <button
            className="petchat-tool ghost"
            onClick={() => speakNow(current)}
            disabled={!current}
            title={t('petchat.speakHint')}
          >
            <Volume2 size={14} />
          </button>
        </div>

        <div className="petchat-say">
          <p>{current || (busy ? '…' : t('petchat.waiting'))}</p>
        </div>

        <div className="petchat-input">
          <textarea
            ref={inputRef}
            rows={2}
            value={input}
            onChange={(e) => setInput(e.target.value)}
            placeholder={t('petchat.placeholder')}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                void send();
              }
            }}
          />
          <button onClick={() => void send()} disabled={busy || !input.trim()}>
            <Send size={14} style={{ verticalAlign: -2, marginRight: 4 }} />
            {t('petchat.send')}
          </button>
        </div>
      </div>
    </div>
  );
}
