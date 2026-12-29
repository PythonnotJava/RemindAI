// 对话页 —— 把 Agent 运行时接到 UI
//
// 这个文件是「编排层」：负责组装 system prompt、注册工具、驱动 runAgent、
// 把事件流翻译成 store 变更。业务逻辑尽量下沉到 agent/ 与 llm/。

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { dbg } from '@/core/debug';
import { log, logError, logInfo } from '@/core/log';
import { open } from '@tauri-apps/plugin-dialog';
import { convertFileSrc } from '@tauri-apps/api/core';
import { persistMcpCard, useApp } from '@/state/store';
import { loadPlugins, mcpInstaller } from '@/agent/extensions';
import { runLocalAction, versionSwitching } from '@/ui/localActions';
import { WorkspacePanel } from '@/ui/components/WorkspacePanel';
import {
  MessageList,
  foldableTurnKeys,
  loadFoldedTurns,
  saveFoldedTurns,
} from '@/ui/components/MessageList';
import { BudgetBar } from '@/ui/components/BudgetBar';
import { ThinkingBar } from '@/ui/components/ThinkingBar';
import {
  SlashMenu,
  buildCommands,
  activeSlashQuery,
  type SlashCommand,
} from '@/ui/components/SlashMenu';
import { runAgent, type AgentConfig } from '@/agent/loop';
import {
  compactMessages,
  estimateMessagesTokens,
  estimateText,
  summarizeWithModel,
  summarizeTextWithModel,
  type CompactResult,
} from '@/agent/context';
import { openSummary, clearSummary } from '@/state/session_summary';
import { inheritedHistory } from '@/state/branches';
import { renderBranchTranscript } from '@/agent/branch';
import {
  decideContinuation,
} from '@/agent/continuation';
import { createSubAgentTool } from '@/agent/subagent_tool';
import { SUBAGENT_READONLY_TOOLS } from '@/agent/subagent';
import { buildDynamicTools } from '@/agent/dynamic_tools';
import { recallMemory, memoryScope, listKbs } from '@/memory/memory_api';
import { extractMemoriesFromTurn } from '@/memory/auto_extract';
import type { EmbeddingConfig } from '@/memory/embedding';
import { embeddingConfigFrom } from '@/memory/embedding_card';
import { exportConversation } from '@/core/export';
import { captureConversation, saveImages, describeCaptureError } from '@/core/longshot';
import { useT, translateExtendReason } from '@/ui/i18n';
import { ensureNotifyPermission, notify } from '@/core/system';
import { ChatTask, type Approval } from '@/state/chat_task';
import { footprintOf as toolFootprint } from '@/agent/tool_conflict';
import { autoTitle } from '@/core/title';
import { buildContinuePrompt } from '@/core/continue_prompt';
import { classifyLlmError } from '@/llm/error_text';
import { cacheUsageLog } from '@/llm/cache_usage';
import { setupMcp } from '@/agent/mcp_setup';
import { ResourceLedger } from '@/agent/resources';
import {
  activate as activateServer,
  buildToolToServer,
  pruneIdleServers,
  touchServer,
  DEFAULT_MCP_IDLE_TURNS,
  type ActivationMap,
} from '@/agent/mcp_activation';
import { createImageTool } from '@/agent/image_tools';
import type { ImageCard } from '@/image/gen';
import { api, call } from '@/ui/api';
import type {
  Message,
  ModelCard,
  Attachment,
  ToolProbe,
  ToolCall,
  StopReason,
} from '@/core/types';
import type { SkillLink } from '@/ui/api';
import type { WireMessage } from '@/llm/types';
import {
  Send,
  CornerDownRight,
  Square,
  ShieldCheck,
  ShieldAlert,
  Sparkles,
  ImagePlus,
  SquareSlash,
  BookOpen,
  BrainCircuit,
  DatabaseZap,
  Search,
  Download,
  Paperclip,
  ChevronDown,
  ChevronUp,
  ChevronsDownUp,
  ChevronsUpDown,
  GitBranch,
  Loader2,
  Camera,
  X,
  Maximize2,
  Minimize2,
  Trash2,
  Check,
  Eraser,
  AlertTriangle,
} from 'lucide-react';

const uid = () => `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;

/**
 * 插话标记。
 *
 * 进上下文时给模型看，让它知道这是「任务进行中的调整」而不是新开一个话题；
 * 对话记录里存的是剥掉标记的原文（用户看到的就是自己打的那句话）。
 */
const INSERT_MARKER = '【任务进行中的补充，照此调整，不要重头再来】';

/**
 * 自动继续的轮数上限。
 *
 * 这是安全阀，不是让用户调的参数：正常情况下 agent 会在
 * 「一轮没有工具调用」时自己停下，撞到这个数字说明它绕圈了。
 * 所以不暴露到界面上 —— 用户只需要「它自己会继续」这件事。
 */
const MAX_AUTO_ROUNDS = 25;

/**
 * 无人值守模式下，预算用尽后连续自动继续的最多次数（保险）。
 *
 * 「无人值守模式」= 预算用尽不用人点「继续」，自动开下一轮接着跑。
 * 每一轮 run 的预算都是重新计的（100M 硬顶），所以理论上可以无限续 ——
 * 这里给它上一道闸：连着自动继续 10 次（≈ 10 亿 token）就停下，
 * 让人看一眼进度再决定。手动发消息 / 正常收尾都会把计数清零。
 */
const MAX_BUDGET_AUTO_CONTINUES = 10;

/**
 * 从本轮工具调用里摘出「产出的文件」。
 *
 * 只看会真正写盘的参数：fs_write 的 path；office_* 的 out_path / path。
 * 读取、搜索、执行类工具不产生文件，不列。
 */
function collectProducedFiles(
  cards: Array<{ name: string; args: Record<string, unknown> }>,
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();

  const push = (v: unknown) => {
    if (typeof v !== 'string') return;
    const p = v.trim();
    if (!p || seen.has(p)) return;
    seen.add(p);
    out.push(p);
  };

  for (const t of cards) {
    const a = t.args ?? {};
    switch (t.name) {
      case 'fs_write':
        push(a.path);
        break;
      case 'office_word_create':
      case 'office_word_write':
      case 'office_excel_write':
        push(a.out_path);
        break;
      case 'office_word_edit':
      case 'office_excel_edit':
        push(a.path);
        break;
      default:
        break;
    }
  }
  return out;
}

export function ChatPage() {
  const settings = useApp((s) => s.settings);
  const workspaces = useApp((s) => s.workspaces);
  const activeWorkspaceId = useApp((s) => s.activeWorkspaceId);
  const activeSessionId = useApp((s) => s.activeSessionId);
  const sessions = useApp((s) => s.sessions);
  const messages = useApp((s) => s.messages);
  const modelCards = useApp((s) => s.modelCards);
  const skills = useApp((s) => s.skills);
  const builtinSkillNames = useApp((s) => s.builtinSkillNames);
  const running = useApp((s) => s.running);
  const streamingText = useApp((s) => s.streamingText);
  const streamingReasoning = useApp((s) => s.streamingReasoning);
  const streamingToolCalls = useApp((s) => s.streamingToolCalls);
  const sessionKbIds = useApp((s) => s.sessionKbIds);
  const t = useT();
  const setRun = useApp((s) => s.setRun);
  const appendMessageTo = useApp((s) => s.appendMessageTo);
  const insertMessageBeforeIn = useApp((s) => s.insertMessageBeforeIn);
  const updateLastAssistantIn = useApp((s) => s.updateLastAssistantIn);
  const createSession = useApp((s) => s.createSession);
  const createBranch = useApp((s) => s.createBranch);
  const tasks = useRef(new Map<string, ChatTask>());
  const activeRun = useApp(s => activeSessionId ? s.runs[activeSessionId] : undefined);
  const pendingApproval = activeRun?.approval;
  const untilRetry = Math.max(0, Math.ceil(((activeRun?.reconnectAt ?? 0) - Date.now()) / 1000));
  const phaseLabel = activeRun?.reconnectAttempt
    ? (untilRetry ? t('chat.reconnecting', { n: activeRun.reconnectAttempt, s: untilRetry }) : t('chat.reconnectingNow'))
    : pendingApproval ? t('ws.waitingApproval')
    : activeRun?.phase === 'preparing' ? t('chat.preparing')
    : activeRun?.phase === 'waiting' ? t('chat.waitingModel')
    : activeRun?.phase === 'writing' ? t('chat.writing')
    : activeRun?.phase === 'tools' ? t('chat.runningTools') : t('chat.thinking');
  const budget = activeRun?.budget ?? null;
  const budgetStopped = activeRun?.budgetStopped ?? false;
  const runStartedAt = activeRun?.running ? activeRun.startedAt : null;

  // 切换会话保留运行中的任务。删除会话或卸载宿主时才取消。
  useEffect(() => {
    const live = tasks.current;
    const unsubscribe = useApp.subscribe((state, previous) => {
      if (state.sessions === previous.sessions) return;
      for (const [id, task] of live) {
        if (!state.sessions.some(s => s.id === id)) task.controller.abort();
      }
    });
    return () => {
      unsubscribe();
      for (const task of live.values()) task.controller.abort();
    };
  }, []);

  const renameSession = useApp((s) => s.renameSession);
  const updateSettings = useApp((s) => s.updateSettings);
  const updateSession = useApp((s) => s.updateSession);
  const removeSkill = useApp((s) => s.removeSkill);
  const deleteMessage = useApp((s) => s.deleteMessage);
  const updateMessage = useApp((s) => s.updateMessage);
  const truncateFrom = useApp((s) => s.truncateFrom);
  const setMessages = useApp((s) => s.setMessages);
  const toast = useApp((s) => s.toast);

  const [input, setInput] = useState('');
  const [exporting, setExporting] = useState(false);
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const [inputExpanded, setInputExpanded] = useState(false);
  const [shooting, setShooting] = useState(false);
  /** 正在为「另起分支」生成上下文摘要 */
  const [branchBusy, setBranchBusy] = useState(false);
  /**
   * 对话折叠（按轮）：已折叠的轮（根用户消息 id）。
   *
   * 放在页面层而不是 MessageList 里 —— 顶栏（「导出长截图」旁边）的
   * 「全部折叠 / 全部展开」和列表里单轮「折叠本轮」改的是同一份状态。
   * 持久化到 localStorage，刷新 / 重启后还在。
   */
  const [foldedTurns, setFoldedTurns] = useState<Set<string>>(() => loadFoldedTurns());
  const updateFoldedTurns = (fn: (prev: Set<string>) => void) => {
    setFoldedTurns((prev) => {
      const next = new Set(prev);
      fn(next);
      saveFoldedTurns(next);
      return next;
    });
  };
  const toggleTurnFold = (key: string) =>
    updateFoldedTurns((next) => {
      if (next.has(key)) next.delete(key);
      else next.add(key);
    });
  /** 全部折叠：当前会话整段消息里能折的轮（不只当前这一页，加载更早露出来的也已折好） */
  const foldKeys = useMemo(() => foldableTurnKeys(messages), [messages]);
  const foldAllTurns = () => {
    updateFoldedTurns((next) => {
      for (const key of foldKeys) next.add(key);
    });
  };
  /** 全部展开：当前会话所有根用户消息全部放开 */
  const unfoldAllTurns = () =>
    updateFoldedTurns((next) => {
      for (const m of messages) {
        if (m.role === 'user' && !m.inserted) next.delete(m.id);
      }
    });

  const [elapsed, setElapsed] = useState(0);
  /** 错误横幅（比 toast 更持久，可复制） */
  /** 横幅剩余秒数，0 时自动关闭 */
  /** 输入区哪个 chip 的弹层正开着 */
  const [openChip, setOpenChip] = useState<string | null>(null);
  /** 附件图片全屏预览 */
  const [imagePreview, setImagePreview] = useState<string | null>(null);
  /** SKILL.md 查看器 */
  const [skillPreview, setSkillPreview] = useState<{ name: string; body: string } | null>(null);
  /**
   * 应用内确认弹窗。
   *
   * 不用 window.confirm：那是 WebView 的原生对话框，什么时候返回、会不会阻塞
   * 都由宿主控；这里必须是「先等用户点确定，才执行 onConfirm」的可靠顺序。
   */
  const [confirmAsk, setConfirmAsk] = useState<{
    title: string;
    /** 可选：标题下方的说明正文 */
    desc?: string;
    confirmLabel?: string;
    compressedBranch?: () => void;
    onConfirm: () => void;
  } | null>(null);
  const messagesRef = useRef<HTMLDivElement>(null);

  // 输入区高度：null = 自动（内容撑多少算多少）。
  // 拖拽把手上移/下移后固定成像素值，长输入时能拉高看得更多。
  const [composerH, setComposerH] = useState<number | null>(null);
  const composerDrag = useRef<{ y: number; h: number } | null>(null);
  /** 发送前的拦截提示（如"还没选模型"），显示在输入框上方 */
  const [composeHint, setComposeHint] = useState<string | null>(null);
  const resolveApproval = (request: Approval, allowed: boolean, remember = false) => {
    const state = useApp.getState();
    const sid = request.sessionId;
    if (state.activeSessionId !== sid || state.runs[sid]?.approval !== request) return;
    if (!tasks.current.get(sid)?.decide(request, allowed)) return;
    if (allowed && remember) {
      const grants = state.settings.toolGrantsBySession ?? {};
      void updateSettings({ toolGrantsBySession: {
        ...grants, [sid]: [...new Set([...(grants[sid] ?? []),
          tasks.current.get(sid)?.registry.grantKey(request.name) ?? request.name])],
      } });
    }
  };

  const workspace = workspaces.find((w) => w.id === activeWorkspaceId);
  const session = sessions.find((s) => s.id === activeSessionId);

  const activeCard: ModelCard | undefined = useMemo(() => {
    if (session?.modelCardId) {
      const c = modelCards.find((x) => x.id === session.modelCardId);
      if (c) return c;
    }
    return modelCards.find((c) => c.isDefault) ?? modelCards[0];
  }, [session, modelCards]);


  // 画图：只在配了画图模型卡时注册，否则模型不知道有这个工具
  /**
   * 画图用的模型。
   *
   * 不再有独立「画图模型卡」：模型卡本身就是一份端点+密钥+模型配置，
   * 再维护一套只会让用户把同样的东西填两遍。
   * 这里把选中的模型卡映射成画图客户端需要的形状。
   */
  const drawCard = useMemo<ImageCard | null>(() => {
    const c = modelCards.find((m) => m.id === settings.imageModelCardId);
    if (!c) return null;
    return {
      id: c.id,
      name: c.name,
      // 画图只认 openai 兼容与 gemini 两种协议
      protocol: c.protocol === 'gemini' ? 'gemini' : 'openai',
      baseUrl: c.baseUrl,
      apiKey: c.apiKey,
      modelId: c.modelId,
      size: '1024x1024',
    };
  }, [modelCards, settings.imageModelCardId]);

  // 任务进行中的插话队列：Agent 在跑时用户补充的内容先放这里，
  // loop 在下一轮请求前取走（不打断当前请求，像跟正在画画的人说话）。
  //
  // **按会话各一个**：以前是全局一个数组，A 在后台跑时你在 B 里用「插入发送」，
  // 那句补充会被 A 的循环捡走 —— 补到了错误的对话上。
  const inboxesRef = useRef<Record<string, WireMessage[]>>({});
  const inboxOf = (sid: string): WireMessage[] => {
    if (!inboxesRef.current[sid]) inboxesRef.current[sid] = [];
    return inboxesRef.current[sid]!;
  };

  /**
   * 这一轮正在生成的那条 assistant 消息 id（按会话）。
   * 「插入发送」要插在它的**前面**——即主对话之后、本轮输出之前。
   */
  const runningAssistantRef = useRef<Record<string, string>>({});

  /**
   * 已经写进对话记录、但还没被 loop 消费掉的插话消息 id（按会话，先进先出）。
   * 用来在 injected 时收尾；也用来在"这轮没赶上"时兜底起一轮继续。
   */
  const insertedIdsRef = useRef<Record<string, string[]>>({});

  /**
   * 「预算用尽后自动继续」的连续次数（按会话）。
   * 用户手动发消息就清零；连着到 MAX_BUDGET_AUTO_CONTINUES 就停下等人。
   */
  const budgetAutoContinueRef = useRef<Record<string, number>>({});

  // 完整分支只保存引用。只有显式选择压缩分支才会调用摘要模型。
  const startBranch = () => {
    if (!session || branchBusy) return;
    const parent = session;
    const branch = async (compressed: boolean) => {
      const state = useApp.getState();
      if (state.activeSessionId !== parent.id) return;
      setBranchBusy(true);
      try {
        const prefix = inheritedHistory(state.sessions, state.messagesBySession, parent.id);
        const fidelity = state.settings.compactionFidelity ?? 'balanced';
        let id: string | null;
        if (compressed) {
          if (!activeCard) return;
          const transcript = [prefix.summary, renderBranchTranscript([...prefix.messages, ...state.messages])]
            .filter(Boolean).join('\n\n');
          if (!transcript.trim()) {
            toast('error', t('chat.branchEmpty'));
            return;
          }
          const summary = await summarizeTextWithModel({ ...activeCard, networkRecovery: state.settings.networkRecovery }, transcript, fidelity);
          id = await createBranch(parent.id, `[分支继承的上下文摘要 · 来自「${parent.title}」]\n${summary}`);
        } else {
          const cached = await openSummary(parent.id, [...prefix.messages, ...state.messages], fidelity);
          const now = useApp.getState();
          if (now.activeSessionId !== parent.id) return;
          // 父会话正在输出时仍可分支，历史变化后让分支从最新的快照开始。
          const memo = (now.messages === state.messages ? cached.memo : undefined) ?? parent.forkMemo;
          id = await createBranch(parent.id, undefined, memo && {
            summary: memo.summary, fidelity: memo.fidelity, droppedIds: [...memo.droppedIds],
          });
        }
        if (id) {
          logInfo('agent', compressed ? '已创建压缩分支' : '已创建完整历史分支，未调用摘要模型');
          toast('success', t('chat.branchCreated'));
        }
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        logError('agent', `另起分支失败：${msg}`);
        toast('error', t('chat.branchFailed', { msg }));
      } finally {
        setBranchBusy(false);
      }
    };
    setConfirmAsk({
      title: t('chat.branchConfirmTitle'),
      desc: t('chat.branchConfirmBody') + (running ? t('chat.branchRunning') : ''),
      confirmLabel: t('chat.branchFull'),
      onConfirm: () => void branch(false),
      compressedBranch: () => void branch(true),
    });
  };

  // 内置 archify 技能的绝对路径：/archify-draw 要把这个路径写进提示词，
  // 用户的工作目录是任意位置，相对路径会解析到错的地方。
  const [archifyDir, setArchifyDir] = useState('');
  useEffect(() => {
    void call<string>('bundled_archify_dir')
      .then((d) => setArchifyDir(d))
      .catch(() => setArchifyDir(''));
  }, []);

  // 嵌入模型配置：记忆与知识库的前提。
  // 来源是「模型」页里标了「嵌入」的那张卡，不再读设置页的旧字段
  // （设置页那块已经删了，继续读 settings.embedding 会永远是空 → 记忆静默失效）。
  const embeddingCfg: EmbeddingConfig | null = useMemo(
    () => embeddingConfigFrom(modelCards, settings.embedding.embeddingCardId),
    [modelCards, settings.embedding.embeddingCardId],
  );

  // 当前会话选中的知识库（会话级，不发散到全局）
  const kbIds = useMemo(
    () => (activeSessionId ? (sessionKbIds[activeSessionId] ?? []) : []),
    [activeSessionId, sessionKbIds],
  );
  const setKbIds = useApp((s) => s.setSessionKbIds);

  // 知识库列表：只用来渲染选择器
  const [kbs, setKbs] = useState<Array<{ id: string; name: string }>>([]);
  useEffect(() => {
    void listKbs()
      .then((list) => setKbs(list.map((k) => ({ id: k.id, name: k.name }))))
      .catch(() => setKbs([]));
  }, []);

  // 组装 system prompt：角色 + 工作区信息 + 技能索引
  const buildSystemPrompt = useCallback(
    (
      ws: typeof workspace,
      skillList: SkillLink[],
      mcpCatalog = '',
      probes: ToolProbe[] = [],
    ) => {
      const parts: string[] = [
        '你是 RemindAI，一个运行在用户桌面上的 AI 助手。你可以直接读写用户的工作区文件、执行命令。',
        '',
        // 模型很容易写「现在我去做X」然后就不动了 —— 而循环以「本轮没有工具调用」
        // 作为结束条件，等于自己把任务停掉。明确要求它边说边做。
        '重要：不要只宣告「接下来我要做 X」然后停下。要么在同一条回复里直接调用工具把它做完，' +
          '要么先做完再汇报。任务没完成时不要输出总结性收尾语。',
        '',
        '视觉产出怎么选（重要，别选错）：',
        '- 写实照片感 / 插画 / 创意图像 / 情绪表达（如「小猫躺在沙发上睡觉」）→ 用 generate_image，交给专业绘图模型。',
        '- 数据可视化（柱状图、折线、饼图、雷达、散点、热力、箱线）→ 绝对不要用 generate_image。',
        '  图像模型不会算坐标轴刻度和数值，画出来一定是错的。正确做法是用 run_python + matplotlib/seaborn',
        '  生成 PNG 存到工作区，然后在回复里用 ![](相对路径) 引用出来。',
        '- 流程图 / 架构图 / 时序图 → 优先写 Mermaid 或 SVG 代码，精确且可改；这类图同样不要用 generate_image。',
        '- 判断标准：需要「准确表达数据或结构」就用代码，需要「好看、像照片」才用绘图模型。',
        '',
        '工作原则：',
        '- 先理解再动手。不清楚需求时先问，不要猜测。',
        '- 完成任务后简要汇报你做了什么，不要罗列工具调用流水账。',
        '- 如果任务已经完成，直接说明结论，不要再调用工具。',
        '- 清理自己的测试进程时别把自己（RemindAI）杀掉：不要按名字结束 msedgewebview2 ——',
        '  RemindAI 的窗口就跑在它里面（也是所有 WebView2 应用共用的进程名），杀了 = 窗口黑屏 + 任务当场断，',
        '  工具也会直接拒绝这种命令。按 PID 杀：Get-Process -Id <pid> | Stop-Process -Force',
        '  （PID 从 shell_exec_background 的返回或 process_list 拿）。',
        '',
        '关于并行调研：当任务需要同时理解多个文件/模块，或可以拆成几个互不依赖的',
        '独立调查时，用 spawn_subagents 派生只读子 Agent 并行处理，比你自己一个个读更快。',
        '子 Agent 看不到我们的对话，所以每个 task 必须自包含。任务简单时不要用。',
        '',
        '关于并行调用：同一轮里可以一次发多个互不依赖的工具调用（最多 8 个同时跑，',
        '谁先跑完队列里下一个自动补上）。判据是「会不会碰同一个东西」：读写不同文件、',
        '画图、系统探测都能同时跑；**同一个文件的读写/写写**、shell_exec 这类命令会排队等。',
        '要画 10 张图就一轮里发 8 个 generate_image、下一轮再补 2 个，不要一张一张发；',
        '要改几个互不相干的文件也一样，一轮里一起发，别一个个串着来。',
        '搜索代码优先 fs_search，用 path 指定目录或文件、glob 过滤、max_results 限量。独立搜索分开并行，no_match 无需原样重试。',
        'shell_exec 已在工作区根目录。Windows 下 rg 用目录加 -g "*.rs"，避免路径通配符、2>$null 和长串复合命令。',
        'PowerShell 取前几行可用 Select-Object -First 15 -Wait。已有部分输出时先检查，再单独排查失败步骤。',
        '',
        '自己写完程序要自测（别只看"进程活着"就宣布成功）：',
        '- 后台启动：shell_exec_background（返回 job_id 和 pid）→ shell_job_info 看 PID / 是否还活着 →',
        '  shell_job_output 看输出/报错，shell_job_kill 收尾。',
        '- 桌面程序：process_list 确认进程活着 → wait_for_window 等窗口出现 →',
        '  window_capture 抓图（或 screen_capture 兜底），看图判断有没有白屏/报错页/错位。',
        '  抓的是窗口自己的渲染内容，被遮挡不影响；最小化的窗口抓不到，先 window_restore。',
        '- 日志：log_tail 看文件尾部（可加 pattern 过滤），比整份 fs_read 省 token。',
        '- 抓到的图会作为卡片显示给用户，所以"我看过了"这句话是有据可查的。',
        '- 报错弹窗（window_list 里多出一个标题带「错误 / Error / 调试」之类的新窗口）：',
        '  先 window_text 读窗口文字（MessageBox 的正文和按钮文字都在子控件里，比看图准）→',
        '  window_capture 存档 → close_window 把它关掉（等价点右上角 X，不用抢焦点）→',
        '  再接着排查。close_window 说没关掉就 key_press enter / esc 再试。',
        '- 要动手测（点按钮 / 输入框打字 / 按快捷键）：mouse_click / key_press / key_type，',
        '  点完再 window_capture 看结果。坐标用的是 window_capture 那张图上的像素；',
        '  注入前会激活目标窗口并复核前台，激活不了会直接报错（不会盲点）。',
        '- 手机（Android）：adb_devices 看设备拿 serial → adb_install（apk 可不填：自动挑工作区里最新构建的',
        '  那个 .apk，split 一起装；launch:true 装完直接开主界面）→ adb_screenshot 抓屏',
        '  （图会作为卡片显示，支持图片的模型能直接看）→ adb_tap / adb_swipe / adb_key 点按滑',
        '  （坐标 = 截图上的像素）→ adb_logcat 看日志 / adb_shell 跑 getprop、dumpsys、am start。',
        '- 找控件别靠估像素：adb_ui { text: "开始" } 列出控件（text / desc / resource-id + bounds + center），',
        '  center 直接就是 adb_tap 的 x / y；adb_current 看当前前台 App/Activity、分辨率密度、是否锁屏。',
        '  息屏/锁屏不用自己管：adb_screenshot / adb_tap / adb_ui 会自动唤醒+解锁（用 设置 → 手机 里存的 PIN，',
        '  解不开会回 SCREEN_LOCKED）；也可以直接 adb_unlock（stay_on:true 让屏幕常亮）。',
        '  构建用 shell_exec 跑 gradlew（本机有 java 18 / kotlinc / ANDROID_HOME）；',
        '  签名冲突是 INSTALL_FAILED_UPDATE_INCOMPATIBLE → reinstall:true（先卸载再装，清数据）；',
        '  手动模式下 adb_shell / adb_install / adb_tap 等要确认，adb_devices / adb_screenshot / adb_logcat 不用。',
      ];

      // 长期记忆的使用规则：只在「记忆存储」开着时才有 memory_store 工具（否则不提，
      // 免得模型去调一个不存在的工具）。自动抽取还会在任务收尾时再过一道，
      // 这里让它在对话中途就顺手记下该记的。
      {
        const st = useApp.getState().settings;
        if (st.embedding.memoryStore) {
          parts.push(
            '',
            '关于长期记忆（memory_store / memory_recall）：',
            '- 该记：用户的长期偏好（语言/风格/工具）、项目约定（构建测试命令、目录与命名规范）、',
            '  重要决策及原因、反复出现的背景（用户在做什么项目、环境限制）、用户纠正过的错误认知。',
            '- 不该记：一次性的临时状态、能从代码或文件里直接读到的内容、泛泛的常识与客套。',
            '- 写之前先 memory_recall 查有没有相关的旧记忆：同一件事换了结论（「改用 pnpm 了」）',
            '  要把旧记忆的 id 填进 supersedes，否则旧结论会留在召回结果里误导后面。',
            '- 拿不准就不记；一条一句话说清、自包含（别写「上面那个」「刚才说的」这种指代）。',
          );
        }
      }

      if (skillList.length > 0) {
        parts.push('', t('chat.skillsSection'));
        parts.push(t('chat.skillsHint'));
        // 只给名字等于让模型猜：一句话用途 + 体量，它才能判断要不要展开
        for (const s of skillList) {
          if (!s.valid) continue;
          const desc = (s.description ?? '').replace(/\s+/g, ' ').trim();
          const size = s.body_chars > 0 ? `约 ${s.body_chars} 字` : '';
          const tail = [desc, size].filter(Boolean).join('，');
          parts.push(tail ? `- ${s.name}：${tail}` : `- ${s.name}`);
        }
      }

      if (mcpCatalog) {
        parts.push('', mcpCatalog);
      }

      // 本机能用哪些命令行工具：模型看不到环境，不告诉它就只能瞎试
      const foundProbes = probes.filter((p) => p.found);
      if (foundProbes.length > 0) {
        parts.push('', t('tools.envProbeHint', { n: foundProbes.length }));
        for (const p of foundProbes) {
          parts.push(
            `- ${p.name}${p.version ? ` ${p.version}` : ''}（\`${p.command}\`）：${p.purpose}`,
          );
        }
        parts.push(t('tools.envProbeMore'));
      } else if (probes.length > 0) {
        parts.push('', t('tools.envProbeNone'));
      }

      // 环境事实（工作区路径）放在最后 —— 借鉴 deepseek-harness 的「环境后缀」做法：
      // 前面的身份 + 指令 + 工具指导对同一个模型可逐字复用，机器/工作区相关的
      // 东西靠后，换工作区时被打断的前缀尽可能短。
      parts.push(
        '',
        t('chat.workspacePath', { path: ws?.path ?? t('chat.notSelected') }),
        '所有相对路径都相对于这个工作区根目录。',
      );

      return parts.join('\n');
    },
    [],
  );

  // 把 UI 消息转成线协议消息。
  //
  // 当前会话优先用运行时缓存（包括已释放的工具结果）；继承历史按快照还原。
  const toWire = useCallback((list: Message[], sid: string): WireMessage[] => {
    const results = toolResultsRef.current[sid] ?? {};
    const out: WireMessage[] = [];
    for (const m of list) {
      if (m.role === 'tool') {
        out.push({ role: 'tool', content: m.content, toolCallId: m.toolCallId, sourceId: m.id });
        continue;
      }
      if (m.role === 'assistant' && m.toolCalls?.length) {
        out.push({
          sourceId: m.id,
          role: 'assistant',
          content: m.content,
          toolCalls: m.toolCalls.map((tc) => ({
            id: tc.id,
            name: tc.name,
            arguments: JSON.stringify(tc.arguments),
          })),
        });
        // 紧跟它的 tool 结果：协议要求成对且相邻
        for (const tc of m.toolCalls) {
          // 分支按消息中的历史版本回填，避免不同会话里同名调用 ID 互相覆盖。
          const result = m.sessionId === sid ? (results[tc.id]?.content ?? tc.result) : tc.result;
          if (result !== undefined) {
            out.push({ role: 'tool', content: result, toolCallId: tc.id });
          } else {
            // 补一个占位结果。协议硬要求：assistant(tool_calls) 后面必须跟齐
            // 对应数量的 tool 消息，缺一个下一轮请求就直接被拒（"tool_calls must be
            // followed by tool messages"）。中断 / 重启后缓存里必然有缺口 ——
            // 以前这里是直接跳过，等于"继续"一按就报错。
            out.push({
              role: 'tool',
              toolCallId: tc.id,
              content: JSON.stringify({
                error: 'NO_RESULT',
                message: '这次工具调用没有拿到结果（上一轮在执行中被中断）。需要的话请重新调用。',
              }),
            });
          }
        }
        continue;
      }
      // 空的 assistant 消息（还没产出就被打断 / 只有错误）对模型没有任何信息量，
      // 有些提供方还会直接拒空 content。跳过它，别把垃圾带进上下文。
      if (m.role === 'assistant' && !m.content.trim() && !m.toolCalls?.length) continue;
      out.push({ role: m.role, content: m.content, sourceId: m.id });
    }
    return out;
  }, []);

  /** 选文件：只收文本类，二进制读进来是乱码，对模型没意义 */
  const pickAttachments = useCallback(async () => {
    try {
      const picked = await open({
        multiple: true,
        title: t('chat.attach'),
        filters: [
          {
            name: t('chat.textFile'),
            extensions: [
              'txt', 'md', 'markdown', 'json', 'yaml', 'yml', 'csv', 'log',
              'ts', 'tsx', 'js', 'jsx', 'py', 'rs', 'go', 'java', 'c', 'h',
              'cpp', 'hpp', 'cs', 'rb', 'php', 'sh', 'html', 'css', 'sql', 'toml', 'ini',
            ],
          },
        ],
      });
      if (!picked) return;
      const list = Array.isArray(picked) ? picked : [picked];

      const next: Attachment[] = [];
      for (const path of list) {
        try {
          const meta = await api.fileStat(path);
          next.push({
            id: uid(),
            name: path.split(/[\\/]/).pop() ?? path,
            path,
            size: meta.size,
            mime: 'text/plain',
          });
        } catch {
          // 读不到就跳过这一项
        }
      }
      const current = useApp.getState();
      if (current.activeSessionId !== activeSessionId || current.activeWorkspaceId !== activeWorkspaceId) return;
      if (next.length > 0) setAttachments((a) => [...a, ...next]);
    } catch (e) {
      toast('error', e instanceof Error ? e.message : String(e));
    }
  }, [t, toast, activeSessionId, activeWorkspaceId]);

  /**
   * 切换这次会话用的模型卡。
   * 写到会话上而不是改全局默认 —— 不同对话可以用不同模型，
   * 改全局默认会影响所有会话。
   */

  /** 清空当前对话的消息（不动会话本身，标题保留） */
  const clearSession = useCallback(() => {
    if (!activeSessionId) return;
    void clearSummary(activeSessionId);
    setMessages([]);
    toast('success', t('chat.cleared'));
  }, [activeSessionId, setMessages, toast, t]);

  const setSessionModelCard = useCallback(
    (cardId: string) => {
      if (!activeSessionId) return;
      updateSession(activeSessionId, { modelCardId: cardId });
    },
    [activeSessionId, updateSession],
  );

  const validSkills = useMemo(() => skills.filter((x) => x.valid), [skills]);

  /**
   * 资源账本：每个会话一份。
   *
   * 为什么按会话分：跑完一轮后，技能正文/大输出还留在那个会话的历史里，
   * 账本要跟历史对齐；不同会话各算各的。
   */
  const ledgerRef = useRef<Record<string, ResourceLedger>>({});
  /**
   * 每个会话的 MCP 激活表：serverId → { 激活轮次, 最后使用轮次 }。
   *
   * 会话级（跨消息）持有 + 闲置超时卸下 —— 服务器 schema 每轮都要重发，
   * 不超时的话一小时前提过的那台会一直占着几千 token。
   */
  const mcpActiveRef = useRef<Record<string, ActivationMap>>({});
  /**
   * 每个会话的工具结果（callId → 结果）。
   *
   * 运行中保留最新结果，资源释放只影响本会话的发送内容。
   */
  const toolResultsRef = useRef<
    Record<string, Record<string, { name: string; content: string; ok: boolean }>>
  >({});
  /**
   * 会话累计轮次（跨用户消息）。
   *
   * 每条用户消息都是一次独立 runAgent，轮次会从 1 重新数；账本要判断
   * 「多少轮没用」，必须用这个累计值当基准传进去，否则跨消息永不淘汰。
   */
  const turnRef = useRef<Record<string, number>>({});

  const ledgerOf = useCallback((sid: string): ResourceLedger => {
    if (!ledgerRef.current[sid]) ledgerRef.current[sid] = new ResourceLedger();
    return ledgerRef.current[sid];
  }, []);

  const mcpActiveOf = useCallback((sid: string): ActivationMap => {
    if (!mcpActiveRef.current[sid]) mcpActiveRef.current[sid] = {};
    return mcpActiveRef.current[sid];
  }, []);

  /** 当前已连接的 MCP 服务器 id（由后端查询，不在 store 里） */
  const [mcpConnected, setMcpConnected] = useState<string[]>([]);

  const refreshMcp = useCallback(async () => {
    try {
      const ids = await call<string[]>('mcp_connected_ids');
      setMcpConnected(Array.isArray(ids) ? ids : []);
    } catch {
      setMcpConnected([]);
    }
  }, []);

  // 自动连接已经挪到 store.bootstrap（在 ready 之前完成），
  // 这里只负责把「当前连了哪些」同步到 UI 状态。
  useEffect(() => {
    void refreshMcp();
  }, [refreshMcp]);


  // 思考计时：跑起来之后每秒刷新一次
  useEffect(() => {
    setElapsed(runStartedAt === null ? 0 : Math.floor((Date.now() - runStartedAt) / 1000));
    if (runStartedAt === null) return;
    const timer = window.setInterval(() => {
      setElapsed(Math.floor((Date.now() - runStartedAt) / 1000));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [runStartedAt]);

  /** 选中一条斜杠命令：清空 / 展开类 / 模板类 三种处理 */
  const pickCommand = useCallback(
    (cmd: SlashCommand) => {
      if (cmd.localAction) {
        setInput(cmd.label + ' ');
        return;
      }
      if (cmd.icon === 'clear') {
        clearSession();
        setInput('');
        return;
      }
      // 带 expand 的命令：只放命令词进输入框，用户在后面写描述，
      // 发送时再展开成完整指令（和 V1 一致）。
      setInput(cmd.expand ? `${cmd.label} ` : cmd.template);
    },
    [clearSession, setInput],
  );

  /**
   * 发消息 / 续跑。
   *
   * `opts.continueFrom` = 「继续」模式：**不新增可见的用户消息、不删任何历史**，
   * 直接把现有上下文（含出错那条 assistant 消息和它的工具卡）交给模型，
   * 末尾追一句"从断点继续"。区别见 continueRun()。
   */
  async function send(
    overrideText?: string,
    opts?: {
      continueFrom?: string;
      continueError?: string;
      auto?: boolean;
      resume?: { sid: string; runId: string };
    },
  ): Promise<void> {
    if (versionSwitching()) return;
    const continuing = Boolean(opts?.continueFrom);
    let text = (overrideText ?? input).trim();
    if (!continuing && !text) return;
    const origin = useApp.getState();
    if (!opts?.resume && (origin.activeSessionId !== activeSessionId ||
        origin.activeWorkspaceId !== activeWorkspaceId || origin.running)) return;
    const files = opts?.auto || continuing ? [] : attachments;
    // 起标题要用用户原话，不是展开后的模板
    const rawForTitle = text;

    // 斜杠命令展开：模板类命令在这里把「/cmd 描述」换成完整指令
    const cmd = continuing
      ? undefined
      : buildCommands(skills, Boolean(workspace), archifyDir).find(
          (c) =>
            (c.expand || c.localAction) &&
            (text === c.label ||
              text.startsWith(`${c.label} `) ||
              text.startsWith(`${c.label}\n`)),
        );
    if (cmd?.localAction) {
      // Never present model output, queued inserts or continuation text as local commands.
      if (overrideText !== undefined || opts?.auto || opts?.resume) return;
      try {
        if (await runLocalAction(cmd.localAction, text.slice(cmd.label.length).trim())) setInput('');
      } catch (error) {
        toast('error', error instanceof Error ? error.message : String(error));
      }
      return;
    }
    if (cmd?.expand) {
      // 置灰的命令（比如 archify 资源缺失）别硬展开 —— 说清为什么不能用
      if (cmd.disabled) {
        toast('error', cmd.hintKey ? t(cmd.hintKey) : (cmd.hint ?? ''));
        return;
      }
      const desc = text.slice(cmd.label.length).trim();
      // 少数命令不写描述也能发（/archify-draw：按当前对话上下文画）
      if (!desc && cmd.requiresDescription !== false) {
        toast('error', t('slash.needDescription', { cmd: cmd.label }));
        return;
      }
      text = cmd.expand(desc);
    }
    if (!activeCard) {
      setComposeHint(t('chat.needModel'));
      return;
    }
    if (!workspace) {
      setComposeHint(t('chat.needWorkspace'));
      return;
    }
    if (!opts?.resume) {
      setComposeHint(null);
      if (origin.settings.notifyOnBlur && document.hasFocus()) void ensureNotifyPermission();
    }

    // 即使创建会话期间切换了工作区，也只写入实际创建的会话。
    const sid = opts?.resume?.sid ?? activeSessionId ?? await createSession(workspace.id);
    const state = useApp.getState();
    const owner = state.sessions.find(s => s.id === sid);
    if (!owner || owner.workspaceId !== workspace.id || tasks.current.has(sid) || state.runs[sid]?.running) return;
    if (opts?.resume && state.runs[sid]?.runId !== opts.resume.runId) return;
    const history = state.messagesBySession[sid] ?? (state.activeSessionId === sid ? state.messages : []);
    if (opts?.resume && !history.some(m => m.id === opts.resume?.runId)) return;
    let prefix: ReturnType<typeof inheritedHistory>;
    try {
      prefix = inheritedHistory(state.sessions, state.messagesBySession, sid);
    } catch (e) {
      toast('error', t('chat.branchFailed', { msg: e instanceof Error ? e.message : String(e) }));
      return;
    }
    // 用户自己发起的消息 → 「预算用尽后自动继续」的连续计数清零
    // （auto=true 是我们自己为了无人值守续的，不算用户动手）
    if (!continuing && !opts?.auto) budgetAutoContinueRef.current[sid] = 0;

    // 「继续」模式不产生用户消息：历史原样保留，别再凭空多出一句话
    const installCommand = continuing
      ? [...history].reverse().find(m => m.role === 'user')?.installCommand
      : cmd?.name === 'mcp-cti' || cmd?.name === 'plugin-cti' ? cmd.name : undefined;
    const userMsg: Message | null = continuing
      ? null
      : {
          id: uid(),
          sessionId: sid,
          role: 'user',
          content: text,
          ...(installCommand ? { installCommand } : {}),
          createdAt: new Date().toISOString(),
          ...(files.length > 0 ? { attachments: files } : {}),
        };
    // 第一条消息：如果标题还是默认的「新对话」，按内容起一个
    if (!continuing && !owner.parentId && history.length === 0) {
      const title = autoTitle(rawForTitle, {
        fallback: t('store.newSession'),
      });
      if (title && title !== t('store.newSession')) {
        renameSession(sid, title);
      }
    }

    if (userMsg) appendMessageTo(sid, userMsg);
    if (!overrideText && !continuing && state.activeSessionId === sid) {
      setInput('');
      setAttachments([]);
    }
    if (continuing) toast('info', t('chat.continueStarted'));
    const assistantId = uid();
    const task = new ChatTask(sid, assistantId, workspace.path, patch => setRun(sid, patch, assistantId));
    const { controller, registry } = task;
    tasks.current.set(sid, task);
    setRun(sid, {
      runId: assistantId, running: true, phase: 'preparing', startedAt: Date.now(), text: '', reasoning: '',
      reconnectAt: 0, reconnectAttempt: 0,
      approval: null, toolCalls: [], budget: null, budgetStopped: false,
    });
    const patchAssistant = (patch: Partial<Message>) => {
      if (useApp.getState().runs[sid]?.runId === assistantId) {
        updateLastAssistantIn(sid, patch, assistantId);
      }
    };
    appendMessageTo(sid, {
      id: assistantId,
      sessionId: sid,
      role: 'assistant',
      content: '',
      createdAt: new Date().toISOString(),
    });
    // 「插入发送」要靠它找到"插在哪条消息前面"
    runningAssistantRef.current[sid] = assistantId;

    let accText = '';
    let accReasoning = '';
    let reasoningStart = 0;
    const pendingToolCards: Array<{
      id: string;
      name: string;
      args: Record<string, unknown>;
      result?: string;
      ok?: boolean;
      cancelled?: boolean;
    }> = [];
    /** 把当前调用列表转成界面可直接渲染的形状（含已有结果） */
    const liveCards = (): ToolCall[] =>
      pendingToolCards.map((t) => ({
        id: t.id,
        name: t.name,
        arguments: t.args,
        result: t.result,
        ok: t.ok,
        cancelled: t.cancelled,
      }));

    let roundsSoFar = 0;
    let lastRunHadToolCalls = false;
    let doneReason: StopReason | null = null;
    let budgetStoppedNow = false;
    try {
      if (drawCard) registry.register(createImageTool({ card: drawCard, workspacePath: task.workspacePath }));

      // 子 Agent 工具：让主 Agent 能自己决定要不要并行调研。
      // 它复用同一个 registry，但只暴露只读工具给子 Agent。
      const readonlyToolDefs = registry
        .definitions()
        .filter((d) => SUBAGENT_READONLY_TOOLS.includes(d.name as never));
      const subAgentTool = createSubAgentTool({
        config: {
          sessionId: sid,
          networkRecovery: () => useApp.getState().settings.networkRecovery !== false,
          protocol: activeCard.protocol,
          baseUrl: activeCard.baseUrl,
          apiKey: activeCard.apiKey,
          modelId: activeCard.modelId,
          maxOutputTokens: activeCard.maxOutputTokens || 8192,
          contextWindow: activeCard.contextWindow || 128_000,
        },
        readonlyTools: readonlyToolDefs,
        executeReadonlyTool: async (name, args, signal) => {
          const res = await task.execute(name, args, signal);
          return { ok: res.ok, content: res.content };
        },
      });
      // 注册到本次 run 的可用工具里
      registry.register(subAgentTool);

      // 按当前配置装配动态工具：记忆 / 知识库 / 搜索 / MCP。
      // 未配置的能力不会注册，避免模型看到必然失败的工具。
      // 动态资源：每个会话一份账本、一份 MCP 激活集合
      const sessionKey = sid;
      const ledger = ledgerOf(sessionKey);
      const turnBase = turnRef.current[sessionKey] ?? 0;

      // 闲置超时：连着几轮没用到就卸下，别让旧服务器的 schema 一直占着
      {
        const cur = mcpActiveOf(sessionKey);
        const pruned = pruneIdleServers(cur, turnBase, DEFAULT_MCP_IDLE_TURNS);
        if (pruned.released.length > 0) {
          mcpActiveRef.current[sessionKey] = pruned.map;
          const names = pruned.released.map(
            (id) => settings.mcpServers?.find((m) => m.id === id)?.name ?? id,
          );
          logInfo(
            'mcp',
            `闲置 ${DEFAULT_MCP_IDLE_TURNS} 轮，卸下 MCP：${names.join('、')}`,
          );
          toast('info', t('chat.mcpIdleReleased', { names: names.join('、') }));
        }
      }
      const activeServers = new Set(Object.keys(mcpActiveOf(sessionKey)));

      const dynamicTools = buildDynamicTools({
        // 记忆工具**不再依赖嵌入模型**：没配嵌入卡也能用（走关键词召回兜底）。
        // 之前这里判了 embeddingCfg，没配嵌入时 memory_store/memory_recall 干脆不注册，
        // 模型连工具都看不到 —— 整条长期记忆静默失效。
        memory: {
          scope: memoryScope(workspace.id),
          embedding: embeddingCfg,
          storeEnabled: settings.embedding.memoryStore,
          recallEnabled: settings.embedding.memoryRecall,
          quotaMB: settings.embedding.memoryQuotaMB ?? 2048,
          // 让记住的内容能回溯到是哪句话导致的
          sourceQuestion: text,
        },
        kb:
          embeddingCfg && kbIds.length > 0
            ? { kbIds, embedding: embeddingCfg }
            : undefined,
        search: { config: settings.search, count: settings.searchCount },
        ledger,
        turn: () => turnBase + (turnRef.current[sessionKey] ?? 0),
      });
      for (const t of dynamicTools) registry.register(t);

      // ── MCP：全局共享，但按需引入 ──
      // 装配逻辑在 @/agent/mcp_setup，在线访客也调它，避免两份走样。
      // 工具链：只用现成快照，发消息时绝不触发探测。
      //
      // 探测要起 19 个进程，为了省点性能改成「用户点按钮才检测」。
      // 快照来自上次检测（持久化在存储槽里）；一次都没测过时提示词里就没有
      // 这段，模型会自己调用 env_probe（那是一次显式调用，不是后台轮询）。
      //
      // 运行开始时获取当前工具链快照。
      const probeSnapshot = useApp.getState().toolchain;

      // 每次发送都问一次后端：用户在 MCP 页刚连上的服务器，
      // 不该等到重启才进上下文（挂载时缓存的那份会过期）。
      let liveMcpIds = mcpConnected;
      try {
        const ids = await call<string[]>('mcp_connected_ids');
        if (Array.isArray(ids)) liveMcpIds = ids;
      } catch {
        /* 取不到就用上次的 */
      }
      try {
        await loadPlugins(registry, installCommand === 'plugin-cti');
      } catch (error) {
        if (installCommand === 'plugin-cti') throw error;
        toast('error', '加载插件失败 ' + String(error));
      }
      const markActive = (serverId: string) => {
        mcpActiveRef.current[sessionKey] = activateServer(
          mcpActiveOf(sessionKey), serverId, turnRef.current[sessionKey] ?? turnBase,
        );
        activeServers.add(serverId);
      };
      const mcpSetup = await setupMcp({
        connectedIds: liveMcpIds,
        servers: settings.mcpServers,
        registry,
        activeServers,
        // 模型主动激活时记下轮次（闲置超时按它算）
        onActivate: markActive,
      });
      const toolToServer = buildToolToServer(mcpSetup.conns, mcpSetup.exposedNames);
      if (installCommand === 'mcp-cti') {
        registry.register(mcpInstaller(registry, mcpSetup, {
          cards: () => useApp.getState().settings.mcpServers,
          save: persistMcpCard,
          activated: (id, names) => {
            markActive(id);
            const tools = mcpSetup.conns.find(c => c.serverId === id)?.tools ?? [];
            window.dispatchEvent(new CustomEvent('remindai:mcp-installed', { detail: { id, tools } }));
            for (const name of names) toolToServer[name] = id;
          },
        }));
      }
      const mcpCatalog = mcpSetup.catalog;

      // 注入数量记一条日志：模型说"不知道本机有什么"时，先看这里是不是 0
      logInfo(
        'chat',
        `工具链注入：${probeSnapshot.filter((p) => p.found).length}/${probeSnapshot.length} 项`,
      );

      /**
       * MCP 激活成本：schema 在 tools 数组里，不在消息里，账本看不到，
       * 这里估一个值塞进账本块，模型才知道「激活一台服务器要付多少」。
       */
      const mcpExtra = (): string[] => {
        if (activeServers.size === 0) return [];
        const lines: string[] = [];
        let total = 0;
        for (const id of activeServers) {
          const tools = mcpSetup.conns.find((c) => c.serverId === id)?.tools ?? [];
          const tokens = estimateMessagesTokens([
            { role: 'user', content: JSON.stringify(tools) },
          ]);
          total += tokens;
          const name = settings.mcpServers?.find((m) => m.id === id)?.name ?? id;
          lines.push(`- MCP「${name}」${tools.length} 个工具（约 ${tokens} tok，会话级激活）`);
        }
        if (total > 0) {
          lines.unshift(`## 已激活的 MCP 服务器（约 ${total} tok，计入工具定义）`);
          lines.push(
            '不再需要时可以用 resource_release 传入服务器名，从下一步起卸下它的工具。',
          );
        }
        return lines;
      };

      const fidelityNow = settings.compactionFidelity ?? 'balanced';
      const prior = [...prefix.messages, ...history];
      const cache = await openSummary(sid, prior, fidelityNow);
      if (controller.signal.aborted) return;
      const memo = cache.memo ?? (owner.forkMemo?.fidelity === fidelityNow ? owner.forkMemo : undefined);
      const covered = new Set(memo?.droppedIds ?? []);
      if (memo) logInfo('agent', '[' + sid + '] 复用已校验的摘要，跳过 ' + covered.size + ' 条历史消息');
      const config: AgentConfig = {
        networkRecovery: {
          sessionId: sid, runId: assistantId,
          enabled: () => useApp.getState().settings.networkRecovery !== false,
          onWait: (attempt, seconds) => {
            setRun(sid, { reconnectAt: Date.now() + seconds * 1000, reconnectAttempt: attempt }, assistantId);
          },
          onReconnect: () => {
            // 只撤回本次未完成的推理；上一轮已完成的推理与正文保持原样。
            accReasoning = accReasoning.slice(0, reasoningStart);
            task.stream(accText, accReasoning);
            task.setPhase('waiting');
            setRun(sid, { reconnectAt: 0, reconnectAttempt: 0 }, assistantId);
          },
        },
        onRequestStart: () => task.setPhase('waiting'),
        protocol: activeCard.protocol,
        baseUrl: activeCard.baseUrl,
        apiKey: activeCard.apiKey,
        modelId: activeCard.modelId,
        maxOutputTokens: activeCard.maxOutputTokens || 8192,
        systemPrompt: buildSystemPrompt(workspace, skills, mcpCatalog, probeSnapshot),
        tools: registry.definitions(),
        // 运行中激活 MCP 后，下一轮要能看到新工具
        getTools: () => registry.definitions(),
        contextWindow: activeCard.contextWindow || 128_000,
        // 模型卡勾了「支持图片」才把截图真的送进上下文（见 loop.ts / llm/*.ts）
        acceptsImages: activeCard.vision === true,
        // 动态资源：账本 + MCP 成本行 + 跨消息的轮次基准
        ledger,
        turnBase,
        // 释放要落到缓存上，否则下一条消息回填时又变回全文
        onEvict: (callId: string, text: string) => {
          const bag = toolResultsRef.current[sessionKey];
          if (bag && bag[callId]) bag[callId] = { ...bag[callId]!, content: text };
        },
        resourceExtra: mcpExtra,
        // 记录本次请求的固定成本（系统提示词 + 工具 schema），
        // 便于回答「新建会话一句话要付多少 token」这类问题
        ...(() => {
          try {
            const sysTokens = estimateMessagesTokens([
              { role: 'system', content: buildSystemPrompt(workspace, skills, mcpCatalog, probeSnapshot) },
            ]);
            const toolsJson = JSON.stringify(registry.definitions());
            log('debug', 'agent', `上下文基线：系统提示 ~${sysTokens} tok + 工具 ${registry.definitions().length} 个 ~${estimateText(toolsJson)} tok`);
          } catch {
            /* 只做统计，失败不影响发送 */
          }
          return {};
        })(),
        // 上下文压缩：超过窗口 50%（COMPACT_TRIGGER_RATIO）时，把更早的消息压成摘要。
        // 保留多少原文由设置里的「保真挡位」决定。
        compact: async (msgs, targetTokens): Promise<CompactResult> => {
          task.setPhase('preparing');
          const fidelity = settings.compactionFidelity ?? 'balanced';
          const res = await compactMessages(msgs, {
            fidelity,
            incremental: true,
            targetTokens,
            summarize: (head, fid) =>
              summarizeWithModel(
                {
                  networkRecovery: useApp.getState().settings.networkRecovery,
                  protocol: activeCard.protocol,
                  baseUrl: activeCard.baseUrl,
                  apiKey: activeCard.apiKey,
                  modelId: activeCard.modelId,
                  contextWindow: activeCard.contextWindow,
                  maxOutputTokens: activeCard.maxOutputTokens,
                },
                head,
                fid,
                controller.signal,
                cache,
              ),
          });
          // 摘要里保留一行「本次读过哪些技能 / 激活过哪些 MCP」，
          // 否则压缩之后模型不知道自己曾经知道什么，要么重复读要么以为没有。
          {
            const summaryMsg = res.messages.find(
              (m) => m.role === 'system' && (m.content ?? '').startsWith('[上下文摘要'),
            );
            const loaded = ledger.snapshot().filter((e) => e.state === 'loaded');
            if (res.dropped > 0 && summaryMsg && loaded.length > 0) {
              const names = [...new Set(loaded.map((e) => e.label))].slice(0, 10).join('、');
              summaryMsg.content += `\n\n[压缩时仍占用上下文的重型内容] ${names}（需要时重新读取）`;
            }
          }
          logInfo(
            'agent',
            `[${sid}] 上下文压缩（${fidelity}）：${res.dropped} 条并进摘要，约 ${res.before} → ${res.after} tokens`,
          );
          // 一条 UI 消息可能展开成多条工具结果，只缓存确实进入摘要的原消息 ID。
          const summaryMsg = res.messages.find(
            (m) => m.role === 'system' && (m.content ?? '').startsWith('[上下文摘要'),
          );
          if (summaryMsg && res.dropped > 0) {
            const ids = new Set(res.summarizedIds);
            // 只提交发送前已经落入历史的消息，不把本轮临时工具消息当作完整历史。
            const added = prior.filter(m => ids.has(m.id));
            if (added.length && !controller.signal.aborted && !summaryMsg.content.includes('（摘要过长，已截断）')) {
              for (const m of added) covered.add(m.id);
              await cache.commit({ summary: summaryMsg.content, droppedIds: [...covered], fidelity });
            }
          }
          return res;
        },
        // token 预算取模型卡声明的上下文窗口 —— 之前用的是独立的
        // settings.loopMaxTokens（硬编码 128k），跟模型卡的 1M 完全脱节，
        // 用户看到「128.0k」会以为配错了。
        budget: {
          maxTurns: settings.loopMaxTurns,
          maxToolCalls: settings.loopMaxToolCalls,
          maxTokens: settings.loopMaxTokens,
        },
        // 手动模式下，写/删/执行这类工具必须先问用户
        needsApproval: (name) =>
          isManual && (!registry.has(name) || (registry.requiresApproval(name) &&
            !useApp.getState().settings.toolGrantsBySession?.[sid]?.includes(registry.grantKey(name)))),
        // 同轮并发按「资源冲突」调度：不冲突就能一起跑（写不同文件也行），
        // 撞上同一个资源的写/读才排队；shell 这类黑盒独占。
        footprintOf: (name, args) => toolFootprint(name, args, workspace.path),
        toolConcurrency: 8,
        requestApproval: (callId, name, args) => task.requestApproval(callId, name, args),
        executeTool: async (name, args, signal) => {
          const res = await task.execute(name, args, signal);
          // images：工具产出的图（截图/生成图），模型支持图片时 loop 才会送进上下文
          return {
            ok: res.ok,
            content: res.content,
            ...(res.images?.length ? { images: res.images } : {}),
          };
        },
      };

      // 附件内容拼进用户消息：模型看到的是「正文 + 文件内容」，
      // 而消息气泡里只显示附件 chip，不重复展示一大段文本。
      let wireText = text;
      if (!continuing && files.length > 0) {
        const blocks = await Promise.all(
          files.map(async (a) => {
            try {
              const body = await api.readAbsolute(a.path, 200_000);
              return `### ${a.name}\n\`\`\`\n${body}\n\`\`\``;
            } catch (e) {
              return `### ${a.name}\n（读取失败：${e instanceof Error ? e.message : String(e)}）`;
            }
          }),
        );
        wireText = `${text}\n\n## 附件内容\n\n${blocks.join('\n\n')}`;
      }

      // 「继续」：历史里已经有全部上下文（含中断那条 assistant + 它的工具结果），
      // 不再追加可见的用户消息，只在末尾补一条"接着干"的提示。
      // UI 只显示本分支的消息；发请求时才拼上冻结的祖先消息。
      const wireList = prior.filter(m => !covered.has(m.id));
      if (userMsg) wireList.push({ ...userMsg, content: wireText });
      const wire = toWire(wireList, sessionKey);
      if (memo) wire.unshift({ role: 'system', content: memo.summary });
      if (prefix.summary) wire.unshift({ role: 'system', content: prefix.summary });
      if (continuing) {
        wire.push({ role: 'user', synthetic: true, content: buildContinuePrompt(opts?.continueError) });
      }

      // ───── 自动召回：把相关记忆与知识库片段注入这一轮 ─────
      // 放在 system 消息里而不是伪造 user 消息，避免模型把召回内容当用户说的话。
      // 召回同样不再要求嵌入模型：没配就退化成关键词匹配（Rust 侧会标 source=keyword）
      if (!continuing) {
        try {
          if (settings.embedding.memoryRecall) {
            const hits = await recallMemory(
              memoryScope(workspace.id),
              text,
              embeddingCfg,
              5,
            );
            if (hits.length > 0) {
              const src = hits[0]?.source ?? 'semantic';
              const header = t(src === 'keyword' ? 'chat.recallKeyword' : 'chat.recallSemantic');
              wire.unshift({
                role: 'system',
                content: `${header}\n${hits.map((h) => `- ${h.text}`).join('\n')}`,
              });
            }
          }
        } catch {
          // 召回失败不影响对话
        }
      }

      if (controller.signal.aborted) return;
      for await (const ev of runAgent(config, wire, {
        signal: controller.signal,
        inbox: {
          drain: () => {
            // 取走并清空（splice 而不是「换个新数组」—— 换数组时手里那份
            // 引用还对，但语义太绕，容易在别处被改出新旧两个队列）
            return inboxesRef.current[sid]?.splice(0) ?? [];
          },
          // 模型准备收尾时问一句「还有没有要补的」，有就不结束本轮
          has: () => (inboxesRef.current[sid]?.length ?? 0) > 0,
        },
        // 这就是「Loop 改成自动 Loop」的落点：
        // 一轮结束后由 decideContinuation 判断要不要自己接着跑，
        // 用户不需要看到 Loop 开关，也不需要手动说"继续"。
        shouldContinue: (loopState) => {
          // 全自动：不再依赖用户开关，只受内部安全上限约束
          const decision = decideContinuation({
            stopReason: 'completed',
            state: loopState,
            finalText: accText,
            roundsSoFar,
            maxAutoRounds: MAX_AUTO_ROUNDS,
            lastTurnHadToolCalls: lastRunHadToolCalls,
          });
          const reason = t(`loop.cont.${decision.reasonCode}`, decision.reasonParams);
          if (decision.cont) {
            roundsSoFar++;
            toast('info', t('chat.autoContinue', { n: roundsSoFar, reason }));
          } else if (roundsSoFar > 0) {
            toast('info', t('chat.autoStop', { reason }));
          }
          return decision.cont;
        },
        // 预算耗尽时自动续期，而不是硬停
        autoExtend: true,
        onExtend: (info) => {
          toast('info', t('chat.budgetExtended', { reason: translateExtendReason(t, info) }));
        },
      })) {
        switch (ev.type) {
          case 'token':
            task.setPhase('writing');
            accText += ev.text;
            task.stream(accText, accReasoning);
            break;
          case 'reasoning':
            task.setPhase('thinking');
            accReasoning += ev.text;
            task.stream(accText, accReasoning);
            break;
          case 'budget_extended':
            // 已经在 onExtend 里提示过，这里不重复弹
            break;
          case 'tool_start': {
            task.setPhase('tools');
            // MCP 工具被调用 → 那台服务器续命，避免刚用就被判闲置
            const srv = toolToServer[ev.name];
            if (srv) {
              mcpActiveRef.current[sessionKey] = touchServer(
                mcpActiveOf(sessionKey),
                srv,
                turnRef.current[sessionKey] ?? turnBase,
              );
            }
            lastRunHadToolCalls = true;
            dbg('tool', `▶ ${ev.name} ${JSON.stringify(ev.args).slice(0, 200)}`);
            logInfo('tool', `▶ ${ev.name} ${JSON.stringify(ev.args).slice(0, 300)}`);
            pendingToolCards.push({ id: ev.callId, name: ev.name, args: ev.args });
            // 界面当场就能画：运行中的工具卡走 run 状态，
            // 不等整轮结束（那条 assistant 消息此刻 content 还是空，会被消息列表藏起来）
            setRun(sid, { toolCalls: liveCards() }, assistantId);
            patchAssistant({
              toolCalls: pendingToolCards.map((t) => ({
                id: t.id,
                name: t.name,
                arguments: t.args,
              })),
            });
            break;
          }
          case 'tool_result': {
            dbg('tool', `◀ ${ev.callId} ok=${ev.ok}`);
            logInfo(
              'tool',
              `◀ ${ev.callId} ${ev.cancelled ? '已停止' : ev.ok ? '成功' : '失败'}${
                ev.result ? ` · ${String(ev.result).slice(0, 200)}` : ''
              }`,
            );
            const card = pendingToolCards.find(t => t.id === ev.callId && t.name === ev.name && t.ok === undefined);
            if (card) {
              card.result = ev.result;
              card.ok = ev.ok;
              card.cancelled = ev.cancelled;
            }
            setRun(sid, { toolCalls: liveCards() }, assistantId);
            // 存一份给下一条用户消息用（tool 结果不进 store 的消息列表）
            {
              const bag = (toolResultsRef.current[sessionKey] ??= {});
              bag[ev.callId] = { name: ev.name, content: ev.result, ok: ev.ok };
            }
            break;
          }
          case 'turn_start':
            reasoningStart = accReasoning.length;
            // 累计绝对轮次：下一次发消息时拿它当基准，账本才能跨消息算闲置
            turnRef.current[sessionKey] = turnBase + ev.turn;
            break;
          case 'evict':
            // 定点释放：省下的 token 记进日志，并在界面上轻提示一下
            logInfo(
              'agent',
              `释放重型内容 ${ev.released.length} 项（${ev.released
                .map((r) => `${r.label}:${r.reason}`)
                .join('、')}），约省 ${ev.saved} tok`,
            );
            toast('info', t('chat.resourcesReleased', { n: ev.released.length, saved: ev.saved }));
            break;
          case 'injected':
            // 话在 insertSend 那一刻就已经落进对话记录了（插在 assistant 前面）。
            // 这里**不再往记录里加东西** —— 再加一遍就是重复消息。
            // 只把「已消费」的 id 从账本里划掉，并记一行日志。
            {
              const ids = insertedIdsRef.current[sid] ?? [];
              insertedIdsRef.current[sid] = ids.slice(ev.count);
            }
            logInfo('agent', `已把 ${ev.count} 条补充内容并入上下文`);
            break;
          case 'compact':
            if (ev.localOnly) {
              toast('info', t('chat.contextTrimmed'));
              break;
            }
            dbg('agent', `压缩 ${ev.dropped} 条：${ev.before} → ${ev.after} tokens`);
            toast(
              'info',
              t('chat.contextCompacted', {
                n: ev.dropped,
                before: Math.round(ev.before / 1000),
                after: Math.round(ev.after / 1000),
              }),
            );
            break;
          case 'budget':
            setRun(sid, { budget: ev }, assistantId);
            break;
          case 'usage':
            {
              // 命中率要写进日志：不然「钱花在哪」永远查不出来（以前只有 prompt 总数）
              const cache = cacheUsageLog(ev.cacheReadTokens, ev.promptTokens);
              log(
                'debug',
                'agent',
                `本次请求 prompt ${ev.promptTokens} tok（${cache}）· 输出 ${ev.completionTokens} tok`,
              );
            }
            break;
          case 'approval_request':
            // requestApproval 会在创建等待队列后发布确认条。
            break;
          case 'error': {
            // 请求失败直接写进这条 assistant 消息里，摆在对话流中；
            // 不再弹顶部通知栏 —— 用户要看得到"是哪一轮失败、失败在什么地方"。
            const info = classifyLlmError(ev.message);
            patchAssistant({
              error: {
                kind: info.kind,
                message: t(`chat.err.${info.kind}`),
                hint: t(`chat.errHint.${info.kind}`),
                // 原始报错单独放一个字段：卡片里默认折叠，点开才看
                detail: info.detail || ev.message,
                at: new Date().toISOString(),
              },
            });
            logError('agent', ev.message);
            break;
          }
          case 'done':
            // 预算是「用完即停」，要让用户看到还能继续
            doneReason = ev.reason;
            budgetStoppedNow =
              ev.reason === 'max_turns' ||
              ev.reason === 'max_tool_calls' ||
              ev.reason === 'token_budget' ||
              ev.reason === 'time_budget';
            setRun(sid, { budgetStopped: budgetStoppedNow }, assistantId);
            break;
          default:
            break;
        }
      }
    } catch (e) {
      doneReason = 'error';
      if (controller.signal.aborted) return;
      // 循环外抛出来的异常（不是 LLM 请求错误，那条走的是 error 事件）：
      // 以前只弹一个会消失的 toast，消息里什么都没有 —— 看起来又是「突然停了」。
      // 现在落成同一条错误条（错误消息 + 「继续」按钮），和网络失败复用一套。
      const msg = e instanceof Error ? e.message : String(e);
      logError('agent', `循环异常：${msg}`);
      const info = classifyLlmError(msg);
      patchAssistant({
        error: {
          kind: info.kind,
          message: t(`chat.err.${info.kind}`),
          hint: t(`chat.errHint.${info.kind}`),
          detail: info.detail || msg,
          at: new Date().toISOString(),
        },
      });
      toast('error', msg);
    } finally {
      task.finish();
      if (tasks.current.get(sid) === task) tasks.current.delete(sid);
      const resume = { sid, runId: assistantId };
      // 插话没赶上这一轮（用户在最后一步才发）。
      //
      // 它**已经在对话记录里了**（insertSend 时就落库），所以这里绝不能再用
      // send(text) 补发 —— 那会多出一条重复的用户消息。改成「继续」一轮：
      // 上下文里已经有这句话，追一句"接着做"让模型回应它。
      // 用户主动点停止（aborted）时不自动续 —— 他已经说了不要跑了，
      // 那句话照样留在记录里，下次发消息/点继续时自然带上。
      const leftover = inboxOf(sid).splice(0, inboxOf(sid).length);
      if (leftover.length > 0 && !controller.signal.aborted) {
        window.setTimeout(
          () => void send(undefined, { resume, continueFrom: insertedIdsRef.current[sid]?.[0] ?? sid }),
          160,
        );
      }
      if (leftover.length === 0) {
        // 全部被 loop 消费掉了，id 账本清空
        delete insertedIdsRef.current[sid];
      }
      // ── 预算用尽之后 ──
      // 无人值守模式（默认开）：不等人，自动接着跑一轮（等同替你点一下「继续」）；
      // 关掉它就停在这儿，等用户点 BudgetBar 上的「继续」——那个按钮的 tooltip
      // 写着「用尽前已经做了什么」（多少轮 / 多少次工具 / 多少 token / 多久）。
      if (budgetStoppedNow && !controller.signal.aborted && leftover.length === 0) {
        // 运行期间无人值守设置可能已改变。
        const unattended = useApp.getState().settings.unattendedMode !== false;
        if (!unattended) {
          logInfo('agent', '预算用尽 → 无人值守模式关着，停下等用户点「继续」');
        } else {
          const n = (budgetAutoContinueRef.current[sid] ?? 0) + 1;
          budgetAutoContinueRef.current[sid] = n;
          if (n <= MAX_BUDGET_AUTO_CONTINUES) {
            logInfo('agent', `预算用尽 → 无人值守模式自动继续（第 ${n} 次）`);
            toast('info', t('chat.budgetAutoContinue', { n }));
            window.setTimeout(() => void send(t('budget.continuePrompt'), { auto: true, resume }), 160);
          } else {
            logInfo(
              'agent',
              `预算用尽 → 已连续自动继续 ${MAX_BUDGET_AUTO_CONTINUES} 次，停下等用户看一眼`,
            );
            toast('info', t('chat.budgetAutoContinueLimit', { n: MAX_BUDGET_AUTO_CONTINUES }));
          }
        }
      }
      delete runningAssistantRef.current[sid];

      setRun(sid, { running: false, text: '', reasoning: '', toolCalls: [], approval: null,
        reconnectAt: 0, reconnectAttempt: 0 }, assistantId);
      const taskCompleted = doneReason === 'completed' && !controller.signal.aborted && pendingToolCards.length > 0;
      patchAssistant({
        content: accText,
        reasoning: accReasoning || undefined,
        // 用户点了停止 / 任务被中断：留个标记，重启后也能看出这条是半截的
        ...(controller.signal.aborted ? { interrupted: true } : {}),
        // 「任务完成」的记号：模型自己收尾（不是撞预算、报错、被中断），
        // 而且这轮真的调过工具 —— 纯闲聊回一句不该挂个 🎉。
        // completedAt 是结束时间点（界面显示在 🎉 标记后面）。
        ...(taskCompleted
          ? { completed: true, completedAt: new Date().toISOString() }
          : {}),
        producedFiles: collectProducedFiles(pendingToolCards),
        toolCalls: pendingToolCards.length ? liveCards() : undefined,
      });

      // 任务完成时如果窗口在后台，发一条系统通知
      const current = useApp.getState();
      if (taskCompleted && leftover.length === 0 && current.settings.notifyOnBlur) {
        const title = current.sessions.find(s => s.id === sid)?.title;
        void notify({ title: 'RemindAI', body: [t('chat.taskDone'), title].filter(Boolean).join(' · ') });
      }

      // ── 长期记忆自动抽取 ──
      //
      // 之前唯一写入方式是「模型自己想起来调 memory_store」—— 实践里它基本想不到，
      // 记忆库一直是 0 条。所以任务收尾后在这里自动跑一次判定：
      // 「这轮有没有以后还会用到的事实」，有就自动入库（写前先查重、冲突走 supersedes）。
      // 用同一张模型卡；失败静默（记忆是锦上添花，不能拖垮对话）；用户中止的轮次不抽。
      if (
        settings.embedding.memoryStore &&
        doneReason === 'completed' &&
        !controller.signal.aborted &&
        activeCard &&
        accText.trim()
      ) {
        const turnUserText = continuing
          ? (history.filter((m) => m.role === 'user').slice(-1)[0]?.content ?? '')
          : text;
        void extractMemoriesFromTurn({
          target: { ...activeCard, networkRecovery: current.settings.networkRecovery },
          userText: turnUserText,
          assistantText: accText,
          scope: memoryScope(workspace.id),
          embedding: embeddingCfg,
          quotaMB: settings.embedding.memoryQuotaMB ?? 2048,
          signal: controller.signal,
        })
          .then((r) => {
            if (r.stored > 0) {
              logInfo('memory', `自动记住 ${r.stored} 条：${r.items.map((x) => x.text).join('；').slice(0, 200)}`);
              toast('info', t('chat.memorySaved', { n: r.stored }));
            }
          })
          .catch(() => undefined);
      }
    }
  }

  /**
   * 插入发送。
   *
   * 没有任务在跑时等同「发送」；有任务在跑时不打断它，
   * 把这句话塞进插话队列，下一轮请求前并进上下文。
   * 这样用户不用等 Agent 干完才能补充要求。
   */
  /**
   * 出错后的「继续」。
   *
   * 和「重新生成」是两回事：
   * - 重新生成：把这轮删掉重问（truncateFrom → 填回输入框）；
   * - 继续：**什么都不删**，出错那条消息（含思考、工具卡、错误说明）原样留着，
   *   在它后面新起一条 assistant 消息，把已有上下文带给模型，末尾追一句"接着做"。
   *
   * 这样「重试」不再是"白干一遍"：已经跑出来的东西还在，工作接着往前走。
   */
  const continueRun = useCallback(
    (assistantMsgId: string) => {
      if (running) return;
      const msg = messages.find((m) => m.id === assistantMsgId);
      if (!msg || msg.role !== 'assistant') return;
      // 点过就定格成「已继续」：不然按钮一直可点，连点两下能连起两个 run
      if (msg.error?.continued) return;
      if (msg.error) {
        updateMessage(assistantMsgId, { error: { ...msg.error, continued: true } });
      }
      void send(undefined, {
        continueFrom: assistantMsgId,
        continueError: msg.error?.message,
      });
    },
    [running, messages, send, updateMessage],
  );

  const insertSend = useCallback(() => {
    const text = input.trim();
    if (!text) return;
    if (!running) {
      void send();
      return;
    }
    const sid = activeSessionId ?? '';
    const task = tasks.current.get(sid);
    if (!task || task.controller.signal.aborted || useApp.getState().activeSessionId !== sid) return;
    // ① 立刻落进对话记录（并落盘）—— 位置是「当前这轮主对话之后、输出之前」。
    //
    // 以前要等 injected 事件才落库，等于在内存里悬着：这中间一旦中断（报错 / 点停止 /
    // 崩溃 / 关窗），这句话就没了 —— 用户明明说了，记录里却没有，下一轮上下文里也没有。
    // 现在先写进记录：**哪怕这一轮根本没跑完，它也留在对话记录和之后的上下文里**。
    // 顺序上插在正在生成的那条 assistant 消息前面，多次插入按到达先后排好。
    const msgId = uid();
    insertMessageBeforeIn(sid, runningAssistantRef.current[sid] ?? '', {
      id: msgId,
      sessionId: sid,
      role: 'user',
      content: text,
      createdAt: new Date().toISOString(),
      inserted: true,
    });
    // ② 再进插话队列：真正"并进上下文"的那一刻由 loop 去 drain（本轮内生效）
    inboxOf(sid).push({
      role: 'user',
      content: `${INSERT_MARKER}\n${text}`,
    });
    // 记下这条消息的 id：injected 时用它把状态收尾；插话没赶上这一轮时也用它兜底
    insertedIdsRef.current[sid] = [...(insertedIdsRef.current[sid] ?? []), msgId];
    setInput('');
    toast('info', t('chat.insertQueuedNext'));
  }, [input, running, send, activeSessionId, insertMessageBeforeIn, setInput, t, toast]);

  const stop = useCallback(() => {
    // 只停当前会话那个任务，别顺手把别的会话的活儿也掐了
    const sid = activeSessionId;
    if (sid && useApp.getState().activeSessionId === sid) tasks.current.get(sid)?.controller.abort();
  }, [activeSessionId]);

  /** 导出当前对话 */
  /** 长截图：把整个对话栅格化成 PNG 下载 */
  const doLongShot = useCallback(async () => {
    const el = messagesRef.current;
    if (!el) {
      toast('error', t('chat.shotNoTarget'));
      return;
    }
    setShooting(true);
    try {
      // 依次退：CSS 变量 -> body 的实际背景 -> 白。
      // 只读 --bg 不够稳：变量没定义或还没应用主题时会是空串，导出就成透明底。
      const rootStyle = getComputedStyle(document.documentElement);
      const bodyStyle = getComputedStyle(document.body);
      const bg =
        rootStyle.getPropertyValue('--bg').trim() ||
        bodyStyle.backgroundColor ||
        '#ffffff';
      // 单页上限 4000 CSS 像素，超过自动切多张，与 V1 的分页思路一致
      const shots = await captureConversation(el, { background: bg, pageHeight: 4000 });
      const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
      // 目录和文件名交给用户选：一张走「另存为」，多张走「选目录 + 自动编号」
      const saved = await saveImages(shots, `conversation-${stamp}`);
      if (saved.length === 0) {
        toast('info', t('common.cancel'));
        return;
      }
      toast('success', t('chat.shotDone', { n: saved.length }));
    } catch (e) {
      const why = describeCaptureError(e);
      logError('longshot', `长截图失败：${why}`);
      toast('error', t('chat.shotFailed', { msg: why }));
    } finally {
      setShooting(false);
    }
  }, [toast, t]);

  const doExport = useCallback(async () => {
    if (!session || messages.length === 0) return;
    setExporting(true);
    try {
      const r = await exportConversation(
        session.title,
        workspace?.name ?? '',
        messages,
        'md',
      );
      toast('success', t('chat.exportDone', { path: r.path }));
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (msg !== t('chat.cancelled')) toast('error', t('chat.exportFailed', { msg }));
    } finally {
      setExporting(false);
    }
  }, [session, messages, workspace, toast]);

  // 切换会话时清空输入
  useEffect(() => {
    setInput('');
    setAttachments([]);
    setComposeHint(null);
    setOpenChip(null);
  }, [activeSessionId, activeWorkspaceId]);

  const isManual = settings.permissionMode === 'manual';

  return (
    <div className="app-main">
      <WorkspacePanel />

      <div className="chat">
        <header className="chat-head">
          <span className="title">{session?.title ?? t('chat.noSessionTitle')}</span>
          {modelCards.length > 0 && activeSessionId ? (
          <select
            className="model-switch"
            value={activeCard?.id ?? ''}
            onChange={(e) => setSessionModelCard(e.target.value)}
            title={t('chat.modelSwitchTitle')}
          >
            {modelCards.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name || c.modelId}
              </option>
            ))}
          </select>
        ) : (
          <span className="badge">{activeCard?.name ?? t('chat.noModel')}</span>
        )}

        {activeSessionId && (
          <button
            className="ghost"
            onClick={() => {
              setConfirmAsk({ title: t('chat.confirmClear'), onConfirm: clearSession });
            }}
            title={t('chat.clearChat')}
          >
            <Eraser size={13} />
          </button>
        )}
          <button
            className={`badge ${isManual ? '' : 'full'}`}
            style={{ cursor: 'pointer' }}
            title={t('chat.modeHint')}
            onClick={() =>
              void updateSettings({
                permissionMode: isManual ? 'full' : 'manual',
              })
            }
          >
            {isManual ? (
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                <ShieldAlert size={11} /> {t('chat.manual')}
              </span>
            ) : (
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                <ShieldCheck size={11} /> {t('chat.full')}
              </span>
            )}
          </button>

          {/* 普通会话和分支共用同一个工具栏。只处理当前页面的消息，不包含隐藏的继承历史。 */}
          {session && (
            <div className="chat-actions">
              <button
                className="ghost"
                title={t('chat.exportTitle')}
                aria-label={t('chat.exportTitle')}
                onClick={() => void doExport()}
                disabled={exporting || messages.length === 0}
              >
                <Download size={14} />
              </button>
              <button
                className="ghost"
                title={t('chat.longShot')}
                aria-label={t('chat.longShot')}
                onClick={() => void doLongShot()}
                disabled={shooting || messages.length === 0}
              >
                <Camera size={14} />
              </button>
              <button
                className="ghost"
                title={t('chat.foldAll')}
                aria-label={t('chat.foldAll')}
                onClick={foldAllTurns}
                disabled={foldKeys.length === 0}
              >
                <ChevronsDownUp size={14} />
              </button>
              <button
                className="ghost"
                title={t('chat.unfoldAll')}
                aria-label={t('chat.unfoldAll')}
                onClick={unfoldAllTurns}
                disabled={foldKeys.length === 0}
              >
                <ChevronsUpDown size={14} />
              </button>
              <button
                className="ghost"
                title={t(branchBusy ? 'chat.branchBusy' : 'chat.branch')}
                aria-label={t('chat.branch')}
                onClick={startBranch}
                disabled={branchBusy || (!messages.length && !session.forkRefs && !session.inheritedSummary)}
              >
                {branchBusy ? <Loader2 size={14} className="spin" /> : <GitBranch size={14} />}
              </button>
            </div>
          )}
        </header>

        {!session ? (
          <div className="empty">
            <div>
              <Sparkles size={32} style={{ opacity: 0.4, marginBottom: 14 }} />
              <div>{t('chat.noSession')}</div>
            </div>
          </div>
        ) : (
          <>
            {running && elapsed > 0 && (
              <div className="thinking-timer">{phaseLabel} {elapsed}s</div>
            )}

            <div className="chat-body">
              <MessageList
                containerRef={messagesRef}
                foldedTurns={foldedTurns}
                onToggleFold={toggleTurnFold}
              messages={messages}
              streamingText={streamingText}
              phaseLabel={phaseLabel}
              streamingReasoning={streamingReasoning}
              streamingToolCalls={streamingToolCalls}
              running={running}
              onContinue={continueRun}
              onRegenerate={(id) => {
                const idx = messages.findIndex((m) => m.id === id);
                if (idx < 0) return;
                // 找到这条助手消息之前的最后一条用户消息，截断后重发
                let userIdx = idx - 1;
                while (userIdx >= 0 && messages[userIdx]?.role !== 'user') userIdx--;
                const prevUser = messages[userIdx];
                if (!prevUser) return;
                void clearSummary(session.id);
                truncateFrom(prevUser.id);
                setInput(prevUser.content);
                toast('info', t('chat.regenerateHint'));
              }}
              onEdit={(id, text) => {
                void clearSummary(session.id);
                updateMessage(id, { content: text });
              }}
              onDelete={(id) => {
                setConfirmAsk({
                  title: t('chat.confirmDeleteMsg'),
                  confirmLabel: t('common.delete'),
                  onConfirm: () => {
                    void clearSummary(session.id);
                    deleteMessage(id);
                  },
                });
              }}
              onExportOne={(m) => {
                const blob = new Blob([m.content], { type: 'text/markdown;charset=utf-8' });
                const url = URL.createObjectURL(blob);
                const a = document.createElement('a');
                a.href = url;
                a.download = `message-${m.id.slice(0, 8)}.md`;
                a.click();
                URL.revokeObjectURL(url);
              }}
              />

              {/* 右侧滚动导航：对话很长时快速上下翻 */}
              <div className="scroll-nav">
                <button
                  className="ghost"
                  onClick={() => messagesRef.current?.scrollTo({ top: 0, behavior: 'smooth' })}
                  title={t('chat.scrollTop')}
                >
                  <ChevronUp size={14} />
                </button>
                <button
                  className="ghost"
                  onClick={() =>
                    messagesRef.current?.scrollTo({
                      top: messagesRef.current.scrollHeight,
                      behavior: 'smooth',
                    })
                  }
                  title={t('chat.scrollBottom')}
                >
                  <ChevronDown size={14} />
                </button>
              </div>
            </div>

            {/* 工作中：转圈 + 计时，任务结束立刻消失 */}
            {running && <ThinkingBar label={phaseLabel} seconds={elapsed} />}

            <BudgetBar
              state={budget}
              stopped={budgetStopped && !running}
              onResume={() => void send(t('budget.continuePrompt'))}
            />

            {pendingApproval && (
              <div className="approval-bar">
                <ShieldAlert size={14} style={{ color: 'var(--warn)', flexShrink: 0 }} />
                <div className="approval-text">
                  <div className="approval-title">
                    {t('chat.approvalTitle', { name: pendingApproval.name })}
                  </div>
                  <div className="approval-args" title={workspace?.path}>
                    {workspace?.name} / {session?.title}
                  </div>
                  <div className="approval-args" title={JSON.stringify(pendingApproval.args)}>
                    {summarizeApprovalArgs(pendingApproval.args)}
                  </div>
                </div>
                <button
                  className="ghost"
                  onClick={() => resolveApproval(pendingApproval, true, true)}
                  title={t('chat.alwaysAllowHint')}
                >
                  {t('chat.alwaysAllow')}
                </button>
                <button className="ghost" onClick={() => resolveApproval(pendingApproval, false)}>
                  {t('chat.deny')}
                </button>
                <button className="primary" onClick={() => resolveApproval(pendingApproval, true)}>
                  {t('chat.allow')}
                </button>
              </div>
            )}

            <div
              className="composer"
              style={
                composerH == null
                  ? undefined
                  : { height: composerH, flex: 'none', display: 'flex', flexDirection: 'column' }
              }
            >
              {/* 上边缘拖拽把手：往上拖变高，往下拖变矮 */}
              <div
                className="composer-resizer"
                title={t('chat.resizeHint')}
                onPointerDown={(e) => {
                  const box = e.currentTarget.parentElement?.getBoundingClientRect();
                  if (!box) return;
                  composerDrag.current = { y: e.clientY, h: box.height };
                  e.currentTarget.setPointerCapture(e.pointerId);
                }}
                onPointerMove={(e) => {
                  const d = composerDrag.current;
                  if (!d) return;
                  const next = d.h + (d.y - e.clientY);
                  const max = Math.round(window.innerHeight * 0.75);
                  setComposerH(Math.max(120, Math.min(max, next)));
                }}
                onPointerUp={() => {
                  composerDrag.current = null;
                }}
                onDoubleClick={() => setComposerH(null)}
              />
              <div className={`composer-inner${openChip || activeSlashQuery(input) !== null ? ' popup-open' : ''}`}>
                {activeSlashQuery(input) !== null && (
                  <SlashMenu
                    query={activeSlashQuery(input) ?? ''}
                    commands={buildCommands(skills, Boolean(workspace), archifyDir)}
                    onPick={pickCommand}
                    onClose={() => setInput('')}
                  />
                )}
                {attachments.length > 0 && (
                  <div className="composer-attachments">
                    {attachments.map((a) => {
                      const isImg = /\.(png|jpe?g|gif|webp|bmp|svg)$/i.test(a.name);
                      return (
                        <span
                          className={`attach-chip${isImg ? ' with-thumb' : ''}`}
                          key={a.id}
                          title={a.path}
                        >
                          {isImg ? (
                            <img
                              className="attach-thumb"
                              src={convertFileSrc(a.path)}
                              alt={a.name}
                              onClick={() => setImagePreview(convertFileSrc(a.path))}
                            />
                          ) : (
                            <Paperclip size={11} />
                          )}
                          <span className="attach-name">{a.name}</span>
                          <button
                            className="attach-open"
                            onClick={() =>
                              setAttachments((list) => list.filter((x) => x.id !== a.id))
                            }
                            title={t('chat.removeAttachment')}
                          >
                            <X size={11} />
                          </button>
                        </span>
                      );
                    })}
                  </div>
                )}
                {composeHint && (
                  <div className="compose-hint" role="alert">
                    <AlertTriangle size={12} />
                    <span>{composeHint}</span>
                    <button className="ghost" onClick={() => setComposeHint(null)} title={t('common.close')}>
                      <X size={11} />
                    </button>
                  </div>
                )}
                <textarea
                  value={input}
                  placeholder={t('chat.composer')}
                  style={inputExpanded ? { height: 260 } : undefined}
                  onChange={(e) => setInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.shiftKey && settings.enterAction === 'send') {
                      e.preventDefault();
                      void send();
                    } else if (e.key === 'Enter' && e.shiftKey && settings.enterAction === 'newline') {
                      // 保持默认换行行为
                    }
                  }}
                />
                <div className="composer-bar">
                  {/* chips 多了要能横向滚动，但不能把发送按钮挤出视野 */}
                  <div className="composer-chips">
                  {/* 画图：关闭 / 选卡片 / 主模型兜底 */}
                  <ChipButton
                    icon={<ImagePlus size={14} />}
                    title={
                      drawCard
                        ? t('chat.drawChipOn', { name: drawCard.name || drawCard.modelId })
                        : t('chat.drawChipOff')
                    }
                    active={!!drawCard}
                    open={openChip === 'draw'}
                    onClick={() => setOpenChip(openChip === 'draw' ? null : 'draw')}
                  />

                  {/* 命令：把斜杠命令摊开，不然没人知道 /archify-draw 这类东西存在 */}
                  <ChipButton
                    icon={<SquareSlash size={14} />}
                    title={t('chat.commandsChip')}
                    open={openChip === 'commands'}
                    onClick={() => setOpenChip(openChip === 'commands' ? null : 'commands')}
                  />

                  {/* 技能：会话可见的技能列表，可看 SKILL.md、可卸载 */}
                  <ChipButton
                    icon={<Sparkles size={14} />}
                    title={t('chat.skillsChip', { n: validSkills.length })}
                    active={validSkills.length > 0}
                    open={openChip === 'skills'}
                    badge={validSkills.length}
                    onClick={() => setOpenChip(openChip === 'skills' ? null : 'skills')}
                  />

                  {/* 知识库：多选 */}
                  <ChipButton
                    icon={<BookOpen size={14} />}
                    title={
                      kbIds.length === 0
                        ? t('chat.noKb')
                        : t('chat.kbChip', { n: kbIds.length })
                    }
                    active={kbIds.length > 0}
                    open={openChip === 'kb'}
                    badge={kbIds.length}
                    onClick={() => setOpenChip(openChip === 'kb' ? null : 'kb')}
                  />

                  {/* 搜索：只在配了服务商和 Key 之后才有用 */}
                  <ChipButton
                    icon={<Search size={14} />}
                    title={`${t('settings.searchProvider')}：${
                      (() => {
                        const cur = SEARCH_PROVIDERS.find((x) => x.id === settings.search.provider);
                        return cur ? providerLabel(cur, t) : t('settings.searchOff');
                      })()
                    }`}
                    active={settings.search.provider !== 'none'}
                    open={openChip === 'search'}
                    onClick={() => setOpenChip(openChip === 'search' ? null : 'search')}
                  />

                  {/* 记忆：存储与召回是两个独立开关 */}
                  <ChipButton
                    icon={<BrainCircuit size={14} />}
                    title={`${t('settings.memoryRecall')}：${
                      settings.embedding.memoryRecall ? t('chat.isOn') : t('chat.isOff')
                    }（${t('settings.memoryRecallHint')}）`}
                    active={settings.embedding.memoryRecall}
                    onClick={() =>
                      updateSettings({
                        embedding: {
                          ...settings.embedding,
                          memoryRecall: !settings.embedding.memoryRecall,
                        },
                      })
                    }
                  />

                  <ChipButton
                    icon={<DatabaseZap size={14} />}
                    title={`${t('settings.memoryStore')}：${
                      settings.embedding.memoryStore ? t('chat.isOn') : t('chat.isOff')
                    }（${t('settings.memoryStoreHint')}）`}
                    active={settings.embedding.memoryStore}
                    onClick={() =>
                      updateSettings({
                        embedding: {
                          ...settings.embedding,
                          memoryStore: !settings.embedding.memoryStore,
                        },
                      })
                    }
                  />

                  </div>

                  {/*
                    附件 / 展开放在 chips 容器 **外面**：
                    那个容器是 overflow-x: auto 的横向滚动区，
                    按钮塞在里面会被裁掉一半（实测只剩一条缝）。
                  */}
                  <div className="composer-actions">
                    <ChipButton
                      icon={<Paperclip size={14} />}
                      title={t('chat.attach')}
                      onClick={() => void pickAttachments()}
                    />
                    <ChipButton
                      icon={
                        inputExpanded ? <Minimize2 size={14} /> : <Maximize2 size={14} />
                      }
                      title={inputExpanded ? t('chat.collapseInput') : t('chat.expandInput')}
                      active={inputExpanded}
                      onClick={() => setInputExpanded((v) => !v)}
                    />
                  </div>
                  <span className="spacer" />
                  {running ? (
                    <div style={{ display: 'flex', gap: 6 }}>
                      <button className="danger" onClick={stop}>
                        <Square size={13} style={{ verticalAlign: -2, marginRight: 4 }} />
                        {t('chat.stop')}
                      </button>
                      {/* 任务在跑时的主要操作：补充要求，不打断 */}
                      <button
                        className="primary"
                        onClick={insertSend}
                        disabled={!input.trim()}
                        title={t('chat.insertSendHintRunning')}
                      >
                        <CornerDownRight size={13} style={{ verticalAlign: -2, marginRight: 4 }} />
                        {t('chat.insertSend')}
                      </button>
                      <button
                        className="ghost"
                        onClick={() => {
                          // 先中止当前这一轮，等它落地再发新消息；
                          // 直接并发会让两条消息同时写会话，顺序会乱。
                          const task = activeSessionId && tasks.current.get(activeSessionId);
                          if (!task || task.controller.signal.aborted) return;
                          const resume = { sid: task.sessionId, runId: task.runId };
                          task.controller.abort();
                          void task.finished.then(() => send(undefined, { resume }));
                        }}
                        disabled={!input.trim()}
                        title={t('chat.interruptSend')}
                      >
                        <Send size={13} style={{ verticalAlign: -2, marginRight: 4 }} />
                        {t('chat.interruptSend')}
                      </button>
                    </div>
                  ) : (
                    <div style={{ display: 'flex', gap: 6 }}>
                      <button className="primary" onClick={() => void send()} disabled={!input.trim()}>
                        <Send size={13} style={{ verticalAlign: -2, marginRight: 4 }} />
                        {t('chat.send')}
                      </button>
                      {/* 空闲时和发送一样，只是提前把入口摆在那儿 */}
                      <button
                        className="ghost"
                        onClick={insertSend}
                        disabled={!input.trim()}
                        title={t('chat.insertSendHintIdle')}
                      >
                        <CornerDownRight size={13} style={{ verticalAlign: -2, marginRight: 4 }} />
                        {t('chat.insertSend')}
                      </button>
                    </div>
                  )}
                </div>

                {openChip === 'draw' && (
                  <div className="chip-popup" style={{ minWidth: 300 }}>
                    <div className="chip-popup-head">{t('chat.drawChipTitle')}</div>
                    <div className="chip-popup-list">
                      <button
                        className={`chip-popup-row${!drawCard ? ' active' : ''}`}
                        onClick={() => {
                          updateSettings({ imageModelCardId: '' });
                          setOpenChip(null);
                        }}
                      >
                        <span className="radio-dot" />
                        <span className="grow">{t('chat.drawOff')}</span>
                      </button>

                      {modelCards.map((c) => (
                        <button
                          key={c.id}
                          className={`chip-popup-row${settings.imageModelCardId === c.id ? ' active' : ''}`}
                          onClick={() => {
                            updateSettings({ imageModelCardId: c.id });
                            setOpenChip(null);
                          }}
                          title={c.modelId}
                        >
                          <span className="radio-dot" />
                          <span className="grow">{c.name || c.modelId}</span>
                          <span className="online-meta">
                            {c.provider?.trim() || t('models.providerUnknown')}
                          </span>
                        </button>
                      ))}

                      {modelCards.length === 0 && (
                        <div className="chip-popup-empty">{t('chat.drawNoCards')}</div>
                      )}
                    </div>

                    <div className="chip-popup-foot">
                      {drawCard
                        ? t('chat.drawActiveCard', { name: drawCard.name || drawCard.modelId })
                        : t('chat.drawInactive')}
                    </div>
                  </div>
                )}


                {openChip === 'commands' && (
                  <div className="chip-popup" style={{ minWidth: 320 }}>
                    <div className="chip-popup-head">{t('chat.commandsChip')}</div>
                    <div className="chip-popup-list">
                      {buildCommands(skills, Boolean(workspace), archifyDir).map((c) => (
                        <button
                          key={c.name}
                          className={`chip-popup-row${c.disabled ? ' disabled' : ''}`}
                          disabled={c.disabled}
                          onClick={() => {
                            setOpenChip(null);
                            pickCommand(c);
                          }}
                        >
                          <span className="grow">
                            <span className="mono">{c.label}</span>
                            <span className="chip-popup-hint">
                              {c.hintKey ? t(c.hintKey) : c.hint}
                            </span>
                          </span>
                        </button>
                      ))}
                    </div>
                  </div>
                )}

                {openChip === 'search' && (
                  <div className="chip-popup" style={{ minWidth: 200 }}>
                    <div className="chip-popup-head">{t('settings.searchProvider')}</div>
                    <div className="chip-popup-list">
                      {SEARCH_PROVIDERS.map((x) => (
                        <button
                          key={x.id}
                          className={`chip-popup-row${
                            settings.search.provider === x.id ? ' active' : ''
                          }`}
                          onClick={() => {
                            updateSettings({ search: { ...settings.search, provider: x.id } });
                            setOpenChip(null);
                          }}
                        >
                          <span className="grow">{providerLabel(x, t)}</span>
                          {settings.search.provider === x.id && <Check size={12} />}
                        </button>
                      ))}
                    </div>
                  </div>
                )}

                {openChip === 'skills' && (
                  <div className="chip-popup">
                    <div className="chip-popup-head">{t('chat.skillsChipTitle')}</div>
                    <div className="chip-popup-list">
                      {validSkills.length === 0 && (
                        <div className="chip-popup-empty">{t('chat.noSkillsHint')}</div>
                      )}
                      {validSkills.map((sk) => (
                        <div key={sk.name} className="chip-popup-row">
                          <Sparkles size={12} />
                          <button
                            className="grow linkish"
                            onClick={() => {
                              // 内置技能不在工作区里，要单独读
                              const isBuiltin = builtinSkillNames.includes(sk.name);
                              const read = isBuiltin
                                ? call<string>('read_builtin_skill_body', { name: sk.name })
                                : call<{ ok: boolean; data: string | null }>(
                                    'read_skill_body',
                                    {
                                      workspace: workspace?.path ?? '',
                                      name: sk.name,
                                    },
                                  ).then((r) => r.data ?? '');
                              read
                                .then((body) =>
                                  setSkillPreview({ name: sk.name, body: body ?? '' }),
                                )
                                .catch(() => undefined);
                            }}
                            title={sk.description}
                          >
                            {sk.name}
                          </button>
                          {!builtinSkillNames.includes(sk.name) && (
                            <button
                              className="ghost danger"
                              title={t('chat.uninstallSkill')}
                              onClick={() => {
                                setConfirmAsk({
                                  title: t('chat.confirmUninstall', { name: sk.name }),
                                  confirmLabel: t('chat.uninstallSkill'),
                                  onConfirm: () => void removeSkill(sk.name),
                                });
                              }}
                            >
                              <Trash2 size={11} />
                            </button>
                          )}
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {openChip === 'kb' && (
                  <div className="chip-popup">
                    <div className="chip-popup-head">{t('chat.kbChipTitle')}</div>
                    <div className="chip-popup-list">
                      {kbs.length === 0 && (
                        <div className="chip-popup-empty">{t('chat.noKbHint')}</div>
                      )}
                      {kbs.map((k) => {
                        const on = kbIds.includes(k.id);
                        return (
                          <button
                            key={k.id}
                            className={`chip-popup-row${on ? ' active' : ''}`}
                            onClick={() => {
                              if (!activeSessionId) return;
                              setKbIds(
                                activeSessionId,
                                on ? kbIds.filter((x) => x !== k.id) : [...kbIds, k.id],
                              );
                            }}
                          >
                            <span className={`radio-dot${on ? ' on' : ''}`} />
                            <span className="grow">{k.name}</span>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}
              </div>
            </div>
          </>
        )}
      </div>
      {skillPreview && (
        <div className="modal-mask" onClick={() => setSkillPreview(null)}>
          <div className="modal wide" onClick={(e) => e.stopPropagation()}>
            <h3>{skillPreview.name}</h3>
            <pre className="skill-body">{skillPreview.body || t('chat.skillBodyEmpty')}</pre>
            <div className="modal-actions">
              <button onClick={() => setSkillPreview(null)}>{t('common.close')}</button>
            </div>
          </div>
        </div>
      )}
      {confirmAsk && (
        <div className="modal-mask" onClick={() => setConfirmAsk(null)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <h3>{confirmAsk.title}</h3>
            {confirmAsk.desc && <div className="modal-desc">{confirmAsk.desc}</div>}
            <div className="modal-actions">
              <button onClick={() => setConfirmAsk(null)}>{t('common.cancel')}</button>
              {confirmAsk.compressedBranch && (
                <button disabled={!activeCard} onClick={() => {
                  setConfirmAsk(null);
                  confirmAsk.compressedBranch?.();
                }}>{t('chat.branchCompact')}</button>
              )}
              <button
                className={confirmAsk.compressedBranch ? 'primary' : 'danger'}
                onClick={() => {
                  const go = confirmAsk.onConfirm;
                  setConfirmAsk(null);
                  go();
                }}
              >
                {confirmAsk.confirmLabel ?? t('common.confirm')}
              </button>
            </div>
          </div>
        </div>
      )}
      {imagePreview && (
        <div className="img-preview-mask" onClick={() => setImagePreview(null)}>
          <img src={imagePreview} alt="" />
        </div>
      )}
    </div>
  );
}

export { api };

/** 把工具参数压缩成一行，供确认条显示 */
function summarizeApprovalArgs(args: Record<string, unknown>): string {
  const parts: string[] = [];
  const path = args.path ?? args.file ?? args.cwd;
  if (typeof path === 'string') parts.push(path);
  const cmd = args.command ?? args.cmd;
  if (typeof cmd === 'string') parts.push(cmd.slice(0, 160));
  const pattern = args.pattern;
  if (typeof pattern === 'string') parts.push(`/${pattern}/`);

  if (parts.length === 0) {
    const keys = Object.keys(args);
    return keys.length ? keys.join(', ') : '';
  }
  return parts.join('  ·  ');
}


/** 搜索服务商（和设置页保持一致） */
/** 模块级常量不能用 t()（没有 React 上下文），这里存 key，渲染时再翻译 */
const SEARCH_PROVIDERS: {
  id: 'none' | 'tavily' | 'brave' | 'baidu';
  label?: string;
  labelKey?: string;
}[] = [
  { id: 'none', labelKey: 'chat.searchOff' },
  { id: 'tavily', label: 'Tavily' },
  { id: 'brave', label: 'Brave' },
  { id: 'baidu', labelKey: 'chat.searchBaidu' },
];

const providerLabel = (
  x: { label?: string; labelKey?: string },
  t: (k: string) => string,
) => x.label ?? (x.labelKey ? t(x.labelKey) : '');

/**
 * 输入区的小 chip：图标 + tooltip。
 *
 * 原来是「画图 · GPT Image 2.6」「自动存储长期记忆」这种长文字，
 * 五六个排下来把输入框下面挤满了，还得横向滚动。
 * 现在只留图标，状态用颜色 + 角标表示，说明放进 title。
 */
function ChipButton({
  icon,
  title,
  active,
  open,
  badge,
  onClick,
}: {
  icon: React.ReactNode;
  title: string;
  active?: boolean;
  open?: boolean;
  badge?: number;
  onClick?: () => void;
}) {
  return (
    <button
      className={`chip-icon${active ? ' on' : ''}${open ? ' open' : ''}`}
      title={title}
      aria-label={title}
      onClick={onClick}
    >
      {icon}
      {typeof badge === 'number' && badge > 0 && <span className="chip-icon-badge">{badge}</span>}
    </button>
  );
}
