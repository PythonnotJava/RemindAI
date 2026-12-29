// 应用骨架：导航 + 页面路由 + 全局快捷键 + 关窗三选
//
// 导航项：相比 V1 的 11 项，删除专家/历史/工具/协作 4 项，新增技能页，
// 其余全部保留：对话 / 模型 / 记忆 / 知识库 / MCP / 技能 / API 服务 / 日志 / 宠物 / 设置

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { NoticeCenter } from '@/ui/components/NoticeCenter';
import { call } from '@/ui/api';
import { setDebugEnabled } from '@/core/debug';
import { logInfo } from '@/core/log';
import { listen } from '@tauri-apps/api/event';
import { useApp } from '@/state/store';
import { useSyncLocale, useT } from '@/ui/i18n';
import { useOnlineBridge } from '@/ui/onlineBridge';
import { useApiBridge } from '@/ui/apiBridge';
import { matchesCombo } from '@/core/shortcuts';
import { ChatPage } from '@/ui/pages/ChatPage';
import { ModelsPage } from '@/ui/pages/ModelsPage';
import { SettingsPage } from '@/ui/pages/SettingsPage';
import { PetPage } from '@/ui/pages/PetPage';
import { MemoryPage } from '@/ui/pages/MemoryPage';
import { KnowledgePage } from '@/ui/pages/KnowledgePage';
import { McpPage } from '@/ui/pages/McpPage';
import { SkillsPage } from '@/ui/pages/SkillsPage';
import { PluginsPage } from '@/ui/pages/PluginsPage';
import { enabledThemes, resolveTheme } from '@/plugins/themes';
import { ServerPage } from '@/ui/pages/ServerPage';
import { LogsPage } from '@/ui/pages/LogsPage';
import { FloatingPet } from '@/ui/components/FloatingPet';
import { Toasts } from '@/ui/components/Toasts';
import { ScreenshotEditor } from '@/ui/components/ScreenshotEditor';
import {
  MessageSquare,
  Cpu,
  Brain,
  BookOpen,
  Plug,
  Puzzle,
  Sparkles,
  Radio,
  ScrollText,
  Cat,
  Settings as Cog,
  GripVertical,
} from 'lucide-react';
import { scaleOf } from '@/core/ui_scale';

type Tab =
  | 'chat'
  | 'models'
  | 'memory'
  | 'knowledge'
  | 'mcp'
  | 'skills'
  | 'plugins'
  | 'server'
  | 'logs'
  | 'pet'
  | 'settings';

const TAB_DEFS: Array<{ id: Tab; labelKey: string; icon: typeof MessageSquare }> = [
  { id: 'chat', labelKey: 'nav.chat', icon: MessageSquare },
  { id: 'models', labelKey: 'nav.models', icon: Cpu },
  { id: 'memory', labelKey: 'nav.memory', icon: Brain },
  { id: 'knowledge', labelKey: 'nav.knowledge', icon: BookOpen },
  { id: 'mcp', labelKey: 'nav.mcp', icon: Plug },
  { id: 'skills', labelKey: 'nav.skills', icon: Sparkles },
  { id: 'plugins', labelKey: 'nav.plugins', icon: Puzzle },
  { id: 'server', labelKey: 'nav.server', icon: Radio },
  { id: 'logs', labelKey: 'nav.logs', icon: ScrollText },
  { id: 'pet', labelKey: 'nav.pet', icon: Cat },
  { id: 'settings', labelKey: 'nav.settings', icon: Cog },
];

/** 按用户保存的顺序重排；未知项按默认顺序补在末尾，缺失项自动忽略 */
export function orderTabs(order: string[]): typeof TAB_DEFS {
  if (!order || order.length === 0) return TAB_DEFS;
  const byId = new Map(TAB_DEFS.map((t) => [t.id, t]));
  const out: typeof TAB_DEFS = [];
  for (const id of order) {
    const def = byId.get(id as Tab);
    if (def) {
      out.push(def);
      byId.delete(id as Tab);
    }
  }
  // 新增的页面（旧配置里没有）按默认顺序补上，不能被藏起来
  for (const def of TAB_DEFS) {
    if (byId.has(def.id)) out.push(def);
  }
  return out;
}

/** 页面注册表：id → 渲染函数 */
const PAGES: Array<{ id: Tab; render: () => JSX.Element }> = [
  { id: 'chat', render: () => <ChatPage /> },
  { id: 'models', render: () => <ModelsPage /> },
  { id: 'memory', render: () => <MemoryPage /> },
  { id: 'knowledge', render: () => <KnowledgePage /> },
  { id: 'mcp', render: () => <McpPage /> },
  { id: 'skills', render: () => <SkillsPage /> },
  { id: 'plugins', render: () => <PluginsPage /> },
  { id: 'server', render: () => <ServerPage /> },
  { id: 'logs', render: () => <LogsPage /> },
  { id: 'pet', render: () => <PetPage /> },
  { id: 'settings', render: () => <SettingsPage /> },
];

/**
 * 托盘联动。
 *
 * 托盘只能看到「在跑 / 没跑」，实际启停仍由前端做：
 * 配置（端口、令牌、白名单）存在前端，Rust 侧不持有业务配置。
 * 启动时用持久化过的那份配置，所以关掉窗口也能从托盘拉起来。
 */
/**
 * 随应用启动自动开启服务。
 *
 * 服务（尤其是给别人用的在线服务）本来就该在应用起来后自己就绪，
 * 每次手动点一下「启动」既多余又容易忘。
 * 是否自动由各自的 auto_start 决定，默认关。
 */
function useAutoStartServices(): void {
  useEffect(() => {
    void (async () => {
      try {
        const raw = await call<string>('store_read', { key: 'server_cfg' });
        if (!raw) return;
        const saved = JSON.parse(raw) as {
          api?: { auto_start?: boolean };
          online?: { auto_start?: boolean };
        };

        if (saved.api?.auto_start) {
          const st = await call<{ running: boolean }>('api_server_status');
          if (!st?.running) {
            await call('api_server_start', { config: saved.api });
          }
        }
        if (saved.online?.auto_start) {
          const st = await call<{ running: boolean }>('online_status');
          if (!st?.running) {
            await call('online_start', { config: saved.online });
          }
        }
      } catch {
        // 自动启动失败不该拦住应用启动，用户仍可在服务页手动开
      }
    })();
  }, []);
}

function useTrayBridge(setTab: (t: string) => void): void {
  const toast = useApp((s) => s.toast);
  const t = useT();

  useEffect(() => {
    let unlisten: (() => void) | null = null;
    let alive = true;

    const sync = async () => {
      try {
        const api = await call<{ running: boolean }>('api_server_status');
        const online = await call<{ running: boolean }>('online_status');
        await call('tray_set_checks', {
          api: !!api?.running,
          online: !!online?.running,
        });
      } catch {
        // 托盘没建好时忽略
      }
    };

    void (async () => {
      unlisten = await listen<string>('tray://action', (ev) => {
        void (async () => {
          const which = ev.payload;
          try {
            const raw = await call<string>('store_read', { key: 'server_cfg' });
            const saved = raw ? JSON.parse(raw) : {};
            if (which === 'toggle_api') {
              const st = await call<{ running: boolean }>('api_server_status');
              if (st?.running) {
                await call('api_server_stop');
                toast('success', t('app.apiStopped'));
              } else if (saved.api) {
                await call('api_server_start', { config: saved.api });
                toast('success', t('app.apiStarted'));
              } else {
                setTab('server');
                toast('info', t('app.apiNeedConfig'));
              }
            } else if (which === 'toggle_online') {
              const st = await call<{ running: boolean }>('online_status');
              if (st?.running) {
                await call('online_stop');
                toast('success', t('app.onlineStopped'));
              } else if (saved.online?.token) {
                await call('online_start', { config: saved.online });
                toast('success', t('app.onlineStarted'));
              } else {
                setTab('server');
                toast('info', t('app.onlineNeedConfig'));
              }
            }
            await sync();
          } catch (e) {
            toast('error', e instanceof Error ? e.message : String(e));
          }
        })();
      });
      if (!alive) unlisten?.();

      void sync();
      const timer = window.setInterval(() => void sync(), 5000);
      return () => window.clearInterval(timer);
    })();

    return () => {
      alive = false;
      unlisten?.();
    };
  }, [toast, setTab]);
}

export function App() {
  const ready = useApp((s) => s.ready);
  const bootstrap = useApp((s) => s.bootstrap);
  const themeMode = useApp((s) => resolveTheme(s.settings));
  const disabledPlugins = useApp((s) => s.settings.disabledBuiltinPlugins);
  const accentColor = useApp((s) => s.settings.accentColor);
  const petVisible = useApp((s) => s.settings.pet.visible);

  // 启动 / 改字号时立即应用页面缩放：设置页没打开过也要生效，
  // 否则重启后要先去一趟设置页才变大小。
  const customFontSize = useApp((s) => s.settings.customFontSize ?? 16);
  useEffect(() => {
    void call<boolean>('set_webview_zoom', { scale: scaleOf(customFontSize) }).catch(
      () => undefined,
    );
  }, [customFontSize]);
  const [petEpoch, setPetEpoch] = useState(0);
  const locale = useApp((s) => s.settings.locale);

  // 启动事件进日志表（数据根由 Rust 侧记录）
  useEffect(() => {
    logInfo('app', '界面就绪');
  }, []);


  // 调试模式开关同步给 Rust：开启时那边会分配控制台窗口
  const debugMode = useApp((s) => s.settings.debugMode);
  useEffect(() => {
    setDebugEnabled(Boolean(debugMode));
    void call('set_debug_mode', { enabled: Boolean(debugMode) }).catch(() => undefined);
  }, [debugMode]);
  const shortcuts = useApp((s) => s.settings.shortcuts);
  const navOrder = useApp((s) => s.settings.navOrder);
  const closeAction = useApp((s) => s.settings.closeAction);
  const closeAskDontRemind = useApp((s) => s.settings.closeAskDontRemind);
  const updateSettings = useApp((s) => s.updateSettings);
  const toast = useApp((s) => s.toast);

  // The supervisor needs a mounted UI and completed bootstrap, not merely a live process.
  useEffect(() => {
    if (!ready) return;
    const timer = window.setTimeout(() => {
      void call<string>('version_ready', { stable: false }).then(note => {
        if (note) toast('error', note);
      }).catch(() => undefined);
    }, 1500);
    const second = window.setTimeout(() => {
      void call<string>('version_ready', { stable: true }).catch(() => undefined);
    }, 12_000);
    return () => {
      window.clearTimeout(timer);
      window.clearTimeout(second);
    };
  }, [ready, toast]);

  const lastTab = useApp((s) => s.lastTab);
  const [tab, setTab] = useState<Tab>('chat');
  // 宠物页的预览面板会再建一个 Live2D 实例；在那边点过动作/表情之后回来，
  // 共享的 PIXI 状态已经被拆掉，桌宠就画不出来了（用户实测：点了
  // 「看板·动作调试」或「表情」再切回来，宠物消失）。
  // 与其去和库打架，不如离开宠物页后把它重挂一次 —— 拿一个干净的渲染器。
  const prevTabRef = useRef(tab);
  useEffect(() => {
    if (prevTabRef.current === 'pet' && tab !== 'pet') setPetEpoch((n) => n + 1);
    prevTabRef.current = tab;
  }, [tab]);
  const [shotOpen, setShotOpen] = useState(false);
  const [closeAsk, setCloseAsk] = useState(false);
  const [reordering, setReordering] = useState(false);
  const [splash, setSplash] = useState(true);
  const [splashFading, setSplashFading] = useState(false);
  const dragId = useRef<string | null>(null);
  const t = useT();

  useSyncLocale();
  // 在线访问：浏览器发来的对话请求在这里跑 Agent
  useOnlineBridge();
  // API 服务：HTTP 请求的 Agent 执行也在这里
  useApiBridge();
  // 托盘里的服务开关
  useAutoStartServices();
  useTrayBridge((t) => setTab(t as Tab));

  useEffect(() => {
    void bootstrap();
  }, [bootstrap]);

  // 恢复上次停留的标签页（只做一次，之后由用户点击决定）
  const restoredTab = useRef(false);
  useEffect(() => {
    if (!ready || restoredTab.current) return;
    restoredTab.current = true;
    if (lastTab && TAB_DEFS.some((t) => t.id === lastTab)) setTab(lastTab as Tab);
  }, [ready, lastTab]);

  // 启动闪屏：先停 350ms 再淡出 280ms，然后移除。
  // 时间刻意压得短 —— 闪屏是为了盖住 WebView 首帧白闪，不是给人看的动画。
  useEffect(() => {
    if (!ready) return;
    const fadeTimer = window.setTimeout(() => setSplashFading(true), 350);
    const goneTimer = window.setTimeout(() => setSplash(false), 350 + 280);
    return () => {
      window.clearTimeout(fadeTimer);
      window.clearTimeout(goneTimer);
    };
  }, [ready]);

  // 全局快捷键：按设置里的绑定匹配（默认 Ctrl+Shift+S 区域截图）
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (matchesCombo(e, shortcuts.screenshot)) {
        e.preventDefault();
        setShotOpen(true);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [shortcuts.screenshot]);

  // 强调色
  useEffect(() => {
    const map: Record<string, string> = {
      violet: '#8b7cf6',
      green: '#3fb950',
      blue: '#4c8dff',
      cyan: '#2ec4b6',
      dusk: '#ff8c42',
    };
    document.documentElement.style.setProperty('--accent', map[accentColor] ?? map.violet!);
  }, [accentColor]);

  // 关窗请求：根据设置的策略决定弹窗、最小化还是直接退出
  const handleCloseRequest = useCallback(async () => {
    if (closeAction === 'exit') {
      await call('app_exit').catch(() => undefined);
      return;
    }
    if (closeAction === 'tray' || closeAskDontRemind) {
      await call('app_minimize_to_tray').catch(() => undefined);
      return;
    }
    setCloseAsk(true);
  }, [closeAction, closeAskDontRemind]);

  useEffect(() => {
    let unlisten: (() => void) | null = null;
    let disposed = false;
    void (async () => {
      unlisten = await listen('app://close-requested', () => {
        void handleCloseRequest();
      });
      if (disposed) unlisten?.();
    })();
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [handleCloseRequest]);

  // 主题：跟随系统时监听系统变化
  useEffect(() => {
    const apply = () => {
      const prefersDark = window.matchMedia('(prefers-color-scheme: dark)').matches;
      const effective = themeMode === 'system' ? (prefersDark ? 'dark' : 'light') : themeMode;
      const prev = document.documentElement.dataset.theme;
      if (prev && prev !== effective) {
        // 有 View Transitions 就用它做圆形揭示，否则加个短暂淡入兜底
        const anyDoc = document as Document & {
          startViewTransition?: (cb: () => void) => unknown;
        };
        if (typeof anyDoc.startViewTransition === 'function') {
          anyDoc.startViewTransition(() => {
            document.documentElement.dataset.theme = effective;
          });
          return;
        }
        document.documentElement.classList.add('theme-switching');
        window.setTimeout(
          () => document.documentElement.classList.remove('theme-switching'),
          320,
        );
      }
      document.documentElement.dataset.theme = effective;
    };
    apply();
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    mq.addEventListener('change', apply);
    return () => mq.removeEventListener('change', apply);
  }, [themeMode]);

  const tabs = useMemo(() => orderTabs(navOrder), [navOrder]);

  // 记录访问过的页面（首次进入才挂载）
  const [visited, setVisited] = useState<Set<Tab>>(() => new Set<Tab>(['chat']));
  /** 点是导航栏 logo 会放大展示（彩蛋） */
  const [logoEgg, setLogoEgg] = useState(false);
  useEffect(() => {
    setVisited((prev) => (prev.has(tab) ? prev : new Set(prev).add(tab)));
  }, [tab]);

  const onDrop = (targetId: string) => {
    const from = dragId.current;
    dragId.current = null;
    if (!from || from === targetId) return;

    const ids = tabs.map((x) => x.id as string);
    const fromIdx = ids.indexOf(from);
    const toIdx = ids.indexOf(targetId);
    if (fromIdx < 0 || toIdx < 0) return;

    ids.splice(toIdx, 0, ...ids.splice(fromIdx, 1));
    updateSettings({ navOrder: ids });
  };

  if (!ready) {
    return (
      <div className="splash">
        <img src="/logo.png" alt="RemindAI" />
      </div>
    );
  }

  return (
    <div className="app-shell">
      {enabledThemes(disabledPlugins).map(theme => (
        <style key={theme.id} data-plugin={theme.id}>{theme.css}</style>
      ))}
      {/* 界面缩放（字号）只作用在这里；桌宠和模态留在外面，
          否则 fixed 定位会跟着缩放，坐标和窗口对不上 */}
      <div className="ui-scale">
      <nav className="nav-rail">
        <div
          className="nav-logo"
          title={t('app.logoEggHint')}
          onClick={() => setLogoEgg(true)}
          style={{ cursor: 'pointer' }}
        >
          <img src="/logo.png" alt="RemindAI" />
        </div>
        <div className="nav-tabs">
          {tabs.map((item) => {
            const Icon = item.icon;
            const label = t(item.labelKey);
            return (
              <button
                key={item.id}
                className={`nav-item ${tab === item.id ? 'active' : ''}${reordering ? ' reordering' : ''}`}
                onClick={() => {
                  if (reordering) return;
                  setTab(item.id);
                  useApp.setState({ lastTab: item.id });
                  void import('@tauri-apps/api/core').then((m) =>
                    m.invoke('store_write', {
                      key: 'ui_state',
                      value: JSON.stringify({
                        sessionId: useApp.getState().activeSessionId,
                        workspaceId: useApp.getState().activeWorkspaceId,
                        tab: item.id,
                      }),
                    }),
                  ).catch(() => undefined);
                }}
                title={reordering ? t('nav.dragHint') : label}
                draggable={reordering}
                onDragStart={() => {
                  dragId.current = item.id;
                }}
                onDragOver={(e) => {
                  if (reordering) e.preventDefault();
                }}
                onDrop={() => onDrop(item.id)}
              >
                <Icon size={17} />
                <span>{label}</span>
              </button>
            );
          })}
        </div>

        {/* 通知收集栈：所有页面的通知都汇到这里 */}
        <NoticeCenter />

        {/* 排序开关：平时隐藏，避免误拖 */}
        <button
          className={`nav-item nav-reorder ${reordering ? 'active' : ''}`}
          onClick={() => setReordering((v) => !v)}
          title={reordering ? t('nav.doneReorder') : t('nav.reorder')}
        >
          <GripVertical size={15} />
          <span>{reordering ? t('nav.done') : t('nav.reorder')}</span>
        </button>
      </nav>

      {/*
        页面常驻：进过一次就保留实例，切走只是隐藏。
        这样切回来时输入框草稿、滚动位置、尚未提交的选择都还在，
        和 V1 的 IndexedStack 行为一致。
        没进过的页面不挂载，避免启动时把所有页面的数据都拉一遍。
      */}
      <div className="tab-stage">
        {PAGES.filter((pg) => visited.has(pg.id)).map((pg) => (
          <div
            key={pg.id}
            className="tab-pane"
            style={{ display: tab === pg.id ? 'contents' : 'none' }}
            aria-hidden={tab !== pg.id}
          >
            {pg.render()}
          </div>
        ))}
      </div>
      </div>

      {/*
        浮动宠物：只在对话页「显示」，但一直保持挂载。
        之前 tab 一离开就卸载，切回来要重走一遍 IPC 读模型
        （几 MB 的 base64）+ 新建 WebGL 上下文，每次切页都卡一下。
        隐藏用 display:none，模型和状态都留着。
      */}
      {/*
        浮动桌宠：只在对话页出现。
        宠物页要渲染自己的「看板」预览，两个 Live2D 实例同时跑会各开一个
        WebGL 上下文 —— 桌宠每次切页还会重建，积累到浏览器上限就会把
        旧上下文顶掉，表现就是看板/桌宠突然变空白。所以宠物页直接不挂它。
      */}
      {petVisible && tab !== 'pet' && (
        <div
          style={
            tab === 'chat'
              ? undefined
              : {
                  // 不能用 display:none：画布尺寸会塌成 0×0，
                  // WebGL 那边就不再重绘，切回对话页只剩一片空白
                  // （实测：宠物直接消失，切页前是好的）。
                  // visibility 隐藏不参与命中测试，也不改变布局尺寸。
                  visibility: 'hidden',
                  pointerEvents: 'none',
                }
          }
          aria-hidden={tab !== 'chat'}
        >
          <FloatingPet key={petEpoch} />
        </div>
      )}

      {shotOpen && (
        <ScreenshotEditor
          onClose={() => setShotOpen(false)}
          onSaved={(p) => toast('success', t('shot.saved', { path: p }))}
        />
      )}

      {closeAsk && (
        <div className="modal-mask" onClick={() => setCloseAsk(false)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <h3>{t('close.title')}</h3>
            <div className="modal-desc">{t('close.body')}</div>
            <label className="check-row">
              <input
                type="checkbox"
                checked={closeAskDontRemind}
                onChange={(e) => updateSettings({ closeAskDontRemind: e.target.checked })}
              />
              {t('close.dontAsk')}
            </label>
            <div className="modal-actions">
              <button onClick={() => setCloseAsk(false)}>{t('common.cancel')}</button>
              <button
                onClick={async () => {
                  setCloseAsk(false);
                  await call('app_minimize_to_tray').catch(() => undefined);
                }}
              >
                {t('close.toTray')}
              </button>
              <button
                className="danger"
                onClick={async () => {
                  await call('app_exit').catch(() => undefined);
                }}
              >
                {t('close.exit')}
              </button>
            </div>
          </div>
        </div>
      )}

      {splash && (
        <div className={`splash${splashFading ? ' fading' : ''}`} aria-hidden="true">
          <img src="/logo.png" alt="" />
        </div>
      )}

      <Toasts />
      {logoEgg && (
        <div
          className="logo-egg"
          onClick={() => setLogoEgg(false)}
          onKeyDown={(e) => e.key === 'Escape' && setLogoEgg(false)}
          tabIndex={0}
          autoFocus
        >
          {/* 彩蛋图分中英两版，跟着界面语言切换 */}
          <img
            src={locale === 'en' ? '/logo_egg_en.png' : '/logo_egg_zh.png'}
            alt="RemindAI"
          />
          <div className="logo-egg-caption">{t('app.logoEggCaption')}</div>
        </div>
      )}
    </div>
  );
}

