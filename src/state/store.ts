// 全局状态 —— zustand 单 store
//
// 为什么用单 store：这个应用的状态耦合很紧（当前工作区影响会话、影响技能、
// 影响工具权限），拆多个 store 会带来大量跨 store 同步。单一 store + selector 更稳。

import { create } from 'zustand';
import type { Approval } from './chat_task';
import { clearSummary } from './session_summary';
import { archiveKey, branchPlacement, replaceHistory, sessionTree, versionOf } from './branches';
import type {
  AppSettings,
  AgentEvent,
  Message,
  ModelCard,
  Session,
  Workspace,
  ToolProbe,
  ToolCall,
} from '@/core/types';
import { api } from '@/ui/api';
import type { SkillLink } from '@/ui/api';
import { t } from '@/core/i18n';
import { log } from '@/core/log';
import {
  buildBackup,
  planRestore,
  readBackup,
  suggestBackupFileName,
  writeBackup,
} from '@/state/backup';

export interface ToastItem {
  id: string;
  kind: 'info' | 'success' | 'error';
  text: string;
}

interface AppState {
  // ── 数据 ──
  workspaces: Workspace[];
  sessions: Session[];
  messages: Message[];
  skills: SkillLink[];
  /** 当前列表里哪些属于内置技能（内置的不可卸载） */
  builtinSkillNames: string[];
  /** 当前列表里哪些属于用户导入的全局技能 */
  userSkillNames: string[];
  /** sessionId -> 选中的知识库 id 列表（会话级） */
  sessionKbIds: Record<string, string[]>;
  modelCards: ModelCard[];
  settings: AppSettings;
  /**
   * 每台 MCP 服务器最后一次连接失败的原因（serverId → 信息）。
   *
   * 放 store 而不是页面本地：启动时的自动连接失败发生在页面挂载之前，
   * 只写日志的话用户到 MCP 页只看到"未连接"，永远不知道是 Key 错了还是命令没装。
   */
  mcpErrors: Record<string, { message: string; at: string }>;
  setMcpError: (serverId: string, message: string | null) => void;

  // ── 选中态 ──
  activeWorkspaceId: string | null;
  activeSessionId: string | null;
  /** 上次停留的标签页，启动时恢复 */
  lastTab: string;

  // ── 运行时 ──
  /**
   * 兼容字段：**当前活动会话**的运行状态。
   * 真正的事实来源是按会话分的 `runs`（下面那个），这里只是给界面
   * 少改代码用的镜像 —— 切会话时会从 runs 里重新同步。
   */
  running: boolean;
  streamingText: string;
  streamingReasoning: string;
  /**
   * 活动会话正在跑的工具调用（镜像字段，来源见 `runs[sid].toolCalls`）。
   *
   * 为什么要有它：运行中的那条 assistant 消息 `content` 还是空的，
   * 消息列表会把它藏起来（见 MessageList 的 running 分支），
   * 于是"边思考边调工具"时工具卡一直不出现 —— 只能等整轮结束才一次性冒出来。
   * 界面需要一份「当场就能画」的调用列表。
   */
  streamingToolCalls: ToolCall[];
  /**
   * 按会话分的运行态：工作目录 A 的任务还在跑时，可以切到 B 再开一个，
   * 两边互不干扰（各自有 abort、各自的流式文本）。
   */
  runs: Record<string, SessionRun>;
  /** 每个会话的消息（事实来源；`messages` 是活动会话的镜像） */
  messagesBySession: Record<string, Message[]>;
  toasts: ToastItem[];
  ready: boolean;

  // ── 动作 ──
  /**
   * 每个工作区上次停在哪个会话（工作区 id → 会话 id）。
   *
   * `ui_state` 里那份是「全局最后一次」，只够重启时回到原处；
   * A→B→A 这种来回切需要每个工作区各自的记忆点，否则切回来永远是
   * 「未选择对话」，得去侧栏里翻。
   */
  lastSessionByWs: Record<string, string>;

  /** 外部工具链探测结果（设置页 / 提示词 / env_probe 共用） */
  toolchain: ToolProbe[];
  /** 上次探测时间（毫秒时间戳），0 表示没测过 */
  toolchainAt: number;
  /** 重新探测；force 跳过缓存。返回最新结果 */
  refreshToolchain: (force?: boolean) => Promise<ToolProbe[]>;

  bootstrap: () => Promise<void>;
  importWorkspace: (path: string) => Promise<void>;
  renameWorkspace: (id: string, name: string) => Promise<void>;
  removeWorkspace: (id: string) => Promise<void>;
  selectWorkspace: (id: string, target?: { sessionId: string } | { create: true }) => Promise<void>;

  createSession: (workspaceId: string) => Promise<string>;
  /**
   * 从父会话分叉出一个新会话（分支）：默认共享历史快照，也可显式选择摘要；
   * 命名「分支 n」/ 不可删除 / 父会话删除时级联删除。返回新会话 id。
   */
  createBranch: (parentId: string, inheritedSummary?: string, memo?: Session['forkMemo']) => Promise<string | null>;
  selectSession: (id: string) => Promise<void>;
  renameSession: (id: string, title: string) => Promise<void>;
  /** 局部更新会话字段（切换模型卡等） */
  updateSession: (id: string, patch: Partial<Session>) => void;
  deleteSession: (id: string) => Promise<void>;

  appendMessage: (m: Message) => void;
  updateLastAssistant: (patch: Partial<Message>) => void;
  setMessages: (list: Message[]) => void;
  /** 往指定会话追加消息（不要求它是当前活动会话） */
  appendMessageTo: (sessionId: string, m: Message) => void;
  /**
   * 把一条消息插到指定消息**前面**（找不到就追加到末尾）。
   *
   * 「任务进行中插入」的展示位置靠它：插话要落在主对话之后、这一轮的输出之前
   * （见 MessageList 的渲染顺序），而不是等跑完挂在整条回复后面。
   */
  insertMessageBeforeIn: (sessionId: string, beforeId: string, m: Message) => void;
  /** 指定消息 ID 时只更新该条，已被删除则放弃写入。 */
  updateLastAssistantIn: (sessionId: string, patch: Partial<Message>, assistantId?: string) => void;
  /** 更新某个会话的运行态；活动会话会同步到兼容字段 */
  setRun: (sessionId: string, patch: Partial<SessionRun>, expectedRunId?: string) => void;
  /** 删除单条消息 */
  deleteMessage: (id: string) => void;
  /** 修改单条消息（编辑用户消息用） */
  updateMessage: (id: string, patch: Partial<Message>) => void;
  /**
   * 从某条消息起截断（含该条）。
   * 重新生成时用它丢掉旧的助手回复，再重跑一轮。
   */
  truncateFrom: (id: string) => void;
  removeSkill: (name: string) => Promise<void>;
  /** 重新读取当前工作区的技能列表 */
  refreshSkills: () => Promise<void>;

  /** 备份当前工作区的全部会话到工作区根目录下的 JSON 文件 */
  setSessionKbIds: (sessionId: string, ids: string[]) => void;
  backupWorkspace: (workspaceId: string) => Promise<string | null>;
  /** 从 JSON 文件恢复会话（只增不删） */
  restoreWorkspace: (workspaceId: string, fileName: string) => Promise<void>;

  saveModelCard: (card: ModelCard) => Promise<void>;
  deleteModelCard: (id: string) => Promise<void>;
  setDefaultModelCard: (id: string) => Promise<void>;

  updateSettings: (patch: Partial<AppSettings>) => Promise<void>;

  setRunning: (v: boolean) => void;
  setStreaming: (text: string, reasoning: string) => void;
  toast: (kind: ToastItem['kind'], text: string) => void;
  dismissToast: (id: string) => void;
}

const DEFAULT_SETTINGS: AppSettings = {
  searchCount: 5,
  debugMode: false,
  enabledUserSkills: [],
  petLive2dModel: 'hiyori_free',
  // 内置技能默认开启：装好就能用，不需要用户去找
  enabledBuiltinSkills: ['skill-creator'],
  // V2 关键变更：默认「完全模式」，不再依赖每个工作区的 memory.json
  permissionMode: 'full',
  alwaysAllowTools: [],
  headlessAutoApprove: false,
  // 无人值守模式默认开：预算用尽自动继续，不用人守着点「继续」
  unattendedMode: true,
  networkRecovery: true,
  themeMode: 'system',
  disabledBuiltinPlugins: [],
  locale: 'zh',
  compactionFidelity: 'balanced',
  notifyOnBlur: true,
  enterAction: 'send',
  imageModelCardId: '',
  workspacePanelCollapsed: false,
  loopMaxTurns: 400,
  loopMaxToolCalls: 2000,
  loopMaxTokens: 20000000,
  accentColor: 'violet',
  customFontFamily: '',
  customFontSize: 14,
  monoFontFamily: '',
  closeAction: 'ask',
  closeAskDontRemind: false,
  shortcuts: { screenshot: 'Ctrl+Shift+S' },
  navOrder: [],
  // 手机解锁 PIN：空 = 没填（adb_unlock 就没有 PIN 可用）
  androidUnlockPin: '',
  embedding: {
    baseUrl: '',
    apiKey: '',
    model: '',
    memoryStore: false,
    memoryRecall: false,
    // 默认 2GB，超出按队列清理最旧的记忆
    memoryQuotaMB: 2048,
    // 空 = 自动挑一张嵌入卡
    embeddingCardId: '',
  },
  search: {
    provider: 'none',
    tavilyKey: '',
    braveKey: '',
    baiduKey: '',
  },
  mcpServers: [],
  pet: {
    visible: true,
    modelCardId: '',
    ttsEngine: 'none',
    volcanoApiKey: '',
    volcanoVoiceType: '',
    speechRate: 0,
    loudness: 0,
    ttsMaxLength: 80,
    bubbleAutoCloseSec: 12,
    autoWalk: true,
    walkSpeed: 22,
    customInstructions: [],
    personality: '',
  },
};

const uid = () => `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;

/** 从 Rust 侧读一个 JSON 存储槽 */
async function loadSlot<T>(key: string, fallback: T): Promise<T> {
  try {
    const raw = await api.storeRead(key);
    if (!raw) return fallback;
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

async function saveSlot(key: string, value: unknown): Promise<void> {
  try {
    await api.storeWrite(key, JSON.stringify(value));
  } catch {
    // 持久化失败不该打断主流程
  }
}

/** 一个会话的运行时状态 */
export interface SessionRun {
  reconnectAt?: number;
  reconnectAttempt?: number;
  phase?: import('./chat_task').RunPhase;
  runId?: string;
  approval?: Approval | null;
  budget?: Extract<AgentEvent, { type: 'budget' }> | null;
  budgetStopped?: boolean;
  running: boolean;
  /** 流式正文（已节流后的快照） */
  text: string;
  reasoning: string;
  /** 本轮已发起的工具调用；没有 result 表示还在跑 */
  toolCalls?: ToolCall[];
  startedAt: number;
}

function discardSessions(state: AppState, ids: Iterable<string>) {
  const runs = { ...state.runs };
  const grants = { ...state.settings.toolGrantsBySession };
  for (const id of ids) {
    void clearSummary(id);
    delete runs[id];
    delete grants[id];
  }
  return { runs, settings: { ...state.settings, toolGrantsBySession: grants } };
}

// 快速切换时，只允许最后一次导航的异步读取更新当前视图。
let navigation = 0;
export const useApp = create<AppState>((set, get) => ({
  workspaces: [],
  mcpErrors: {},
  sessions: [],
  messages: [],
  skills: [],
  builtinSkillNames: [],
  userSkillNames: [],
  sessionKbIds: {},
  modelCards: [],
  settings: DEFAULT_SETTINGS,

  activeWorkspaceId: null,
  activeSessionId: null,
  lastTab: 'chat',

  running: false,
  streamingText: '',
  streamingReasoning: '',
  streamingToolCalls: [],
  runs: {},
  messagesBySession: {},
  toasts: [],
  lastSessionByWs: {},
  toolchain: [],
  toolchainAt: 0,
  ready: false,

  async refreshToolchain(force = false) {
    try {
      const list = await api.detectToolchain(force);
      const at = Date.now();
      set({ toolchain: list, toolchainAt: at });
      // 存一份快照：下次启动直接读，不用再探
      void saveSlot('toolchain', { at, list });
      return list;
    } catch {
      return get().toolchain;
    }
  },

  async bootstrap() {
    const [rawWorkspaces, sessions, modelCards, settings] = await Promise.all([
      api.listWorkspaces().catch(() => []),
      loadSlot<Session[]>('sessions', []),
      loadSlot<ModelCard[]>('model_cards', []),
      loadSlot<AppSettings>('settings', DEFAULT_SETTINGS),
    ]);

    const workspaces: Workspace[] = rawWorkspaces.map((w) => ({
      id: w.id,
      name: w.name,
      path: w.path,
      createdAt: w.created_at,
      lastOpenedAt: w.last_opened_at,
    }));

    // 合并默认值，兼容旧版本缺字段
    const merged: AppSettings = {
      ...DEFAULT_SETTINGS,
      ...settings,
      embedding: { ...DEFAULT_SETTINGS.embedding, ...(settings?.embedding ?? {}) },
      search: { ...DEFAULT_SETTINGS.search, ...(settings?.search ?? {}) },
      mcpServers: settings?.mcpServers ?? [],
      pet: { ...DEFAULT_SETTINGS.pet, ...(settings?.pet ?? {}) },
    };

    // 恢复上次停留在哪个会话：重启后直接回到原处，
    // 而不是每次都落在「未选择对话」上再点两下。
    const last = await loadSlot<{
      sessionId?: string;
      workspaceId?: string;
      tab?: string;
      lastSessionByWs?: Record<string, string>;
    }>('ui_state', {});
    // 读回「每个工作区各自停在哪个会话」
    set({ lastSessionByWs: last.lastSessionByWs ?? {} });
    const lastWs = workspaces.find((w) => w.id === last.workspaceId) ?? workspaces[0];
    // 三级兜底：全局最后一条 → 这个工作区自己的记忆点 → 该工作区最近的会话。
    // 少了后两级时，只要 ui_state 里那次是别的目录的会话，重启就落在
    // 「未选择对话」上，看着像「之前的对话没了」（其实还在侧栏里）。
    const remembered = last.lastSessionByWs?.[lastWs?.id ?? ''] ?? '';
    const lastSession =
      sessions.find((x) => x.id === last.sessionId && x.workspaceId === lastWs?.id) ??
      sessions.find((x) => x.id === remembered && x.workspaceId === lastWs?.id) ??
      sessions
        .filter((x) => x.workspaceId === lastWs?.id)
        .sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1))[0];

    // 自动连接所有启用中的 MCP 服务器 —— 必须在 ready 之前。
    //
    // 连接只存在 Rust 内存里：如果放到页面挂载之后再连，MCP 页会显示"连接"、
    // 对话第一轮也拿不到工具（之前就是这个顺序问题）。
    try {
      const ids = await api.mcpConnectedIds();
      const connected = new Set(Array.isArray(ids) ? ids : []);
      for (const cfg of merged.mcpServers ?? []) {
        if (cfg.enabled === false || connected.has(cfg.id)) continue;
        try {
          await api.mcpConnect({
            id: cfg.id,
            name: cfg.name,
            transport: cfg.transport,
            command: cfg.command ?? '',
            args: cfg.args ?? [],
            env: cfg.env ?? {},
            cwd: cfg.cwd ?? '',
            url: cfg.url ?? '',
            headers: cfg.headers ?? {},
            enabled: true,
          });
        } catch (e) {
          // 连不上必须把原因留下来：否则 MCP 页只显示"未连接"，
          // 用户分不清是 Key 错、命令没装，还是端口不通。
          const msg = e instanceof Error ? e.message : String(e);
          get().setMcpError(cfg.id, msg);
          log('warn', 'mcp', `启动时自动连接 ${cfg.name || cfg.id} 失败：${msg}`);
        }
      }
    } catch {
      /* MCP 状态拿不到也不影响启动 */
    }

    set({
      workspaces,
      sessions,
      modelCards,
      settings: merged,
      ready: true,
      activeWorkspaceId: lastWs?.id ?? null,
      activeSessionId: lastSession?.id ?? null,
      lastTab: last.tab ?? 'chat',
    });

    // 读上次的探测快照。
    //
    // 工具链检测要起 19 个进程（conda/npm 这种冷启动还不便宜），所以只在
    // 用户点「一键检测」时真跑一次，结果存进存储槽；重启后直接用上次的结果，
    // 提示词照样有环境信息，但启动零开销。
    try {
      const snap = await loadSlot<{ at: number; list: ToolProbe[] }>('toolchain', {
        at: 0,
        list: [],
      });
      if (Array.isArray(snap?.list) && snap.list.length > 0) {
        set({ toolchain: snap.list, toolchainAt: snap.at ?? 0 });
      }
    } catch {
      /* 没有快照就空着，等用户点检测 */
    }

    // 技能索引：内置 + 全局 + 工作目录。启动时先拉一次，否则第一句话
    // 的系统提示里没有任何技能，模型只能靠自己猜。
    void get().refreshSkills();

    // 消息要跟着恢复，否则界面是空的。
    //
    // 关键：**整份 map 一起放进 messagesBySession**，不能只设 `messages`。
    // 之前只恢复镜像字段，`messagesBySession` 是空的，于是重启后发第一条消息时
    // `appendMessageTo` 从 `messagesBySession[sid] ?? []` 起头 —— 历史被清空，
    // 而且立刻落盘覆盖，真把记录删了。表现就是「重启后继续干活，之前的 UI 没了」。
    const allMessages = await loadSlot<Record<string, Message[]>>('messages', {});
    messagesCache = allMessages;
    const restored: Record<string, Message[]> = {};
    const frozen = new Set(get().sessions.flatMap(s => s.forkRefs ?? []));
    for (const [sid, list] of Object.entries(allMessages)) {
      restored[sid] = Array.isArray(list)
        ? (sid.startsWith('@fork/') ? list : recoverMessages(list, frozen))
        : [];
    }
    set({
      messagesBySession: restored,
      messages: lastSession ? (restored[lastSession.id] ?? []) : [],
    });
  },

  async importWorkspace(path) {
    try {
      const rec = await api.importWorkspace(path);
      const ws: Workspace = {
        id: rec.id,
        name: rec.name,
        path: rec.path,
        createdAt: rec.created_at,
        lastOpenedAt: rec.last_opened_at,
      };
      const list = [...get().workspaces.filter((w) => w.id !== ws.id), ws];
      set({ workspaces: list, activeWorkspaceId: ws.id });
      get().toast('success', `已导入工作区：${ws.name}`);
      await get().selectWorkspace(ws.id);
    } catch (e) {
      get().toast('error', e instanceof Error ? e.message : String(e));
    }
  },

  async renameWorkspace(id, name) {
    try {
      await api.renameWorkspace(id, name);
      set({
        workspaces: get().workspaces.map((w) => (w.id === id ? { ...w, name } : w)),
      });
    } catch (e) {
      get().toast('error', e instanceof Error ? e.message : String(e));
    }
  },

  async removeWorkspace(id) {
    try {
      await api.removeWorkspace(id);
      const workspaces = get().workspaces.filter((w) => w.id !== id);
      const sessions = get().sessions.filter((s) => s.workspaceId !== id);
      const removed = get().sessions.filter(s => s.workspaceId === id).map(s => s.id);
      const active = get().activeWorkspaceId === id;
      set({
        workspaces,
        sessions,
        ...discardSessions(get(), removed),
        ...(active ? {
          activeWorkspaceId: workspaces[0]?.id ?? null, activeSessionId: null,
          messages: [], skills: [], builtinSkillNames: [], userSkillNames: [],
          running: false, streamingText: '', streamingReasoning: '', streamingToolCalls: [],
        } : {}),
      });
      if (active) void get().refreshSkills();
      await saveSlot('settings', get().settings);
      await saveSlot('sessions', sessions);
      get().toast('success', t('store.workspaceRemoved'));
    } catch (e) {
      get().toast('error', e instanceof Error ? e.message : String(e));
    }
  },

  async selectWorkspace(id, targetView) {
    const ticket = ++navigation;
    const ws = get().workspaces.find((w) => w.id === id);
    if (!ws) return;
    const openTarget = async (target: NonNullable<typeof targetView>) => {
      if ('create' in target) await get().createSession(id);
      else if (get().sessions.some(s => s.id === target.sessionId && s.workspaceId === id)) {
        await get().selectSession(target.sessionId);
      }
    };
    // 同目录的会话切换复用已加载的技能，避免先显示一个临时空会话。
    if (targetView && get().activeWorkspaceId === id && get().activeSessionId) {
      return openTarget(targetView);
    }
    set({
      activeWorkspaceId: id,
      activeSessionId: null,
      messages: [],
      skills: [],
      running: false,
      streamingText: '',
      streamingReasoning: '',
      streamingToolCalls: [],
    });
    // 走 refreshSkills 而不是只读工作目录：技能索引是「内置 + 全局用户 + 工作目录」
    // 三类合并，这里只读工作目录会让切完工作区后其余两类凭空消失。
    await get().refreshSkills();

    if (ticket !== navigation || get().activeWorkspaceId !== id) return;
    if (targetView) return openTarget(targetView);

    // 落回这个工作区上次用的会话（A→B→A 回来就能接着干）。
    // 会话被删了、或数据漂移到别的工作区，就当没记住。
    const remembered = get().lastSessionByWs[id];
    const target = remembered
      ? get().sessions.find((x) => x.id === remembered && x.workspaceId === id)
      : undefined;
    if (target) {
      await get().selectSession(target.id);
    } else if (remembered) {
      const { [id]: _drop, ...rest } = get().lastSessionByWs;
      set({ lastSessionByWs: rest });
    }
  },

  async createSession(workspaceId) {
    ++navigation;
    const now = new Date().toISOString();
    const card = get().modelCards.find((c) => c.isDefault) ?? get().modelCards[0];
    const s: Session = {
      id: uid(),
      workspaceId,
      title: t('store.newSession'),
      createdAt: now,
      updatedAt: now,
      modelCardId: card?.id ?? '',
    };
    const sessions = [s, ...get().sessions];
    // 新会话一定没有在跑的任务：把「当前会话运行态」镜像一起清掉，
    // 否则另一个会话正在后台跑时，新会话的按钮会错显示成「停止」。
    set({
      sessions,
      activeSessionId: s.id,
      messages: [],
      messagesBySession: { ...get().messagesBySession, [s.id]: [] },
      running: false,
      streamingText: '',
      streamingReasoning: '',
      streamingToolCalls: [],
    });
    set({ lastSessionByWs: { ...get().lastSessionByWs, [workspaceId]: s.id } });
    await saveSlot('sessions', sessions);
    if (get().activeSessionId !== s.id) return s.id;
    void saveSlot('ui_state', {
      sessionId: s.id,
      workspaceId,
      tab: get().lastTab,
      lastSessionByWs: get().lastSessionByWs,
    });
    return s.id;
  },

  async selectSession(id) {
    const ticket = ++navigation;
    const s = get().sessions.find((x) => x.id === id);
    if (!s) return;
    // 内存里有就直接用（可能是别的会话正在跑、刚追加过的）
    const cached = get().messagesBySession[id];
    const list = cached ?? (await loadSlot<Record<string, Message[]>>('messages', {}))[id] ?? [];
    if (navigation !== ticket || !get().sessions.some(x => x.id === id)) return;
    const run = get().runs[id];
    set({
      activeSessionId: id,
      activeWorkspaceId: s.workspaceId,
      messages: list,
      messagesBySession: { ...get().messagesBySession, [id]: list },
      // 切到哪个会话，就看哪个会话的运行态
      running: run?.running ?? false,
      streamingText: run?.text ?? '',
      streamingReasoning: run?.reasoning ?? '',
      streamingToolCalls: run?.toolCalls ?? [],
    });
    // 记住停在哪：一份全局（重启回到原处），一份按工作区（来回切回到各自主场）
    set({ lastSessionByWs: { ...get().lastSessionByWs, [s.workspaceId]: id } });
    void saveSlot('ui_state', {
      sessionId: id,
      workspaceId: s.workspaceId,
      tab: get().lastTab,
      lastSessionByWs: get().lastSessionByWs,
    });
  },

  updateSession(id, patch) {
    const sessions = get().sessions.map((x) =>
      x.id === id ? { ...x, ...patch, updatedAt: new Date().toISOString() } : x,
    );
    set({ sessions });
    void saveSlot('sessions', sessions);
  },

  async renameSession(id, title) {
    const sessions = get().sessions.map((s) =>
      s.id === id ? { ...s, title, updatedAt: new Date().toISOString() } : s,
    );
    set({ sessions });
    await saveSlot('sessions', sessions);
  },

  async deleteSession(id) {
    const gone = get().sessions.find((s) => s.id === id);
    // 分支不可单独删除（只能随父会话一起没）。界面也不给删除按钮，这里兜底。
    if (gone?.parentId) return;
    // 父会话删除时，挂在它下面的分支一并删除
    const doomed = new Set(sessionTree(get().sessions, id).map(row => row.session.id));
    if (gone && doomed.has(get().lastSessionByWs[gone.workspaceId] ?? '')) {
      const { [gone.workspaceId]: _drop, ...rest } = get().lastSessionByWs;
      set({ lastSessionByWs: rest });
    }
    // 如果当前停在要删的分支上，也要清掉活动会话
    const activeGone = doomed.has(get().activeSessionId ?? '');
    const messagesBySession = { ...get().messagesBySession };
    for (const sid of doomed) {
      delete messagesBySession[sid];
      delete messagesBySession[archiveKey(sid)];
      if (messagesCache) {
        delete messagesCache[sid];
        delete messagesCache[archiveKey(sid)];
      }
    }
    const sessions = get().sessions.filter((s) => !doomed.has(s.id));
    set({
      sessions,
      messagesBySession,
      ...discardSessions(get(), doomed),
      ...(activeGone ? { running: false, streamingText: '', streamingReasoning: '', streamingToolCalls: [] } : {}),
      activeSessionId: activeGone ? null : get().activeSessionId,
      messages: activeGone ? [] : get().messages,
    });
    await saveSlot('sessions', sessions);
    await saveSlot('settings', get().settings);
    // 消息槽位里也把被删会话（含分支）的记录清掉，别留尸体
    if (messagesCache) {
      const snapshot = { ...messagesCache };
      messagesWriteChain = messagesWriteChain
        .then(() => saveSlot('messages', snapshot))
        .catch(() => undefined);
      await messagesWriteChain;
    }
  },

  async createBranch(parentId, inheritedSummary, memo) {
    ++navigation;
    const parent = get().sessions.find((s) => s.id === parentId);
    if (!parent) return null;
    const { parentId: rootId, branchIndex: n } = branchPlacement(get().sessions, parent);
    const now = new Date().toISOString();
    const s: Session = {
      id: uid(),
      workspaceId: parent.workspaceId,
      title: t('store.branchTitle', { n }),
      createdAt: now,
      updatedAt: now,
      modelCardId: parent.modelCardId,
      parentId: rootId,
      ...(parentId !== rootId ? { forkSourceId: parentId } : {}),
      branchIndex: n,
      ...(inheritedSummary !== undefined
        ? { inheritedSummary }
        : { forkRefs: listOf(get(), parentId).map(versionOf), forkMemo: memo ?? parent.forkMemo }),
    };
    const sessions = [s, ...get().sessions];
    set({
      sessions,
      activeSessionId: s.id,
      messages: [],
      messagesBySession: { ...get().messagesBySession, [s.id]: [] },
      running: false,
      streamingText: '',
      streamingReasoning: '',
      streamingToolCalls: [],
    });
    set({ lastSessionByWs: { ...get().lastSessionByWs, [parent.workspaceId]: s.id } });
    await messagesWriteChain;
    await saveSlot('sessions', get().sessions);
    if (get().activeSessionId !== s.id) return s.id;
    void saveSlot('ui_state', {
      sessionId: s.id,
      workspaceId: parent.workspaceId,
      tab: get().lastTab,
      lastSessionByWs: get().lastSessionByWs,
    });
    return s.id;
  },

  setMcpError(serverId: string, message: string | null) {
    if (!serverId) return;
    const next = { ...get().mcpErrors };
    if (message) next[serverId] = { message, at: new Date().toISOString() };
    else delete next[serverId];
    set({ mcpErrors: next });
  },

  setRun(sessionId, patch, expectedRunId) {
    if (!sessionId) return;
    if (expectedRunId && get().runs[sessionId]?.runId !== expectedRunId) return;
    const cur = get().runs[sessionId] ?? {
      running: false,
      text: '',
      reasoning: '',
      startedAt: 0,
    };
    const next = { ...cur, ...patch };
    const runs = { ...get().runs, [sessionId]: next };
    const update: Partial<AppState> = { runs };
    // 活动会话：同步兼容字段，界面代码不用改
    if (sessionId === get().activeSessionId) {
      update.running = next.running;
      update.streamingText = next.text;
      update.streamingReasoning = next.reasoning;
      update.streamingToolCalls = next.toolCalls ?? [];
    }
    set(update);
  },

  appendMessageTo(sessionId, m) {
    if (!sessionId) return;
    const list = [...listOf(get(), sessionId), m];
    commitHistory(get, set, sessionId, list);
  },

  insertMessageBeforeIn(sessionId, beforeId, m) {
    if (!sessionId) return;
    const list = [...listOf(get(), sessionId)];
    const idx = list.findIndex((x) => x.id === beforeId);
    // 找不到锚点就退回追加（宁可位置不完美，也不能丢消息）
    list.splice(idx < 0 ? list.length : idx, 0, m);
    commitHistory(get, set, sessionId, list);
  },

  updateLastAssistantIn(sessionId, patch, assistantId) {
    if (!sessionId) return;
    const list = [...listOf(get(), sessionId)];
    for (let i = list.length - 1; i >= 0; i--) {
      const cur = list[i];
      if (cur?.role === 'assistant' && (!assistantId || cur.id === assistantId)) {
        list[i] = { ...cur, ...patch };
        commitHistory(get, set, sessionId, list);
        return;
      }
    }
  },

  appendMessage(m) {
    const sid = get().activeSessionId;
    if (!sid) return;
    get().appendMessageTo(sid, m);
  },

  updateLastAssistant(patch) {
    const sid = get().activeSessionId;
    if (!sid) return;
    get().updateLastAssistantIn(sid, patch);
  },

  setMessages(list) {
    const sid = get().activeSessionId;
    if (sid) commitHistory(get, set, sid, list);
    else set({ messages: list });
  },

  deleteMessage(id) {
    const sid = get().activeSessionId;
    const messages = get().messages.filter((m) => m.id !== id);
    if (sid) commitHistory(get, set, sid, messages);
    else set({ messages });
  },

  updateMessage(id, patch) {
    const sid = get().activeSessionId;
    const messages = get().messages.map((m) => (m.id === id ? { ...m, ...patch } : m));
    if (sid) commitHistory(get, set, sid, messages);
    else set({ messages });
  },

  truncateFrom(id) {
    const sid = get().activeSessionId;
    const idx = get().messages.findIndex((m) => m.id === id);
    if (idx < 0) return;
    const messages = get().messages.slice(0, idx);
    if (sid) commitHistory(get, set, sid, messages);
    else set({ messages });
  },


  async refreshSkills() {
    const ws = get().workspaces.find((w) => w.id === get().activeWorkspaceId);
    if (!ws) {
      set({ skills: [] });
      return;
    }
    try {
      const wsSkills = await api.listSkills(ws.path);
      // 内置技能：开了就拼在最前面，对所有工作区都生效
      let builtins: typeof wsSkills = [];
      try {
        const enabled = get().settings.enabledBuiltinSkills ?? [];
        builtins = (await api.listBuiltinSkills()).filter((b) =>
          enabled.includes(b.name),
        );
      } catch {
        // 资源缺失时不影响工作区技能
      }
      // 用户导入的全局技能：和内置技能同级，默认不启用
      let userSkills: typeof wsSkills = [];
      try {
        const enabledUser = get().settings.enabledUserSkills ?? [];
        userSkills = (await api.listUserSkills()).filter((u) =>
          enabledUser.includes(u.name),
        );
      } catch {
        // 目录不存在时忽略
      }

      if (get().activeWorkspaceId !== ws.id) return;
      set({
        skills: [...builtins, ...userSkills, ...wsSkills],
        builtinSkillNames: builtins.map((b) => b.name),
        userSkillNames: userSkills.map((u) => u.name),
      });
    } catch {
      if (get().activeWorkspaceId === ws.id) set({ skills: [] });
    }
  },

  async removeSkill(name) {
    const ws = get().workspaces.find((w) => w.id === get().activeWorkspaceId);
    if (!ws) return;
    try {
      if (get().userSkillNames.includes(name)) {
        // 用户导入的全局技能是数据目录里的一份拷贝 —— 「卸载」就是删掉这份目录
        await api.removeUserSkill(name);
        const enabledUser = get().settings.enabledUserSkills ?? [];
        if (enabledUser.includes(name)) {
          await get().updateSettings({
            enabledUserSkills: enabledUser.filter((x) => x !== name),
          });
        }
      } else {
        // 工作区技能是链接：只删链接，不动技能目录本身
        await api.unlinkSkill(ws.path, name);
      }
      // 重新读一遍（内置 + 全局用户 + 工作区），别手拼列表 —— 之前漏了 userSkills，
      // 点全局技能的垃圾桶是空操作，列表却先把它抹掉，刷新后又冒回来。
      await get().refreshSkills();
      get().toast('success', `已移除技能 ${name}`);
    } catch (e) {
      get().toast('error', e instanceof Error ? e.message : String(e));
    }
  },

  setSessionKbIds(sessionId, ids) {
    set({ sessionKbIds: { ...get().sessionKbIds, [sessionId]: ids } });
  },

  async backupWorkspace(workspaceId) {
    const ws = get().workspaces.find((w) => w.id === workspaceId);
    if (!ws) return null;
    try {
      const allMessages = await loadSlot<Record<string, Message[]>>('messages', {});
      const backup = buildBackup(ws, get().sessions, allMessages);
      const fileName = suggestBackupFileName(ws.name);
      await writeBackup(ws.path, backup, fileName);
      const n = backup.sessions.length;
      get().toast('success', t('store.backupSaved', { n, file: fileName }));
      return fileName;
    } catch (e) {
      get().toast('error', t('store.backupFailed', { msg: e instanceof Error ? e.message : String(e) }));
      return null;
    }
  },

  async restoreWorkspace(workspaceId, fileName) {
    const ws = get().workspaces.find((w) => w.id === workspaceId);
    if (!ws) return;
    try {
      const backup = await readBackup(ws.path, fileName);
      const plan = planRestore(backup, get().sessions, workspaceId);

      if (plan.newSessions.length === 0) {
        get().toast(
          'info',
          plan.skippedCount > 0
            ? t('store.backupSkipped', { n: plan.skippedCount })
            : t('store.backupNoSessions'),
        );
        return;
      }

      const sessions = [...plan.newSessions, ...get().sessions];
      set({ sessions });
      await saveSlot('sessions', sessions);

      // 会话及分支引用的归档一起恢复，后续写入也保留恢复的数据。
      const history = { ...get().messagesBySession, ...plan.newMessages };
      set({ messagesBySession: history });
      messagesCache = { ...(messagesCache ?? history), ...plan.newMessages };
      const snapshot = { ...messagesCache };
      messagesWriteChain = messagesWriteChain.then(() => saveSlot('messages', snapshot));
      await messagesWriteChain;

      const skippedNote =
        plan.skippedCount > 0 ? t('store.backupDoneSkipped', { n: plan.skippedCount }) : '';
      get().toast(
        'success',
        t('store.backupDone', { n: plan.newSessions.length, skipped: skippedNote }),
      );
    } catch (e) {
      get().toast('error', t('store.restoreFailed', { msg: e instanceof Error ? e.message : String(e) }));
    }
  },

  async saveModelCard(card) {
    const exists = get().modelCards.some((c) => c.id === card.id);
    const modelCards = exists
      ? get().modelCards.map((c) => (c.id === card.id ? card : c))
      : [...get().modelCards, card];
    set({ modelCards });
    await saveSlot('model_cards', modelCards);
  },

  async deleteModelCard(id) {
    const modelCards = get().modelCards.filter((c) => c.id !== id);
    set({ modelCards });
    await saveSlot('model_cards', modelCards);
  },

  async setDefaultModelCard(id) {
    const modelCards = get().modelCards.map((c) => ({ ...c, isDefault: c.id === id }));
    set({ modelCards });
    await saveSlot('model_cards', modelCards);
  },

  async updateSettings(patch) {
    const settings = { ...get().settings, ...patch };
    set({ settings });
    await saveSlot('settings', settings);
  },

  setRunning(v) {
    set({ running: v });
  },

  setStreaming(text, reasoning) {
    set({ streamingText: text, streamingReasoning: reasoning });
  },

  toast(kind, text) {
    const id = uid();
    set({ toasts: [...get().toasts, { id, kind, text }] });
    setTimeout(() => {
      set({ toasts: get().toasts.filter((t) => t.id !== id) });
    }, 4000);
  },

  dismissToast(id) {
    set({ toasts: get().toasts.filter((t) => t.id !== id) });
  },
}));

/**
 * 一次运行里被打断（崩溃 / 强杀 / 关窗）留下的半截消息。
 *
 * 判据只有一个：**还有工具调用没拿到结果**。
 * 不能拿「内容为空」当判据 —— 只用思考 + 工具调用的轮次正文本来就是空的，
 * 那样会把正常消息误标成中断。
 * 恢复时给它盖个 `interrupted` 章：
 * - 界面能显示「已中断」，用户知道这条是断的，而不是自己记错了；
 * - 完全空、也没有任何工具卡的消息直接丢掉（一个空气泡没有任何信息量）。
 */
export function recoverMessages(list: Message[], frozen = new Set<string>()): Message[] {
  const out: Message[] = [];
  for (const m of list) {
    const stalledTool = (m.toolCalls ?? []).some((t) => t.result === undefined);
    const emptyAssistant =
      m.role === 'assistant' &&
      !m.content.trim() &&
      !m.reasoning?.trim() &&
      !m.error &&
      !(m.toolCalls?.length ?? 0);
    if (emptyAssistant && !frozen.has(versionOf(m))) continue;
    if (m.role === 'assistant' && !m.interrupted && stalledTool) {
      out.push({ ...m, interrupted: true });
      continue;
    }
    out.push(m);
  }
  return out;
}

/**
 * 会话消息的全量快照缓存 + 串行写盘。
 *
 * 之前每次更新都「读整份 JSON → 改一个会话 → 写回」。一次运行里工具调用会在
 * 几百毫秒内连续触发好几次这种读改写，并发时后写的会盖掉先写的
 * （典型的丢消息现场）。缓存一份在内存里、写盘排成队列，就不会互相踩。
 */
let messagesCache: Record<string, Message[]> | null = null;
let messagesWriteChain: Promise<void> = Promise.resolve();

export async function flushChatWrites() {
  let pending: Promise<void>;
  do {
    pending = messagesWriteChain;
    await pending;
  } while (messagesWriteChain !== pending);
}

/**
 * 取某个会话的消息列表。
 *
 * 兜底逻辑很重要：`messagesBySession` 里没有它、但它是当前活动会话时，
 * 用镜像字段 `messages` 起头 —— 否则「拿空数组当基准」会把历史整个丢掉。
 */
function listOf(state: AppState, sessionId: string): Message[] {
  const cached = state.messagesBySession[sessionId];
  if (cached) return cached;
  return state.activeSessionId === sessionId ? state.messages : [];
}

function commitHistory(
  get: () => AppState, set: (patch: Partial<AppState>) => void, sid: string, list: Message[],
) {
  const state = get();
  const history = replaceHistory(state.sessions, state.messagesBySession, sid, list, uid);
  set({
    messagesBySession: history,
    ...(sid === state.activeSessionId ? { messages: history[sid]! } : {}),
  });
  void persistMessagesFor(sid, history);
}

async function persistMessagesFor(sessionId: string, history: Record<string, Message[]>): Promise<void> {
  if (!messagesCache) messagesCache = await loadSlot<Record<string, Message[]>>('messages', {});
  messagesCache[sessionId] = history[sessionId]!;
  const key = archiveKey(sessionId);
  if (history[key]) messagesCache[key] = history[key];
  const snapshot = { ...messagesCache };
  messagesWriteChain = messagesWriteChain
    .then(() => saveSlot('messages', snapshot))
    .catch(() => undefined);
  await messagesWriteChain;
}

export const selectActiveWorkspace = (s: AppState): Workspace | undefined =>
  s.workspaces.find((w) => w.id === s.activeWorkspaceId);

export const selectWorkspaceSessions = (s: AppState): Session[] =>
  s.sessions
    .filter((x) => x.workspaceId === s.activeWorkspaceId)
    .sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1));

// Installation must report a failed disk write. The normal best-effort saveSlot
// intentionally hides errors and is unsuitable for a tested MCP installation.
export async function persistMcpCard(card: AppSettings['mcpServers'][number]) {
  const { settings } = useApp.getState();
  if (settings.mcpServers.some(c => c.id === card.id || c.name.toLowerCase() === card.name.toLowerCase())) {
    throw new Error('MCP 卡片名已被占用');
  }
  const next = { ...settings, mcpServers: [...settings.mcpServers, card] };
  useApp.setState({ settings: next });
  try {
    await api.storeWrite('settings', JSON.stringify(next));
  } catch (error) {
    useApp.setState(state => ({
      settings: { ...state.settings, mcpServers: state.settings.mcpServers.filter(c => c !== card) },
    }));
    throw error;
  }
}
