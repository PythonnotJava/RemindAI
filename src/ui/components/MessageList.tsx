// 消息列表。
//
// 每条消息包含：角色 → 思考折叠区 → 工具调用卡片 → 附件 → 正文（Markdown）→ 操作行。
// 操作行悬停才出现，避免界面被一堆按钮占满。

import { Fragment, useEffect, useRef, useState, type RefObject } from 'react';
import { ThinkingBlock } from '@/ui/components/ThinkingBlock';
import { ImageViewer } from '@/ui/components/ImageViewer';
import { convertFileSrc } from '@tauri-apps/api/core';
import { isLocalPath, resolveLocalImagePath, stripExtendedPrefix } from '@/core/paths';
import { useApp } from '@/state/store';
import { avatarSrc } from '@/ui/avatar';
import {
  ChevronDown,
  ChevronRight,
  Wrench,
  Users,
  Copy,
  Check,
  RotateCcw,
  Play,
  Loader2,
  Pencil,
  Trash2,
  Download,
  FileText,
  Paperclip,
  AlertTriangle,
} from 'lucide-react';
import { useT } from '@/ui/i18n';
import { t as i18nGlobalT } from '@/core/i18n';
import { api } from '@/ui/api';
import { BUILTIN_PET_INSTRUCTIONS } from '@/core/pet_instructions';
import { Markdown } from '@/ui/components/Markdown';
import { growWindow, pageTail } from '@/ui/paging';
import type { Attachment, Message, ToolCall } from '@/core/types';

interface Props {
  messages: Message[];
  streamingText: string;
  phaseLabel?: string;
  streamingReasoning: string;
  /**
   * 运行中的工具调用。
   *
   * 为什么单独传：跑起来时那条 assistant 消息的 content 还是空的，
   * 下面的 `visible.map` 会把它整个跳过（`!m.content && running`），
   * 于是挂在它身上的工具卡只能在整轮结束后才出现 ——
   * 「边思考边调工具」的全过程用户什么都看不到。
   */
  streamingToolCalls?: ToolCall[];
  running: boolean;
  onRegenerate?: (id: string) => void;
  /**
   * 出错后的「继续」：不删任何东西，从断点接着跑。
   * 和 onRegenerate（截断重发）是两回事，别混。
   */
  onContinue?: (id: string) => void;
  onEdit?: (id: string, text: string) => void;
  onDelete?: (id: string) => void;
  onExportOne?: (m: Message) => void;
  /** 供长截图使用的外部 ref */
  containerRef?: RefObject<HTMLDivElement | null>;
  /**
   * 已折叠的轮（根用户消息 id）。由 ChatPage 持有 —— 它顶栏的
   * 「全部折叠 / 全部展开」按钮和这里的单轮「折叠本轮」共用同一份状态。
   * 不传（单独渲染 / 测试）时退回组件本地状态。
   */
  foldedTurns?: ReadonlySet<string>;
  /** 切换某一轮的折叠状态；不传时组件本地改 */
  onToggleFold?: (key: string) => void;
}

/** 每页条数。太小会频繁加载，太大会失去分页意义。 */
const PAGE = 30;

// ── 对话折叠 ──
//
// 一轮 = 一条「根」用户消息（不是 inserted）→ 下一条根用户消息之前的**全部**消息：
// 中途插入的用户消息、assistant 的思考 / 工具卡 / 正文 / 生成图、完成标记、报错……
// 折叠只改变显示（把这一轮除根用户消息外的消息藏掉 + 一行汇总），
// 不动消息数据、不改既有样式。
const FOLD_STORAGE_KEY = 'remindai.folded-turns.v1';

interface TurnGroup {
  /** 根用户消息 id（折叠状态按它记）；顶部被分页切开的半轮没有根 */
  key: string;
  head?: Message;
  rest: Message[];
}

/** 按「根用户消息」把消息列表切成轮 */
export function groupTurns(messages: Message[]): TurnGroup[] {
  const rounds: TurnGroup[] = [];
  for (const m of messages) {
    if (m.role === 'user' && !m.inserted) {
      rounds.push({ key: m.id, head: m, rest: [] });
    } else if (rounds.length > 0) {
      rounds[rounds.length - 1]!.rest.push(m);
    } else {
      // 顶部被 pageTail 切掉的半轮：没有根用户消息 → 不能折叠
      rounds.push({ key: `__partial_${m.id}`, head: undefined, rest: [m] });
    }
  }
  return rounds;
}

export function loadFoldedTurns(): Set<string> {
  try {
    if (typeof localStorage === 'undefined') return new Set();
    const raw = localStorage.getItem(FOLD_STORAGE_KEY);
    if (!raw) return new Set();
    const arr: unknown = JSON.parse(raw);
    return new Set(
      Array.isArray(arr) ? arr.filter((x): x is string => typeof x === 'string') : [],
    );
  } catch {
    return new Set();
  }
}

export function saveFoldedTurns(set: Set<string>): void {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(FOLD_STORAGE_KEY, JSON.stringify([...set]));
  } catch {
    /* 存不了只影响记住状态，不影响折叠 */
  }
}

/**
 * 本会话里可折叠的轮（根用户消息 id，后面至少还有一条消息）。
 * 「全部折叠」用它的整段结果 —— 不只当前这一页，之后「加载更早」露出来的轮次也已经折好。
 */
export function foldableTurnKeys(messages: Message[]): string[] {
  return groupTurns(messages)
    .filter((g) => g.head && g.rest.length > 0)
    .map((g) => g.key);
}

export function MessageList({
  messages,
  streamingText,
  phaseLabel,
  streamingReasoning,
  streamingToolCalls,
  running,
  onRegenerate,
  onContinue,
  onEdit,
  onDelete,
  onExportOne,
  containerRef,
  foldedTurns: foldedTurnsProp,
  onToggleFold,
}: Props) {
  const ref = useRef<HTMLDivElement | null>(null);
  const t = useT();

  // 内部 ref 和外部 containerRef（长截图用）必须都拿到同一个节点。
  //
  // 之前是 ref={containerRef ?? ref} —— 只要外部传了 containerRef，
  // 内部 ref.current 就永远是 null，所有滚动逻辑都在操作空气，
  // 于是「启动不落底」「发消息不回底部」全都失效。
  const setEl = (node: HTMLDivElement | null) => {
    ref.current = node;
    // RefObject 的 current 在类型上是只读的，这里确实要写它，
    // 所以做一次显式转换而不是绕过类型检查。
    if (containerRef) {
      (containerRef as { current: HTMLDivElement | null }).current = node;
    }
  };
  const [stuck, setStuck] = useState(true);
  /** 划词菜单：位置 + 选中的文字 */
  const [selMenu, setSelMenu] = useState<{ x: number; y: number; text: string } | null>(null);
  const userInstructions = useApp((st) => st.settings.pet.customInstructions);
  // 内置三条永远在，用户自建的追加在后面
  const petInstructions = [...BUILTIN_PET_INSTRUCTIONS, ...(userInstructions ?? [])];

  /** 把「选中文本 + 可选指令」交给浮动宠物去问 */
  const askPet = (text: string, instruction?: string) => {
    window.dispatchEvent(
      new CustomEvent('pet:ask', {
        detail: { text: text.slice(0, 500), instruction },
      }),
    );
  };
  const [windowSize, setWindowSize] = useState(PAGE);

  // 换会话时回到首页大小，避免沿用到另一段对话。
  //
  // 之前这里写的是 `if (messages.length <= windowSize) setWindowSize(PAGE)`，
  // 它把「窗口已经覆盖全部消息」也当成需要重置 —— 于是点「加载更早」把
  // windowSize 从 30 加到 50 后，41 <= 50 成立，立刻被打回 30，
  // 表现为按钮点了完全没反应（永远长不大）。
  //
  // 正确的判据是「会话变了」，和消息总数无关。
  const sessionKey = messages[0]?.sessionId ?? '';
  const prevSessionKey = useRef(sessionKey);

  const { visible, hidden } = pageTail(messages, windowSize);

  // 折叠状态：ChatPage 传下来就用它的（顶栏的「全部折叠 / 全部展开」改的是同一份）；
  // 单独渲染 MessageList 时（测试 / 其它宿主）退回本地状态 + localStorage。
  const [localFolded, setLocalFolded] = useState<Set<string>>(() => loadFoldedTurns());
  const foldedTurns = foldedTurnsProp ?? localFolded;
  const toggleTurnFold = (key: string) => {
    if (onToggleFold) {
      onToggleFold(key);
      return;
    }
    setLocalFolded((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      saveFoldedTurns(next);
      return next;
    });
  };

  useEffect(() => {
    if (prevSessionKey.current !== sessionKey) {
      prevSessionKey.current = sessionKey;
      setWindowSize(PAGE);
    }
  }, [sessionKey]);

  // 补一页更早的消息。
  //
  // 之前点了「没反应」：新消息被插到上方，而浏览器默认的滚动锚定
  // （overflow-anchor）会调整 scrollTop 保持视口内容不变，于是看起来
  // 和点之前一模一样。这里显式滚到新显示的起点。
  //
  // 同时要抑制一次自动补页：滚到顶部会触发 onScroll 的 el.scrollTop < 40
  // 分支，不拦的话会一次性把历史全铺开、甚至递归加载。
  const suppressAutoLoad = useRef(false);
  const loadEarlier = () => {
    suppressAutoLoad.current = true;
    setStuck(false);
    setWindowSize((n) => growWindow(n, PAGE));
    window.requestAnimationFrame(() => {
      const el = ref.current;
      if (el) el.scrollTop = 0;
      window.setTimeout(() => {
        suppressAutoLoad.current = false;
      }, 400);
    });
  };

  // 只在用户位于底部附近时自动滚动，避免打断向上翻阅
  useEffect(() => {
    const el = ref.current;
    if (!el || !stuck) return;
    el.scrollTop = el.scrollHeight;
  }, [messages, streamingText, streamingReasoning, streamingToolCalls, running, stuck]);

  // stuck 的实时镜像：ResizeObserver 的回调闭包拿不到最新 state
  const stuckRef = useRef(stuck);
  useEffect(() => {
    stuckRef.current = stuck;
  }, [stuck]);

  /** 无条件钉到底部 */
  const pinToBottom = () => {
    const el = ref.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
    setStuck(true);
  };

  // 启动 / 切会话时落到最下面。
  //
  // 只滚一次不够：首帧的 scrollHeight 还没算上图片、代码块、公式的高度，
  // 滚完看着在底部，等内容撑开会发现停在半空。所以分三个时机各钉一次。
  const firstId = messages[0]?.id ?? '';
  useEffect(() => {
    if (!firstId) return;
    setStuck(true);
    pinToBottom();

    const raf = window.requestAnimationFrame(pinToBottom);
    const t1 = window.setTimeout(pinToBottom, 80);
    const t2 = window.setTimeout(pinToBottom, 300);
    const t3 = window.setTimeout(pinToBottom, 700);

    return () => {
      window.cancelAnimationFrame(raf);
      window.clearTimeout(t1);
      window.clearTimeout(t2);
      window.clearTimeout(t3);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [firstId]);

  // 自己发消息：无论之前翻到哪儿，都回到最下面
  // 用户消息和 assistant 占位通常在同一次 React 提交中出现。
  const last = messages.at(-1);
  const sent = running && last?.role === 'assistant' ? messages.at(-2) : last;
  const lastId = sent?.id ?? '';
  const lastRole = sent?.role ?? '';
  useEffect(() => {
    if (lastRole !== 'user') return;
    setStuck(true);
    pinToBottom();
    const raf = window.requestAnimationFrame(pinToBottom);
    return () => window.cancelAnimationFrame(raf);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lastId, lastRole]);

  // 内容高度变化（图片加载、代码块渲染）时，若原本就在底部就继续跟住
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const target = el.querySelector('.message-content');
    if (!target || typeof ResizeObserver === 'undefined') return;

    const ro = new ResizeObserver(() => {
      if (stuckRef.current) el.scrollTop = el.scrollHeight;
    });
    ro.observe(target);
    return () => ro.disconnect();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const onScroll = () => {
    const el = ref.current;
    if (!el) return;
    const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
    setStuck(dist < 120);

    // 滚到顶部继续往上翻时自动补一页（和 V1 的「上滑自动加载」一致）
    if (el.scrollTop < 40 && hidden > 0 && !suppressAutoLoad.current) {
      loadEarlier();
    }
  };

  return (
    <div
      className="messages"
      ref={setEl}
      onScroll={onScroll}
      onContextMenu={(e) => {
        // 只有真的选中了文字才弹菜单，否则交给浏览器默认行为
        const sel = window.getSelection();
        const text = sel?.toString().trim() ?? '';
        if (!text) return;
        e.preventDefault();
        setSelMenu({ x: e.clientX, y: e.clientY, text: text.slice(0, 4000) });
      }}
      onClick={() => selMenu && setSelMenu(null)}
    >
      <div className="message-content" style={{ display: 'flow-root' }}>
      {hidden > 0 && (
        <button className="load-earlier" onClick={loadEarlier}>
          {t('chat.loadEarlier', { n: hidden })}
        </button>
      )}

      {(() => {
        // 正在跑时，最后那条空的 assistant 占位由下面的 running 块代画。
        // 但**之前**那些 content 为空、只剩工具卡的消息（上一轮被打断/出错的那条）
        // 必须照样显示 —— 以前是一刀切把所有空 content 的 assistant 都藏起来，
        // 于是一按「继续」它们就凭空消失，看起来像刚才什么都没发生。
        const lastVisible = running ? visible[visible.length - 1] : undefined;
        const livePlaceholderId =
          lastVisible && lastVisible.role === 'assistant' && !lastVisible.content
            ? lastVisible.id
            : '';
        const renderMsg = (m: Message) => {
          if (m.id === livePlaceholderId) return null;
          return (
            <MessageItem
              key={m.id}
              msg={m}
              onRegenerate={onRegenerate}
              onContinue={onContinue}
              onEdit={onEdit}
              onDelete={onDelete}
              onExportOne={onExportOne}
            />
          );
        };
        return groupTurns(visible).map((g) => {
          if (!g.head) return g.rest.map(renderMsg);
          const folded = foldedTurns.has(g.key);
          return (
            <Fragment key={g.key}>
              <MessageItem
                key={g.head.id}
                msg={g.head}
                // 只有后面真有内容可折的时候才给折叠按钮
                fold={
                  g.rest.length > 0
                    ? { folded, onToggle: () => toggleTurnFold(g.key) }
                    : undefined
                }
                onRegenerate={onRegenerate}
                onContinue={onContinue}
                onEdit={onEdit}
                onDelete={onDelete}
                onExportOne={onExportOne}
              />
              {folded ? (
                <FoldSummary round={g} onExpand={() => toggleTurnFold(g.key)} />
              ) : (
                g.rest.map(renderMsg)
              )}
            </Fragment>
          );
        });
      })()}


      {running && (
        <div className="msg assistant">
          <div className="msg-role"><MsgAvatar role="assistant" />{t('chat.roleAssistant')}</div>
          {/* 工具调用是"正在干活"的证据，必须当场就画出来，
              不能等整轮结束 —— 否则长任务里界面看起来像卡住了 */}
          {streamingToolCalls?.map((tc) => (
            <ToolCard
              key={tc.id}
              name={tc.name}
              args={tc.arguments}
              result={tc.result}
              ok={tc.ok}
              cancelled={tc.cancelled}
              live
            />
          ))}
          <div className="msg-body">
            {streamingText ? (
              <Markdown content={streamingText} streaming />
            ) : (
              !streamingToolCalls?.length && (
              <span style={{ color: 'var(--text-faint)' }}>{phaseLabel ?? t('chat.thinking')}</span>
              )
            )}
          </div>
          {/* 「正在思考 xx.xs · xx 字」放到这一块的最下面：
              工具卡在上、思考在下 —— 视线跟着"先干活再想"的顺序往下走，
              长任务里也不会把工具 UI 顶出屏幕。 */}
          {streamingReasoning && (
            <div className="reasoning reasoning-bottom">
              <ThinkingBlock text={streamingReasoning} streaming />
            </div>
          )}
        </div>
      )}

      </div>
      {selMenu && (
        <>
          <div className="sel-menu-mask" onClick={() => setSelMenu(null)} />
          <div
            className="sel-menu"
            style={{ left: Math.min(selMenu.x, window.innerWidth - 180), top: selMenu.y }}
          >
            <button
              onClick={() => {
                void navigator.clipboard.writeText(selMenu.text).catch(() => undefined);
                setSelMenu(null);
              }}
            >
              {t('common.copy')}
            </button>
            {/* 问宠物：子菜单里是用户配置的指令，点一条就把「指令 + 选中文本」发给宠物 */}
            <div className="sel-menu-sub">
              <button className="sel-menu-sub-trigger">
                {t('md.askPet')}
                <span style={{ marginLeft: 'auto', opacity: 0.6 }}>›</span>
              </button>
              <div className="sel-menu-sub-list">
                {petInstructions.map((ins) => (
                  <button
                    key={ins.id}
                    title={ins.prompt}
                    onClick={() => {
                      askPet(selMenu.text, ins.prompt);
                      setSelMenu(null);
                    }}
                  >
                    {ins.name}
                  </button>
                ))}
              </div>
            </div>
          </div>
        </>
      )}
    </div>
  );
}

/** 本地时间显示：用户消息的发送时间（普通 / 插入），以及任务完成标记的结束时间。 */
function SentTime({ createdAt }: { createdAt: string }) {
  if (!createdAt) return null;
  const sent = new Date(createdAt);
  if (!Number.isFinite(sent.getTime())) return null;

  const clock = sent.toTimeString().slice(0, 8);
  const month = String(sent.getMonth() + 1).padStart(2, '0');
  const day = String(sent.getDate()).padStart(2, '0');
  const full = `${sent.getFullYear()}-${month}-${day} ${clock}`;
  return (
    <time className="msg-sent-time" dateTime={createdAt} title={full}>
      {clock}
    </time>
  );
}

function MessageItem({
  msg,
  fold,
  onRegenerate,
  onContinue,
  onEdit,
  onDelete,
  onExportOne,
}: {
  msg: Message;
  /** 根用户消息的对话折叠（这一轮的其余消息已收起时 folded=true） */
  fold?: { folded: boolean; onToggle: () => void };
  onRegenerate?: (id: string) => void;
  onContinue?: (id: string) => void;
  onEdit?: (id: string, text: string) => void;
  onDelete?: (id: string) => void;
  onExportOne?: (m: Message) => void;
}) {
  const t = useT();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(msg.content);
  const [copied, setCopied] = useState(false);
  const toast = useApp((s) => s.toast);
  // 相对路径的「本轮产出」要按当前工作区根目录解析成绝对路径（同 Markdown 本地图）
  const workspacePath = useApp(
    (s) => s.workspaces.find((w) => w.id === s.activeWorkspaceId)?.path ?? null,
  );

  if (msg.role === 'tool') return null;
  const isUser = msg.role === 'user';

  const [lightbox, setLightbox] = useState<{ src: string; path: string } | null>(null);

  // 从工具调用里捞出画出来的图。放在消息层展示，
  // 而不是藏在折叠的工具卡里 —— 用户要看到的是图本身。
  const generatedImages: Array<{
    path: string;
    bytes?: number;
    mode?: string;
    prompt?: string;
  }> = [];
  for (const tc of msg.toolCalls ?? []) {
    if (tc.name !== 'generate_image' || !tc.result) continue;
    try {
      const j = JSON.parse(tc.result) as {
        saved?: string;
        bytes?: number;
        mode?: string;
        prompt?: string;
      };
      if (typeof j.saved === 'string' && j.saved) {
        generatedImages.push({
          path: j.saved,
          bytes: j.bytes,
          mode: j.mode,
          prompt: j.prompt,
        });
      }
    } catch {
      /* 不是 JSON 就跳过 */
    }
  }

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(msg.content);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      // 剪贴板不可用时静默
    }
  };

  const commitEdit = () => {
    const next = draft.trim();
    if (next && next !== msg.content) onEdit?.(msg.id, next);
    setEditing(false);
  };

  return (
    <div
      className={`msg ${msg.role}${msg.interrupted ? ' interrupted' : ''}${
        msg.inserted ? ' inserted' : ''
      }`}
    >
      <div className="msg-role">
        <MsgAvatar role={isUser ? 'user' : 'assistant'} />
        {isUser ? t('chat.roleYou') : t('chat.roleAssistant')}
        {msg.inserted && <span className="inserted-tag">{t('chat.insertedTag')}</span>}
        {isUser && <SentTime createdAt={msg.createdAt} />}
        {msg.interrupted && <span className="interrupted-tag">{t('chat.interrupted')}</span>}
        {fold && (
          <button
            type="button"
            className="msg-fold-btn"
            aria-expanded={!fold.folded}
            title={fold.folded ? t('chat.unfoldTurn') : t('chat.foldTurn')}
            onClick={fold.onToggle}
          >
            {fold.folded ? <ChevronRight size={11} /> : <ChevronDown size={11} />}
            <span>{fold.folded ? t('chat.unfoldTurn') : t('chat.foldTurn')}</span>
          </button>
        )}
      </div>

      {/* 画出来的图直接摆在消息里，不埋在折叠的工具卡中 */}
      {generatedImages.length > 0 && (
        <div className="msg-images">
          {generatedImages.map((img) => (
            <figure className="msg-image" key={img.path}>
              <img
                src={
                  isLocalPath(img.path)
                    ? convertFileSrc(stripExtendedPrefix(img.path))
                    : img.path
                }
                alt={img.prompt || 'generated'}
                onClick={() =>
                  setLightbox({
                    src: isLocalPath(img.path)
                      ? convertFileSrc(stripExtendedPrefix(img.path))
                      : img.path,
                    path: img.path,
                  })
                }
                title={img.path}
              />
              <figcaption>
                {typeof img.bytes === 'number' && (
                  <span>{(img.bytes / 1024).toFixed(0)} KB</span>
                )}
                {img.mode && <span>{img.mode === 'edit' ? t('chat.imgToImg') : t('chat.txtToImg')}</span>}
                <span className="mono">{img.path.split(/[\\/]/).pop()}</span>
              </figcaption>
            </figure>
          ))}
        </div>
      )}

      {lightbox && (
        <ImageViewer
          src={lightbox.src}
          path={lightbox.path}
          onClose={() => setLightbox(null)}
        />
      )}

      {msg.toolCalls?.map((tc) => (
        <ToolCard
          key={tc.id}
          name={tc.name}
          args={tc.arguments}
          result={tc.result}
          ok={tc.ok}
          cancelled={tc.cancelled}
        />
      ))}

      {msg.producedFiles && msg.producedFiles.length > 0 && (
        <div className="turn-files">
          <span className="turn-files-label">{t('chat.turnFiles')}</span>
          {msg.producedFiles.map((f) => (
            <button
              key={f}
              className="turn-file"
              title={t('chat.clickOpenPath', { path: f })}
              onClick={() => {
                const abs = resolveLocalImagePath(f, workspacePath);
                void api.openPathExternal(abs).catch((e: unknown) =>
                  toast(
                    'error',
                    t('md.openFailed', { msg: e instanceof Error ? e.message : String(e) }),
                  ),
                );
              }}
              // 原来是「点击 = 复制路径」；现在主操作改用系统默认应用打开，
              // 复制路径挪到右键（仍保留这个能力）。
              onContextMenu={(e) => {
                e.preventDefault();
                void copyText(f);
              }}
            >
              <FileText size={11} />
              {f.split(/[\\/]/).pop() || f}
            </button>
          ))}
        </div>
      )}

      {msg.attachments && msg.attachments.length > 0 && (
        <div className="msg-attachments">
          {msg.attachments.map((a) => (
            <AttachmentChip key={a.id} attachment={a} />
          ))}
        </div>
      )}

      {editing ? (
        <div className="msg-edit">
          <textarea
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            rows={Math.min(10, Math.max(3, draft.split('\n').length))}
            autoFocus
            onKeyDown={(e) => {
              if (e.key === 'Escape') setEditing(false);
              if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) commitEdit();
            }}
          />
          <div className="msg-edit-actions">
            <button className="ghost" onClick={() => setEditing(false)}>
              {t('common.cancel')}
            </button>
            <button className="primary" onClick={commitEdit}>
              {t('common.save')}
            </button>
          </div>
        </div>
      ) : (
        msg.content && (
          <div className="msg-body">
            <Markdown content={msg.content} />
          </div>
        )
      )}

      {/* 思考块放这一块的最下面（工具卡、正文都在它上面）。
          以前它在最顶上：一轮里工具卡一多，思考就被顶到视野外，
          而且「先说想什么再干活」的顺序也跟实际执行顺序反着。 */}
      {msg.reasoning && (
        <div className="reasoning reasoning-bottom">
          <ThinkingBlock text={msg.reasoning} />
        </div>
      )}

      {!editing && (
        <div className="msg-actions">
          <button className="msg-action" onClick={() => void copy()} title={t('common.copy')}>
            {copied ? <Check size={12} /> : <Copy size={12} />}
          </button>

          {isUser && onEdit && (
            <button
              className="msg-action"
              onClick={() => {
                setDraft(msg.content);
                setEditing(true);
              }}
              title={t('chat.edit')}
            >
              <Pencil size={12} />
            </button>
          )}

          {!isUser && onRegenerate && (
            <button
              className="msg-action"
              onClick={() => onRegenerate(msg.id)}
              title={t('chat.regenerate')}
            >
              <RotateCcw size={12} />
            </button>
          )}

          {onExportOne && (
            <button
              className="msg-action"
              onClick={() => onExportOne(msg)}
              title={t('chat.exportOne')}
            >
              <Download size={12} />
            </button>
          )}

          {onDelete && (
            <button
              className="msg-action danger"
              onClick={() => onDelete(msg.id)}
              title={t('common.delete')}
            >
              <Trash2 size={12} />
            </button>
          )}
        </div>
      )}

      {/* 报错放在**这一轮的最下面**。
          以前它排在思考区下面、正文上面 —— 推理一长、工具卡一多，错误就顶到
          视野外面去了，用户只看到"它怎么停了"。放到底部：正好是自动滚动停住的
          位置，也是「这轮说到哪一步卡住了」的自然位置。 */}
      {msg.error && (
        <div className="msg-error" role="status">
          <AlertTriangle size={13} className="msg-error-icon" />
          <div className="msg-error-body">
            <div className="msg-error-title">{msg.error.message}</div>
            {msg.error.hint && <div className="msg-error-hint">{msg.error.hint}</div>}
            {/* 上游原文：默认折叠（<details> 不带 open），平时只露结论 + 怎么办，
                排查时点开看原文（URL / tls 报错串之类）。 */}
            {msg.error.detail && (
              <details className="msg-error-detail">
                <summary>{t('chat.errDetail')}</summary>
                <pre>{msg.error.detail}</pre>
              </details>
            )}
          </div>
          <div className="msg-error-actions">
            <button
              className="ghost"
              title={t('common.copy')}
              onClick={() => void copyText(msg.error?.message ?? '')}
            >
              <Copy size={12} />
            </button>
            {/* 出错后的动作是「继续」而不是「重试/重新生成」：
                继续 = 什么都不删，从断点接着做（旧的重试会把这条消息连同
                已经跑出来的工具卡一起截掉，用户看到的是"白干了"）。 */}
            {onContinue && (
              <button
                className="ghost msg-continue"
                title={
                  msg.error.continued
                    ? t('chat.continuedHint')
                    : t('chat.continueRunHint')
                }
                disabled={msg.error.continued === true}
                onClick={() => {
                  // 已经点过就别再触发一次（按钮已经置灰，这里再兜一层）
                  if (msg.error?.continued) return;
                  onContinue(msg.id);
                }}
              >
                <Play size={12} />
                {msg.error.continued ? t('chat.continued') : t('chat.continueRun')}
              </button>
            )}
            {!onContinue && onRegenerate && (
              <button className="ghost" onClick={() => onRegenerate(msg.id)}>
                <RotateCcw size={12} />
                {t('chat.retryNow')}
              </button>
            )}
          </div>
        </div>
      )}

      {/* 任务完成标记：整轮的最后面（错误条之下，出错时不出）。
          用 🎉 这种字符而不是图标资源：纯装饰，不值得多一份素材。 */}
      {msg.completed && !msg.error && (
        <div className="msg-done" role="status">
          <span aria-hidden="true">🎉</span> {t('chat.taskDone')}
          {msg.completedAt && (
            <>
              <span aria-hidden="true" className="msg-done-sep">·</span>
              <SentTime createdAt={msg.completedAt} />
            </>
          )}
        </div>
      )}
    </div>
  );
}

/** 折叠后的一行汇总：点一下展开这一轮 */
function FoldSummary({ round, onExpand }: { round: TurnGroup; onExpand: () => void }) {
  const t = useT();
  const tools = round.rest.reduce((n, m) => n + (m.toolCalls?.length ?? 0), 0);
  return (
    <button
      type="button"
      className="msg-fold-summary"
      title={t('chat.unfoldTurn')}
      onClick={onExpand}
    >
      <ChevronRight size={12} />
      <span>{t('chat.turnFoldedSummary', { n: round.rest.length, tools })}</span>
    </button>
  );
}

function AttachmentChip({ attachment }: { attachment: Attachment }) {
  const t = useT();
  const toast = useApp((s) => s.toast);
  const isImage = attachment.mime.startsWith('image/');
  return (
    <span className="attach-chip" title={attachment.path}>
      {isImage ? <FileText size={11} /> : <Paperclip size={11} />}
      <span className="attach-name">{attachment.name}</span>
      <span className="attach-size">{formatSize(attachment.size)}</span>
      <button
        className="attach-open"
        onClick={() => {
          // 以前走 opener 插件的 openPath：capabilities 里只配了 `opener:default`，
          // 它只含 open-url、不含 allow-open-path → 调用被拒，又被 catch 吞掉 →
          // 「点了没反应」。改走自己的 Rust 命令（ShellExecute），出错还能提示。
          void api
            .openPathExternal(attachment.path)
            .catch((e: unknown) =>
              toast('error', t('md.openFailed', { msg: e instanceof Error ? e.message : String(e) })),
            );
        }}
        title={t('md.openExternal')}
      >
        <ChevronRight size={11} />
      </button>
    </span>
  );
}

function formatSize(bytes: number): string {
  if (!bytes) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function ToolCard({
  name,
  args,
  result,
  ok,
  cancelled,
  live,
}: {
  name: string;
  args: Record<string, unknown>;
  result?: string;
  ok?: boolean;
  cancelled?: boolean;
  /** 这条卡来自「正在跑的那一轮」：没结果时显示运行中，而不是空白 */
  live?: boolean;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);

  // 子 Agent 用专门的进度卡：它一次跑多个任务，
  // 展示成一条工具调用太浪费，看不出哪个任务成了哪个没成。
  if (!cancelled && name === 'spawn_subagents') {
    return <SubAgentCard args={args} result={result} ok={ok} live={live} />;
  }

  const summary = summarizeArgs(args);
  const hint = cancelled ? '' : resultHint(name, result);
  const failed = ok === false && !cancelled;
  // 这一轮的卡、还没拿到结果 = 正跑着：图标转圈 + 卡片描边提亮
  const running = Boolean(live) && result == null;

  return (
    <div className={`tool-card${failed ? ' failed' : ''}${running ? ' running' : ''}`}>
      <div className="tool-card-head" onClick={() => setOpen((v) => !v)}>
        {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
        {running ? (
          <Loader2 size={13} className="spin tool-spin" aria-label={t('chat.toolRunning')} />
        ) : (
          <Wrench size={13} style={{ opacity: 0.6 }} />
        )}
        <span className="name">{name}</span>
        <span
          style={{
            color: 'var(--text-faint)',
            fontSize: 12,
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
          }}
        >
          {summary}
        </span>
        {cancelled && <span className="tool-hint">{t('chat.toolStopped')}</span>}
        {failed && <span className="tool-fail-tag">{t('chat.toolFailed')}</span>}
        {running && <span className="tool-hint tool-running-tag">{t('chat.toolRunning')}</span>}
        {/* 结果概要放在标题行：不展开也能知道大致结果 */}
        {hint && <span className="tool-hint">{hint}</span>}
      </div>
      {/* 失败原因直接摆出来：展开才看到等于没提示 */}
      {failed && <div className="tool-fail-body">{failureText(name, result)}</div>}
      {open && (
        <div className="tool-card-body">
          <div className="tool-section-label">args</div>
          <pre>{JSON.stringify(args, null, 2)}</pre>
          {result != null && (
            <>
              <div className="tool-section-label">result</div>
              <ToolResultBody name={name} result={result} />
            </>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * 从工具结果里挑出最像"失败原因"的一段。
 *
 * 工具结果是 JSON（exit_code / stderr / error…），直接把整坨 JSON 摆出来没人看，
 * 所以优先 stderr → error → content，都没有才退化成原文截断。
 */
function failureText(name: string, result?: string): string {
  if (!result) return '没有返回内容';
  try {
    const j = JSON.parse(result) as Record<string, unknown>;
    const pick = [j.stderr, j.error, j.message, j.content, j.output]
      .find((s): s is string => typeof s === 'string' && Boolean(s.trim()));
    const tip = name === 'shell_exec' && typeof j.diagnostic === 'string' ? j.diagnostic : '';
    if (pick || tip) return [tip, pick?.trim()].filter(Boolean).join('\n').slice(0, 600);
    if (name === 'shell_exec' && typeof j.stdout === 'string' && j.stdout.trim()) {
      return j.stdout.trim().slice(-600);
    }
  } catch {
    /* 不是 JSON，走下面的原文 */
  }
  return `${name} 执行失败：${result.trim().slice(0, 600)}`;
}

/** 结果概要：一行字说明「这次调用大致产出了什么」 */
function resultHint(name: string, result?: string): string {
  if (!result) return '';
  try {
    if (name === 'shell_exec' || name === 'run_python' || name === 'run_js') {
      const j = JSON.parse(result) as { exit_code?: number; timed_out?: boolean; truncated?: boolean };
      if (j.timed_out) return 'timeout';
      return `exit ${j.exit_code ?? '?'}` + (j.truncated ? ' · ' + i18nGlobalT('chat.truncatedResult') : '');
    }
    if (name === 'fs_read') {
      const lines = result.split('\n').length;
      return i18nGlobalT('chat.rows', { n: lines });
    }
    if (name === 'fs_list' || name === 'fs_search') {
      const j = JSON.parse(result) as { hits?: unknown[]; status?: string; truncated?: boolean };
      if (Array.isArray(j)) return i18nGlobalT('chat.items', { n: j.length });
      if (!Array.isArray(j.hits)) return '';
      if (j.status === 'no_match') return i18nGlobalT('chat.noMatch');
      return [
        i18nGlobalT('chat.items', { n: j.hits.length }),
        j.status === 'partial' && i18nGlobalT('chat.partialResult'),
        j.truncated && i18nGlobalT('chat.truncatedResult'),
      ].filter(Boolean).join(' · ');
    }
    if (name === 'run_parallel') {
      const j = JSON.parse(result) as { results?: unknown[] };
      return Array.isArray(j.results) ? i18nGlobalT('chat.commands', { n: j.results.length }) : '';
    }
  } catch {
    /* 结果不是 JSON，不给概要 */
  }
  return '';
}

/**
 * 结果正文按工具类型分形态。
 *
 * 一律丢进 <pre> 的话，命令输出、文件内容、结构化数据长得一模一样，
 * 想找 stderr 得在一大坨 JSON 里翻。
 */
function ToolResultBody({ name, result }: { name: string; result: string }) {
  // 画图工具：消息层已经有图片画廊了，这里只给摘要，不再重复渲染一张大图
  if (name === 'generate_image' || name === 'image_generate') {
    try {
      const j = JSON.parse(result) as {
        saved?: string;
        bytes?: number;
        mode?: string;
        prompt?: string;
      };
      if (j.saved) {
        return (
          <div className="tool-image-meta" style={{ marginTop: 0 }}>
            <span className="mono">{j.saved}</span>
            {typeof j.bytes === 'number' && (
              <span>{(j.bytes / 1024).toFixed(0)} KB</span>
            )}
            {j.mode && <span>{j.mode === 'edit' ? i18nGlobalT('chat.imgToImg') : i18nGlobalT('chat.txtToImg')}</span>}
            <span>{i18nGlobalT('chat.imageShownAbove')}</span>
          </div>
        );
      }
    } catch {
      /* 不是 JSON，走下面的通用渲染 */
    }
  }

  // 文件读取：等宽文本，长内容可滚动
  if (name === 'fs_read') {
    return <pre className="tool-file-text">{result}</pre>;
  }

  // 其余：结构化数据给缩进，纯文本原样
  const trimmed = result.trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      return <pre>{JSON.stringify(JSON.parse(trimmed), null, 2)}</pre>;
    } catch {
      /* 不是合法 JSON，落到下面 */
    }
  }
  return <pre>{result}</pre>;
}

function summarizeArgs(args: Record<string, unknown>): string {
  if (!args) return '';
  const parts: string[] = [];
  for (const key of ['path', 'command', 'pattern', 'query', 'name', 'id']) {
    const v = args[key];
    if (typeof v === 'string' && v) parts.push(v);
  }
  return parts.join(' · ').slice(0, 120);
}


/** 子 Agent 进度卡：每个子任务一行状态 */
function SubAgentCard({
  args,
  result,
  ok,
  live,
}: {
  args: Record<string, unknown>;
  result?: string;
  ok?: boolean;
  live?: boolean;
}) {
  const t = useT();

  const tasks = Array.isArray(args.tasks)
    ? (args.tasks as Array<{ task?: string; expectation?: string }>)
    : [];

  // 结果里有一段 <sub_agents summary="2/3 成功">，把每节的成败解析出来
  const perTask = parseSubAgentResult(result ?? '');

  return (
    <div className="subagent-card">
      <div className="subagent-head">
        {live && result == null ? (
          <Loader2 size={13} className="spin tool-spin" />
        ) : (
          <Users size={13} style={{ opacity: 0.7 }} />
        )}
        <span className="subagent-title">{t('chat.subAgents')}</span>
        <span className="subagent-count">
          {result == null
            ? t('chat.subAgentsRunning', { n: tasks.length })
            : t('chat.subAgentsDone', {
                done: perTask.filter((x) => x.ok).length,
                total: perTask.length || tasks.length,
              })}
        </span>
        {ok === false && <span className="tool-fail-tag">{t('chat.toolFailed')}</span>}
      </div>

      {/* 完成后给出成败比例，一眼看出有几条成了 */}
      {result != null && perTask.length > 0 && (
        <div className="subagent-ratio">
          <span
            className="subagent-ratio-ok"
            style={{ width: `${(perTask.filter((x) => x.ok).length / perTask.length) * 100}%` }}
          />
        </div>
      )}

      <div className="subagent-list">
        {tasks.map((task, i) => {
          const state = perTask[i];
          const status: 'pending' | 'ok' | 'fail' =
            result == null ? 'pending' : state ? (state.ok ? 'ok' : 'fail') : 'pending';
          return (
            <div className={`subagent-row ${status}`} key={i}>
              <span className="subagent-dot" />
              <span className="subagent-task" title={task.expectation ?? ''}>{(task.task ?? '').slice(0, 120)}</span>
              <span className="subagent-state">
                {status === 'ok'
                  ? t('chat.subOk')
                  : status === 'fail'
                    ? t('chat.subFail')
                    : t('chat.subRunning')}
              </span>
            </div>
          );
        })}
      </div>
    </div>
  );
}

/**
 * 解析子 Agent 汇总文本。
 *
 * 结果形状大致是：
 *   <sub_agents summary="2/3 成功">
 *   ### 子任务 1: ...
 *   ...正文...
 *   ### 子任务 2: ...
 *   失败：...
 * 这里只关心每个子任务是否失败，正文不重复展示（展开工具卡能看全文）。
 */
function parseSubAgentResult(text: string): Array<{ ok: boolean }> {
  if (!text) return [];
  const parts = text.split(/^###\s*子任务\s*\d+[:：]/m).slice(1);
  if (parts.length === 0) return [];
  return parts.map((chunk) => ({ ok: !/失败[:：]/.test(chunk.slice(0, 160)) }));
}


/**
 * 消息头像：用户用软件 logo，助手用当前模型卡的头像。
 *
 * 模型卡没设头像时退回首字符，和模型页列表保持一致 ——
 * 两处显示同一个模型却长得不一样会很怪。
 */
function MsgAvatar({ role }: { role: 'user' | 'assistant' }) {
  const cards = useApp((s) => s.modelCards);

  if (role === 'user') {
    return <img className="msg-avatar" src="/logo.png" alt="" />;
  }

  const card = cards.find((c) => c.isDefault) ?? cards[0];
  if (card?.avatar) {
    return <img className="msg-avatar" src={avatarSrc(card.avatar)} alt="" />;
  }
  const initial = (card?.name || 'AI').trim().charAt(0).toUpperCase();
  const hue = Array.from(card?.name || 'AI').reduce((a, ch) => a + ch.charCodeAt(0), 0) % 360;
  return (
    <span
      className="msg-avatar msg-avatar-text"
      style={{ background: `hsl(${hue} 46% 42%)`, color: '#fff' }}
    >
      {initial}
    </span>
  );
}

/** 复制文本，失败静默（点文件名只是为了拿走路径） */
async function copyText(text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    /* 剪贴板不可用时静默 */
  }
}
