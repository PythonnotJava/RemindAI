// 浮动宠物 —— 移植 V1 的像素精灵渲染。
//
// 精灵图规格（与 V1 一致）：352×1696，11 列 × 53 行，每格 32×32。
// 用 background-position 做帧动画：每帧挪一格，横跨整行后回到行首。
//
// 交互也保留 V1 的行为：
// - 单击：开心一下
// - 长按拖动：移动位置（限制在窗口内）
// - 右键：菜单（隐藏 / 换皮肤 / 让它说点什么）
// - 双击：开心

import { useCallback, useEffect, useRef, useState } from 'react';
import { useApp } from '@/state/store';
import { X } from 'lucide-react';

import { useT } from '@/ui/i18n';
import { Live2dCanvas } from '@/ui/components/Live2dCanvas';
import { live2dBridge } from '@/ui/components/live2dBridge';
import { applyEmotion } from '@/core/live2d_emotions';
import { api } from '@/ui/api';
import { bufferedResponse } from '@/llm/buffered';
import { shouldSpeak } from '@/core/system';
import { speakWithEngine } from '@/core/tts';
import { petSystemPrompt } from '@/core/pet_prompt';
import { PetChatModal } from '@/ui/components/PetChatModal';


/** 显示尺寸：精灵是 32px 的像素画，放大到 64px 更清晰 */
const DISPLAY = 64;
/** Live2D 是整身立绘，比像素精灵大得多 */
const LIVE2D_W = 224;
const LIVE2D_H = 344;

/** 选出宠物该用的模型卡：宠物自选的优先，否则回落到默认卡 */
function pickPetCard(): import('@/core/types').ModelCard | null {
  const st = useApp.getState();
  const id = st.settings.pet.modelCardId;
  if (id) {
    const own = st.modelCards.find((c) => c.id === id);
    if (own) return own;
  }
  return st.modelCards.find((c) => c.isDefault) ?? st.modelCards[0] ?? null;
}

export function FloatingPet() {
  const settings = useApp((s) => s.settings);
  const updateSettings = useApp((s) => s.updateSettings);

  // pos === null 表示用户还没拖动过：此时用 CSS 锚定右下角，
  // 这样窗口尺寸变化时宠物会自动跟随，不会跑到中间去。
  // 位置持久化：切走页面再回来不该「重生」在默认角落
  const [pos, setPos] = useState<{ x: number; y: number } | null>(() => {
    try {
      const raw = localStorage.getItem('pet.position');
      if (!raw) return null;
      const v = JSON.parse(raw) as { x?: number; y?: number };
      if (typeof v.x === 'number' && typeof v.y === 'number') {
        // 存的是上一次窗口尺寸下的坐标；窗口变小后如果照搬，
        // 宠物会被顶到窗口外只剩一角（实测过：只看得见半张脸）。
        // 恢复时按当前视口重新钳制。
        const maxX = Math.max(0, window.innerWidth - LIVE2D_W);
        const maxY = Math.max(0, window.innerHeight - LIVE2D_H);
        return {
          x: Math.min(Math.max(0, v.x), maxX),
          y: Math.min(Math.max(0, v.y), maxY),
        };
      }
    } catch {
      /* 坏数据当作没存过 */
    }
    return null;
  });

  useEffect(() => {
    if (!pos) return;
    try {
      localStorage.setItem('pet.position', JSON.stringify(pos));
    } catch {
      /* 存储满了就放弃，不影响使用 */
    }
  }, [pos]);
  const [anim, setAnim] = useState<string>('idle');
  const [menuOpen, setMenuOpen] = useState(false);
  /** 一起聊天（galgame 对话框）是否打开 */
  const [chatOpen, setChatOpen] = useState(false);
  /** 聊天模态里立绘的位置（视口坐标）。null = 还没摆过，用默认站位 */
  const [chatPos, setChatPos] = useState<{ x: number; y: number } | null>(null);
  /**
   * 鼠标落在对话条上时让立绘"穿透"。
   *
   * 立绘是 960、对话条是 950，立绘一旦被拖到输入框或发送按钮上方，
   * 点下去就被立绘吃掉 —— 用户看到的就是「发送按钮失效」。
   * 常见解法是把对话条抬到立绘上面，但那样立绘拖到条上会被盖住，
   * 就放不到"对话栏左侧"了。所以按指针位置动态让路。
   */
  const [passthrough, setPassthrough] = useState(false);
  const [bubble, setBubble] = useState<string | null>(null);

  // 气泡自动消失：统一在这里管。
  // 之前只有「问宠物」那条路挂了定时器，划词提问和气泡对话的回复会一直挂着，
  // 看起来就像设置没生效。
  useEffect(() => {
    if (!bubble) return;
    const secs = settings.pet.bubbleAutoCloseSec;
    if (secs <= 0) return; // 0 = 手动关闭
    const timer = window.setTimeout(() => setBubble(null), secs * 1000);
    return () => window.clearTimeout(timer);
  }, [bubble, settings.pet.bubbleAutoCloseSec]);
  const [dragging, setDragging] = useState(false);
  /** 选中的 Live2D 模型（目录 + 清单） */
  const [l2d, setL2d] = useState<{ dir: string; manifest: string } | null>(null);

  const dragRef = useRef<{ dx: number; dy: number } | null>(null);
  /** 本次拖动是否已经播过反应动作 */
  const dragFxPlayed = useRef(false);
  const pressTimer = useRef<number | null>(null);
  const longPressed = useRef(false);


  // 只在启用 Live2D 时才去扫目录 —— 不启用的人不会有任何额外开销
  // 只剩 Live2D 一种形象了，所以「显示桌宠」就是唯一的开关，
  // 选了模型就等于启用，不用再去勾一个多余的开关
  const wantLive2d = !!settings.petLive2dModel;
  useEffect(() => {
    if (!wantLive2d) {
      setL2d(null);
      return;
    }
    let alive = true;

    // 启动瞬间模型目录偶尔读不到（尤其刚重启），读不到就重试几次。
    // 之前失败一次就渲染成空 div —— 桌宠直接人间蒸发，还点不到。
    const load = async (attempt: number): Promise<void> => {
      try {
        const list = await api.listLive2dModels();
        if (!alive) return;
        const hit = list.find((m) => m.dir === settings.petLive2dModel);
        if (hit) {
          setL2d({ dir: hit.dir, manifest: hit.manifest });
          return;
        }
      } catch {
        /* 下面统一重试 */
      }
      if (!alive) return;
      if (attempt < 3) {
        window.setTimeout(() => void load(attempt + 1), 1200 * (attempt + 1));
      } else {
        setL2d(null);
      }
    };

    void load(1);
    return () => {
      alive = false;
    };
  }, [wantLive2d, settings.petLive2dModel]);

  const showLive2d = wantLive2d && l2d !== null;

  // 动作组映射：anim 是精灵图时代留下的状态，这里复用它驱动 Live2D 动作，
  // 不用另起一套状态机。
  useEffect(() => {
    if (!showLive2d) return;
    const MAP: Record<string, string> = {
      idle: 'Idle',
      happy: 'Tap',
      interact: 'Tap@Body',
      look: 'Flick',
      walk: 'Flick@Body',
    };
    const group = MAP[anim];
    if (group) void live2dBridge.current?.playMotion(group);
  }, [anim, showLive2d]);
  // 聊天打开时，这个立绘本身就是 galgame 的主角：
  // 放大、挪到对话条上方的左侧，并抬到遮罩之上。
  //
  // 放大倍数必须按可用高度算：窗口小的时候固定 1.55 倍会把头和脚裁掉
  // （实测 671px 高的窗口里只剩一截腿）。
  const [chatScale, setChatScale] = useState(1.55);

  /** 聊天时立绘能活动的范围：对话条以上的整块舞台 */
  const chatBounds = useCallback(
    (scale: number) => {
      const w = LIVE2D_W * scale;
      const h = LIVE2D_H * scale;
      const stageH = window.innerHeight * 0.75;
      return {
        w,
        h,
        maxX: Math.max(0, window.innerWidth - w),
        maxY: Math.max(0, stageH - h - 8),
      };
    },
    [],
  );

  useEffect(() => {
    if (!chatOpen) {
      setChatPos(null);
      return;
    }

    const calc = (resetPosition: boolean) => {
      const avail = window.innerHeight * 0.75 - 24; // 对话条占 25vh
      const scale = Math.max(0.75, Math.min(1.55, avail / LIVE2D_H));
      setChatScale(scale);

      // 默认站位：对话栏左侧、贴着栏的上沿
      if (resetPosition) {
        const b = chatBounds(scale);
        setChatPos({
          x: Math.round(window.innerWidth * 0.045),
          y: Math.round(b.maxY),
        });
      }
    };

    calc(true);
    const onResize = () => calc(false);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, [chatOpen, chatBounds]);

  // 聊天时盯着指针：落在对话条范围内就让立绘不接事件
  useEffect(() => {
    if (!chatOpen) {
      setPassthrough(false);
      return;
    }
    const onMove = (e: PointerEvent) => {
      const bar = document.querySelector('.petchat-bar');
      if (!(bar instanceof HTMLElement)) return;
      const r = bar.getBoundingClientRect();
      const inside =
        e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom;
      setPassthrough(inside);
    };
    window.addEventListener('pointermove', onMove);
    return () => window.removeEventListener('pointermove', onMove);
  }, [chatOpen]);

  const W = (showLive2d ? LIVE2D_W : DISPLAY) * (chatOpen ? chatScale : 1);
  const H = (showLive2d ? LIVE2D_H : DISPLAY) * (chatOpen ? chatScale : 1);
  // 走动/缩放两个 effect 都不该拿到旧的尺寸：之前 resize 里用 DISPLAY(64)
  // 当宽高夹回，而桌宠实际是 224×344 —— 一改窗口大小就能把它顶出边框。
  const sizeRef = useRef({ w: W, h: H });
  sizeRef.current = { w: W, h: H };
  const t = useT();
  // pos 为 null 时（还没拖动过）按右下角锚定反推出一个等价坐标，
  // 供气泡和右键菜单定位使用。
  const anchor = pos ?? {
    x: window.innerWidth - W - 40,
    y: window.innerHeight - H - 40,
  };

  // 自动走动：缓慢平移，碰边反弹。
  //
  // 为什么用 setInterval 而不是 requestAnimationFrame：
  // 这是个背景装饰，不需要每帧精确，20fps 足够且几乎不耗 CPU。
  // 拖动中、菜单打开、气泡显示时暂停，避免"边说话边跑"。
  const walkDir = useRef({ dx: 1, dy: 1 });
  useEffect(() => {
    const P = settings.pet;
    if (!P.autoWalk || P.walkSpeed <= 0) return;
    if (dragging || menuOpen || bubble) return;
    // 聊天时立绘是固定站位，走动只会把 pos 改成和画面无关的值
    if (chatOpen) return;

    const tickMs = 50;
    const step = (P.walkSpeed * tickMs) / 1000;

    const timer = window.setInterval(() => {
      setPos((cur) => {
        // 每帧取当前真实尺寸，而不是 effect 创建时的快照
        const { w, h } = sizeRef.current;
        // 首次走动用右下角作为起点
        const base =
          cur ?? {
            x: window.innerWidth - w - 40,
            y: window.innerHeight - h - 40,
          };
        const maxX = Math.max(0, window.innerWidth - w);
        const maxY = Math.max(0, window.innerHeight - h);

        let { dx, dy } = walkDir.current;
        let x = base.x + dx * step;
        let y = base.y + dy * step;

        if (x <= 0) {
          x = 0;
          dx = 1;
        } else if (x >= maxX) {
          x = maxX;
          dx = -1;
        }
        if (y <= 0) {
          y = 0;
          dy = 1;
        } else if (y >= maxY) {
          y = maxY;
          dy = -1;
        }

        walkDir.current = { dx, dy };
        return { x, y };
      });
    }, tickMs);

    return () => window.clearInterval(timer);
  }, [settings.pet, dragging, menuOpen, bubble, chatOpen]);

  // 窗口缩放时把已拖动的宠物夹回可视范围
  useEffect(() => {
    const onResize = () => {
      setPos((p) => {
        if (!p) return p;
        const { w, h } = sizeRef.current;
        return {
          x: clamp(p.x, 0, Math.max(0, window.innerWidth - w)),
          y: clamp(p.y, 0, Math.max(0, window.innerHeight - h)),
        };
      });
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  // 空闲时随机换动作，让它看起来是活的
  useEffect(() => {
    const timer = window.setInterval(() => {
      if (anim !== 'idle') return;
      const pool = ['look', 'groom', 'walk'];
      const pick = pool[Math.floor(Math.random() * pool.length)] ?? 'idle';
      setAnim(pick);
      window.setTimeout(() => setAnim('idle'), 2400);
    }, 12_000);
    return () => window.clearInterval(timer);
  }, [anim]);

  // 拖动
  const onPointerDown = useCallback(
    (e: React.PointerEvent) => {
      if (e.button !== 0) return;
      e.preventDefault();

      // 聊天模态里：立绘可以直接拖，但不长按、不弹气泡
      if (chatOpen) {
        const box = (e.currentTarget as HTMLElement).getBoundingClientRect();
        dragRef.current = { dx: e.clientX - box.left, dy: e.clientY - box.top };
        setDragging(true);
        (e.target as HTMLElement).setPointerCapture(e.pointerId);
        return;
      }

      longPressed.current = false;
      pressTimer.current = window.setTimeout(() => {
        longPressed.current = true;
        setDragging(true);
      }, 180);

      // pos 为 null 时宠物由 CSS 锚定，用元素实际位置反算拖动基准
      const box = (e.currentTarget as HTMLElement).getBoundingClientRect();
      dragFxPlayed.current = false;
      dragRef.current = { dx: e.clientX - (pos?.x ?? box.left), dy: e.clientY - (pos?.y ?? box.top) };
      (e.target as HTMLElement).setPointerCapture(e.pointerId);
    },
    [chatOpen, pos?.x, pos?.y],
  );

  const onPointerMove = useCallback(
    (e: React.PointerEvent) => {
      if (!dragRef.current) return;
      if (!dragging && !longPressed.current) return;
      // 一次拖动只触发一次反应动作
      if (!dragFxPlayed.current) {
        dragFxPlayed.current = true;
        void live2dBridge.current?.playMotion('Tap@Body');
      }

      if (chatOpen) {
        // 聊天时整窗口都能放：之前限制在对话条以上，想挪到栏边都不行。
        // 只保证不跑出窗口，剩下的交给用户。
        setChatPos({
          x: clamp(e.clientX - dragRef.current.dx, 0, Math.max(0, window.innerWidth - W)),
          y: clamp(e.clientY - dragRef.current.dy, 0, Math.max(0, window.innerHeight - H)),
        });
        return;
      }

      const next = {
        // 拖拽范围要扣掉整个宠物尺寸，否则能被拖出窗口外
        x: clamp(e.clientX - dragRef.current.dx, 0, Math.max(0, window.innerWidth - W)),
        y: clamp(e.clientY - dragRef.current.dy, 0, Math.max(0, window.innerHeight - H)),
      };
      setPos(next);
    },
    [chatBounds, chatOpen, chatScale, dragging, W, H],
  );

  const onPointerUp = useCallback(
    (e: React.PointerEvent) => {
      // 右键/中键松开也会走 pointerup，不能当成单击
      if (e.button !== 0) return;
      if (pressTimer.current) {
      window.clearTimeout(pressTimer.current);
      pressTimer.current = null;
    }
    const wasDragging = dragging;
    dragRef.current = null;
    setDragging(false);

    // 聊天时不做单击反应（气泡会盖在对话栏上）
    if (chatOpen) return;

    // 没拖动过 = 单击（且必须是左键，上面已经挡掉其它键）
    if (!wasDragging && !longPressed.current) {
      setAnim('happy');
      applyEmotion(live2dBridge.current, 'happy');
      setBubble(pickLine(t));
    }
    },
    [chatOpen, dragging, t],
  );

  /** 执行一条自定义指令：把提示词丢给宠物问答 */
  // 划词提问：对话区右键 →「问宠物」子菜单派发的事件
  useEffect(() => {
    const onAsk = (e: Event) => {
      const detail = (e as CustomEvent<{ text?: string; instruction?: string } | string>).detail;
      // 兼容旧格式（只传字符串）
      const text = typeof detail === 'string' ? detail : (detail?.text ?? '');
      const instruction = typeof detail === 'string' ? undefined : detail?.instruction;
      if (!text.trim()) return;

      setAnim('happy');
      applyEmotion(live2dBridge.current, 'curious');
      setBubble('…');
      void (async () => {
        try {
          const prompt = instruction?.trim()
            ? `${instruction.trim()}\n\n用户选中的内容：\n${text}`
            : `用户在对话里选中了这段文字：\n\n${text}\n\n请用两三句话解释或评论它。`;
          const reply = await askModel(prompt);
          setBubble(reply);
          maybeSpeak(reply);
        } catch (err) {
          applyEmotion(live2dBridge.current, 'confused');
          setBubble(err instanceof Error ? err.message : String(err));
        }
      })();
    };
    window.addEventListener('pet:ask', onAsk as EventListener);
    return () => window.removeEventListener('pet:ask', onAsk as EventListener);
  }, []);

  // 设置页的调试面板通过这个事件驱动宠物，省得每次都去点它
  useEffect(() => {
    const onDebug = (e: Event) => {
      const kind = (e as CustomEvent<string>).detail;
      switch (kind) {
        case 'tap':
          setAnim('happy');
          window.setTimeout(() => setAnim('idle'), 700);
          break;
        case 'double':
          setAnim('happy');
          setBubble(t('pet.greeting'));
          break;
        case 'drag':
          setAnim('run');
          break;
        case 'wake':
          setAnim('idle');
          setBubble('');
          break;
        case 'random':
          setAnim(Math.random() > 0.5 ? 'happy' : 'idle');
          break;
        case 'happy':
          setAnim('happy');
          break;
        case 'mad':
          setAnim('sad');
          break;
        default:
          break;
      }
    };
    window.addEventListener('pet:debug', onDebug);
    return () => window.removeEventListener('pet:debug', onDebug);
  }, []);

  const hide = async () => {
    setMenuOpen(false);
    await updateSettings({ pet: { ...settings.pet, visible: false } });
  };

  /**
   * 问一次模型，返回纯文本。
   *
   * 宠物走的是和主对话同一套 LLM 客户端，但**不挂工具**：
   * 悬浮宠物只做轻量问答，给它工具权限风险太大。
   */
  const askModel = async (prompt: string): Promise<string> => {
    const card = pickPetCard();
    if (!card) throw new Error(t('pet.noModelForAsk'));

    const ac = new AbortController();
    const timer = window.setTimeout(() => ac.abort(), 60_000);
    let text = '';

    try {
      for await (const ev of bufferedResponse({
        protocol: card.protocol,
        baseUrl: card.baseUrl,
        apiKey: card.apiKey,
        modelId: card.modelId,
        messages: [
          { role: 'system', content: petSystemPrompt('bubble') },
          { role: 'user', content: prompt },
        ],
        tools: [],
        maxOutputTokens: Math.min(card.maxOutputTokens || 512, 800),
        signal: ac.signal,
      }, '宠物对话', useApp.getState().settings.networkRecovery !== false)) {
        if (ev.type === 'text') text += ev.text;
        if (ev.type === 'done' && ev.text) text = ev.text;
      }
    } finally {
      window.clearTimeout(timer);
    }

    const out = text.trim();
    if (!out) throw new Error(t('pet.emptyReply'));
    return out;
  };

  /** 念读：只有配置了 TTS 且启用时才发声 */
  const maybeSpeak = (text: string) => {
    const P = settings.pet;
    if (P.ttsEngine === 'none') return;
    if (!shouldSpeak(text, P.ttsMaxLength)) return;
    // 走引擎分发：系统 TTS 或火山，失败时给出提示而不是静默
    void speakWithEngine(text).then((r) => {
      if (!r.ok) {
        useApp.getState().toast('error', t('pet.ttsFailed', { err: r.error ?? '' }));
      }
    });
  };

  const askPet = async () => {
    setMenuOpen(false);
    setAnim('happy');
    setBubble('…');
    try {
      const reply = await askModel(t('pet.askPrompt'));
      setBubble(reply);
      maybeSpeak(reply);
    } catch (e) {
      // 没配模型时给一句确定性的提示，而不是报错糊在脸上
      setBubble(e instanceof Error ? e.message : String(e));
    }
  };

  return (
    <>
      {bubble && (
        <div
          style={{
            position: 'fixed',
            left: clamp(anchor.x - 88, 8, window.innerWidth - 300),
            top: clamp(anchor.y - 92, 8, window.innerHeight),
            width: 260,
            background: 'var(--bg-elev2)',
            border: '1px solid var(--border)',
            borderRadius: 10,
            padding: '10px 12px',
            fontSize: 13,
            boxShadow: '0 8px 26px rgba(0,0,0,0.35)',
            zIndex: 900,
            display: 'flex',
            gap: 8,
          }}
        >
          <span style={{ flex: 1 }}>{bubble}</span>
          <button
            className="icon-btn"
            onClick={() => setBubble(null)}
            style={{ flexShrink: 0 }}
          >
            <X size={12} />
          </button>
        </div>
      )}

      <div
        onPointerEnter={() => {
          void live2dBridge.current?.playMotion('Flick');
        }}
        onPointerLeave={() => {
          void live2dBridge.current?.playMotion('FlickDown');
        }}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onContextMenu={(e) => {
          e.preventDefault();
          // 模态开着时不该还能冒出菜单（而且它本来就被遮罩盖住）
          if (chatOpen) return;
          setMenuOpen(true);
        }}
        onDoubleClick={() => setAnim('happy')}
        title={t('pet.dragHint')}
        style={{
          position: 'fixed',
          // 聊天时固定站位（对话条上方、靠左），平时跟随拖拽位置
          ...(chatOpen
            ? chatPos
              ? { left: chatPos.x, top: chatPos.y }
              : { left: '4vw', bottom: 'calc(25vh + 8px)' }
            : pos
              ? { left: anchor.x, top: anchor.y }
              : { right: 40, bottom: 20 }),
          width: W,
          height: H,

          cursor: chatOpen ? 'default' : dragging ? 'grabbing' : 'grab',
          // 拖拽中必须自己收事件（指针捕获在立绘上），别穿透
          pointerEvents: chatOpen && passthrough && !dragging ? 'none' : undefined,
          // 聊天的遮罩是 950；立绘要站在它上面
          zIndex: chatOpen ? 960 : 800,
          transform: dragging ? 'scale(1.05)' : 'scale(1)',
          transition: 'transform 0.12s',
          userSelect: 'none',
          touchAction: 'none',
        }}
      >
        {showLive2d && l2d && (
          <div
            style={
              chatOpen
                ? {
                    transform: `scale(${chatScale})`,
                    transformOrigin: 'bottom left',
                    filter: 'drop-shadow(0 18px 40px rgba(0,0,0,0.55))',
                  }
                : undefined
            }
          >
            <Live2dCanvas dir={l2d.dir} manifest={l2d.manifest} width={LIVE2D_W} height={LIVE2D_H} />
          </div>
        )}
        {/* 模型没加载出来时不能什么都不画：桌宠会变成看不见也点不到 */}
        {wantLive2d && !l2d && (
          <div
            style={{
              width: 120,
              height: 120,
              borderRadius: 16,
              border: '1px dashed var(--border)',
              background: 'var(--bg-elev2)',
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              justifyContent: 'center',
              gap: 6,
              fontSize: 12,
              color: 'var(--text-faint)',
              textAlign: 'center',
              padding: 8,
            }}
          >
            <span style={{ fontSize: 26 }}>🐾</span>
            <span>{t('pet.avatarLoading')}</span>
          </div>
        )}
      </div>

      {chatOpen && <PetChatModal onClose={() => setChatOpen(false)} />}

      {menuOpen && (
        <>
          <div
            style={{ position: 'fixed', inset: 0, zIndex: 901 }}
            onClick={() => setMenuOpen(false)}
            onContextMenu={(e) => {
              e.preventDefault();
              setMenuOpen(false);
            }}
          />
          <div
            style={{
              position: 'fixed',
              // 菜单贴着宠物右侧，不飘远
              left: clamp(anchor.x + W - 20, 8, Math.max(8, window.innerWidth - 200)),
              top: clamp(anchor.y + 24, 8, Math.max(8, window.innerHeight - 220)),
              width: 190,
              background: 'var(--bg-elev)',
              border: '1px solid var(--border)',
              borderRadius: 10,
              padding: 6,
              zIndex: 902,
              boxShadow: '0 10px 30px rgba(0,0,0,0.45)',
            }}
          >


            <div style={{ height: 1, background: 'var(--border)', margin: '4px 0' }} />
            <button
              className="ghost"
              style={{ width: '100%', justifyContent: 'flex-start', display: 'flex' }}
              onClick={() => {
                setMenuOpen(false);
                setChatOpen(true);
              }}
            >
              {t('pet.chatTogether')}
            </button>
            <button
              className="ghost"
              style={{ width: '100%', justifyContent: 'flex-start', display: 'flex' }}
              onClick={() => void askPet()}
            >
              {t('pet.saySomething')}
            </button>
            <button
              className="ghost"
              style={{ width: '100%', justifyContent: 'flex-start', display: 'flex' }}
              onClick={() => void hide()}
            >
              {t('pet.hide')}
            </button>
          </div>
        </>
      )}
    </>
  );
}

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

const LINE_KEYS = ['pet.line1', 'pet.line2', 'pet.line3', 'pet.line4', 'pet.line5'];

function pickLine(tr: (k: string) => string): string {
  const key = LINE_KEYS[Math.floor(Math.random() * LINE_KEYS.length)] ?? LINE_KEYS[0]!;
  return tr(key);
}
