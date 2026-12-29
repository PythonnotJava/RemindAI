// RemindAI V2.0 —— 核心数据模型
//
// 设计原则：所有跨进程边界的结构都用纯 JSON 可序列化的 plain object，
// 便于 Tauri IPC 与磁盘持久化，不引入 class/Map 等无法直传的类型。

// ───────────────────────────── 工作区（多根目录树） ─────────────────────────────

/**
 * 一个工作区 = 用户导入的一个目录（对应磁盘上的真实目录）。
 *
 * V2 的核心变更：取代 V1 的单一「工作目录」概念。
 * 用户可以导入多个工作区，每个工作区下挂多棵会话。
 */
export interface Workspace {
  id: string;
  /** 显示名，默认取目录 basename，可重命名 */
  name: string;
  /** 绝对路径（导入时由 Rust 侧规范化） */
  path: string;
  /** 导入时间 ISO8601 */
  createdAt: string;
  /** 最近一次打开时间，用于排序 */
  lastOpenedAt: string;
  /** 是否为缺失状态（磁盘上的目录被外部删除/移动） */
  missing?: boolean;
}

// ───────────────────────────── 会话 ─────────────────────────────

/**
 * 一条会话归属某个工作区。V2 取消了独立的「历史」标签页，
 * 会话树的切换即历史浏览。
 */
export interface Session {
  id: string;
  workspaceId: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  /** 绑定的模型卡 id */
  modelCardId: string;
  /** 该会话累计消耗的 token（用于展示，不参与预算） */
  totalTokens?: number;
  // ── 分支（分叉会话）──
  /** 父会话 id：有值 = 这是从该会话分叉出来的分支（分支不可删除，父会话删除时级联删除） */
  parentId?: string;
  /** 同一原对话下统一递增的分支序号 */
  branchIndex?: number;
  /** 从其他分支继续时的真实快照来源。旧记录默认使用 parentId。 */
  forkSourceId?: string;
  /** 创建分支时父会话自身的消息版本，按当时顺序排列。空数组也表示完整分支。 */
  forkRefs?: string[];
  /** 分叉时可复用的压缩结果。完整历史仍能通过 forkRefs 找回。 */
  forkMemo?: { summary: string; droppedIds: string[]; fidelity: string };
  /**
   * 从父会话继承的上下文摘要（纯文本，模型可见 / 界面不显示成一条消息）。
   *
   * 不放进 messages：放进去会被当成一条助手回答渲染出来。发请求时由 ChatPage
   * 作为开头 system 消息注入（压缩时作为 leading system 保留）。
   */
  inheritedSummary?: string;
}

// ───────────────────────────── 消息 ─────────────────────────────

export type MessageRole = 'system' | 'user' | 'assistant' | 'tool';

export interface ToolCall {
  id: string;
  name: string;
  /** 解析后的参数对象；解析失败时为 { _raw: string } */
  arguments: Record<string, unknown>;
  /** 工具返回的文本结果（执行完才有） */
  result?: string;
  /** 执行是否成功（执行完才有） */
  ok?: boolean;
  /** 用户停止时没有完整结果，不能当成普通执行失败。 */
  cancelled?: boolean;
}

export interface Message {
  /** Local command provenance, never inferred from model-generated text. */
  installCommand?: 'mcp-cti' | 'plugin-cti';
  id: string;
  /** 原版本被分支引用后再次编辑时生成，UI 使用的消息 id 保持不变。 */
  forkVersion?: string;
  sessionId: string;
  role: MessageRole;
  content: string;
  /** 思考/推理链内容（DeepSeek-R1、Claude thinking 等） */
  reasoning?: string;
  /** 本轮真正写出的文件（从工具调用里摘出来，供 UI 汇总展示） */
  producedFiles?: string[];
  toolCalls?: ToolCall[];
  /** role=tool 时指向对应的调用 id */
  toolCallId?: string;
  createdAt: string;
  /** 用户手动中断的标记 */
  interrupted?: boolean;
  /**
   * 这条消息是「任务进行中插入」的（不是用户新起的一轮）。
   * 只在记录里标一下来源，渲染上不做特殊处理。
   */
  inserted?: boolean;
  /**
   * 这一轮是 Agent 干完活正常收尾的（模型给出最终答复，没报错、没被中断）。
   *
   * 只有「这轮真的调过工具」的轮次才会置位 —— 普通闲聊回一句不挂 🎉。
   * 界面在这一轮最下面画一个「🎉 任务完成」的记号。
   */
  completed?: boolean;
  /**
   * 「任务完成」那一刻（ISO 时间）。显示在 🎉 标记后面的结束时间点。
   *
   * 只有这次真正跑完（completed=true）时才会写；老消息没有这个字段 →
   * 界面上照旧只显示「🎉 任务完成」，不瞎补一个结束时间。
   */
  completedAt?: string;
  /**
   * 这一轮请求失败（网络 / 鉴权 / 限流 / 上下文超长）。
   *
   * 只用于界面展示：不进上下文（toWire 只取 role/content），
   * 也不当通知栏弹 —— 错误就摆在对话流里，用户看得见上下文再点重试。
   */
  error?: {
    kind: string;
    message: string;
    /** 建议用户怎么做（"点重试"、"调小上下文"…） */
    hint?: string;
    /**
     * 上游 / 程序给的原始报错文本。
     *
     * 卡片里默认折叠（<details>），点开才看 —— 平时只露「一句话结论 + 怎么办」，
     * 排查时才要原文（URL、tls 报错串之类）。
     */
    detail?: string;
    at: string;
    /**
     * 用户已经点过「继续」了。
     *
     * 点了之后按钮变成「已继续」并禁用 —— 否则它一直可点，连点几下会
     * 连着起好几个 run（第二个开始 running=true 才拦住，第一个 160ms 那么短的空档
     * 正好能连点两次）。
     */
    continued?: boolean;
  };
  /** 该条消息附带的文件引用 */
  attachments?: Attachment[];
}

export interface Attachment {
  id: string;
  name: string;
  path: string;
  size: number;
  mime: string;
}

// ───────────────────────────── 模型卡 ─────────────────────────────

export type LlmProtocol = 'openai' | 'anthropic' | 'gemini';

export interface ModelCard {
  id: string;
  name: string;
  /** 供应商，选填；空 = 未知 */
  provider?: string;
  /**
   * 头像。可以是 data URL（导入的图片）或单个字符；
   * 空则用名称首字符兜底。
   */
  avatar?: string;
  protocol: LlmProtocol;
  baseUrl: string;
  apiKey: string;
  modelId: string;
  /** 上下文窗口，默认 1,000,000 */
  contextWindow: number;
  /** 最大输出 token，默认 128,000 */
  maxOutputTokens: number;
  isDefault?: boolean;
  /**
   * 这张卡的用途。
   *
   * chat（默认）= 对话用；embedding = 给知识库和记忆做向量化。
   * 有了它，嵌入模型就不用再在设置里单独配一套 Base URL / Key ——
   * 和对话模型一样，加一张卡就行。
   */
  kind?: 'chat' | 'embedding';
  /**
   * 这张卡背后的模型支持图片输入（视觉）吗？
   *
   * 勾了之后，`window_capture` / `screen_capture` 抓到的截图（缩成 1024px 的
   * JPEG）会真的作为图片进入模型上下文 —— 模型能"看见"界面上的报错文字。
   * 没勾的（绝大多数纯文本模型）只会收到「已保存到 xxx.png」这段文字。
   */
  vision?: boolean;
}

/** 新模型卡的默认值：大窗口 + 大输出，符合当前主流模型的量级 */
export const MODEL_CARD_DEFAULTS = {
  contextWindow: 1_000_000,
  maxOutputTokens: 128_000,
} as const;

// ───────────────────────────── 设置 ─────────────────────────────

/**
 * 全局权限模式。
 *
 * V2 的核心变更：取代 V1 依赖每个工作目录下 memory.json 的 `mode: auto`。
 * 现在由这个全局开关统一控制，默认 full（完全模式）。
 *
 * - manual：写文件 / 删文件 / 执行命令 需要用户逐次确认
 * - full：全部自动执行，不打断
 */
export type PermissionMode = 'manual' | 'full';

export interface AppSettings {
  /** 启用的内置技能名（开则对所有工作区生效，关则不参与） */
  enabledBuiltinSkills: string[];
  permissionMode: PermissionMode;
  /** 旧版全局授权，仅保留配置兼容，不自动授予其他会话。 */
  alwaysAllowTools?: string[];
  /** 每个聊天独立记住的授权。放在设置中，分支和导入的对话不携带权限。 */
  toolGrantsBySession?: Record<string, string[]>;
  /**
   * 「无人值守通道」（在线 API / 对外 API 桥）在 manual 模式下，确认是否自动放行。
   *
   * 默认 false：manual 模式对这些通道同样生效 → 需要确认的工具直接拒绝
   * （以前它们根本不传 needsApproval，manual 等于被绕过：静默全放行）。
   * 打开后：这两种通道在 manual 下也自动批准（等于把前端那次点击省了）。
   */
  headlessAutoApprove?: boolean;
  /**
   * 无人值守模式（默认开）。
   *
   * 开：预算用尽（硬顶）后**自动继续** —— 相当于替你点一下「继续」，不等人。
   * 关：预算用尽就停在那儿，把「用尽前已经做了什么」说清楚，等你点「继续」。
   */
  unattendedMode?: boolean;
  networkRecovery?: boolean;
  themeMode: 'system' | 'light' | 'dark' | 'twilight';
  /** Last base theme before applying a bundled theme plugin. */
  baseTheme?: 'system' | 'light' | 'dark';
  disabledBuiltinPlugins?: string[];
  locale: 'zh' | 'en';
  /** 上下文压缩保真档位：精简 / 均衡 / 保真 */
  compactionFidelity: 'compact' | 'balanced' | 'faithful';
  /** 数据根目录（数据库、日志、字体等） */
  /** 是否在窗口失焦时发系统通知 */
  notifyOnBlur: boolean;
  /** 回车行为 */
  enterAction: 'send' | 'newline';
  /**
   * 自动继续的轮数上限。
   * 0 表示关闭自动继续（每轮结束就停，等用户说话）。
   */
  /**
   * 画图用哪张模型卡；空 = 不启用画图。
   *
   * 不再单独维护「画图模型卡」列表 —— 模型卡本身就是模型配置，
   * 再开一套只是让用户重复填一遍 base URL 和 key。
   */
  imageModelCardId: string;
  /** 工作区侧栏是否收起（收起后仍留一条窄栏，随时能展开） */
  workspacePanelCollapsed: boolean;
  /** 单次运行的最大轮次（LLM 调用 + 工具执行） */
  loopMaxTurns: number;
  /** 单次运行的最大工具调用次数 */
  loopMaxToolCalls: number;
  /** 单次运行的 token 上限 */
  loopMaxTokens: number;
  /** 强调色（五档之一，见 ACCENT_COLORS） */
  accentColor: string;
  /** 自定义界面字体 family；空串表示用系统字体 */
  customFontFamily?: string;
  /** 界面字号（px），12~22；不填用默认 */
  customFontSize?: number;
  /** 等宽字体（代码块 / 路径等），空 = 跟随系统 */
  monoFontFamily?: string;
  /** 保存过的嵌入模型配置，可切换 */
  /** 当前选中的嵌入预设 id（仅 UI 用） */
  /** 嵌入模型：记忆与知识库的向量化来源 */
  embedding: EmbeddingSettings;
  /** Web 搜索 */
  search: SearchSettings;
  /** 每次搜索返回的条目数（工具未显式指定时用它），默认 5 */
  searchCount: number;
  /** 调试模式：开启后弹出控制台窗口并输出调试日志 */
  debugMode: boolean;
  /** 启用的用户导入技能名（默认空，逐个手动开） */
  enabledUserSkills: string[];
  /** 桌宠用 Live2D 渲染（关掉则用精灵图） */
  /** 当前使用的 Live2D 模型目录名，空表示未选 */
  petLive2dModel: string;
  /** MCP 服务器配置（连接状态不持久化，只有配置） */
  mcpServers: McpServerPersisted[];
  /** 宠物相关（V2 保留设置，删除商店与成就） */
  pet: PetSettings;
  /**
   * 点窗口关闭按钮时的行为。
   * ask = 弹三选对话框（默认）；tray = 直接最小化到托盘；exit = 直接退出。
   */
  closeAction: 'ask' | 'tray' | 'exit';
  /** 关窗对话框里勾了「不再询问」，就不必再问 */
  closeAskDontRemind: boolean;
  /** 可改绑的快捷键 */
  shortcuts: Shortcuts;
  /** 导航栏顺序（页 id 列表）；为空表示用默认顺序 */
  navOrder: string[];
  /**
   * 手机的解锁 PIN（Android）。空 = 没给，adb_unlock 会要求参数或缺省。
   *
   * 只存在本地设置里，不会写进日志 / 模型上下文；adb_unlock 用它自动解锁息屏。
   */
  androidUnlockPin?: string;
}

/** 快捷键绑定，值为 KeyboardEvent.key 组合表达式，如 "Ctrl+Shift+S" */
export interface Shortcuts {
  /** 区域截图 */
  screenshot: string;
}

export interface McpServerPersisted {
  id: string;
  name: string;
  transport: 'stdio' | 'sse' | 'http';
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  url?: string;
  headers?: Record<string, string>;
  enabled: boolean;
}

export interface EmbeddingSettings {
  baseUrl: string;
  apiKey: string;
  model: string;
  /** 是否启用长期记忆存储 */
  memoryStore: boolean;
  /** 是否启用自动召回 */
  memoryRecall: boolean;
  /** 记忆配额（MB）。0 = 不限；默认 2048 */
  memoryQuotaMB?: number;
  /**
   * 指定用哪张模型卡做向量化（知识库 + 记忆共用）。
   * 空串 = 自动挑：优先 kind='embedding' 的卡，其次名字像嵌入模型的卡。
   */
  embeddingCardId?: string;
}

export interface SearchSettings {
  provider: 'none' | 'tavily' | 'brave' | 'baidu';
  tavilyKey: string;
  braveKey: string;
  baiduKey: string;
}

export interface PetSettings {
  /** 是否显示浮动宠物 */
  visible: boolean;
  /** 皮肤 id */
  /** 宠物对话使用的模型卡 id，空串表示未启用 */
  modelCardId: string;
  /** TTS 引擎 */
  ttsEngine: 'none' | 'system' | 'volcano';
  /** 火山引擎新版 API Key（不再需要 AppID / Access Token） */
  volcanoApiKey: string;
  /** 音色 / speaker，S_ 开头为复刻音色 */
  volcanoVoiceType: string;
  /** 语速 -50~100 */
  speechRate: number;
  /** 音量 -50~100 */
  loudness: number;
  /** 短于该字数的回复只念不弹气泡 */
  ttsMaxLength: number;
  /** 气泡自动消失秒数，0 = 手动关闭 */
  bubbleAutoCloseSec: number;
  /** 是否自动走动 */
  autoWalk: boolean;
  /** 自动走动速度（像素/秒） */
  walkSpeed: number;
  /** 自定义指令：在宠物右键菜单里出现，点一下就把提示词发出去 */
  customInstructions: PetInstruction[];
  /**
   * 性格注入：默认空。
   *
   * 用户写什么，宠物的说话方式就往那边偏（傲娇、毒舌、元气…）。
   * 只影响语气，不覆盖「不要自称是猫」这类硬规则 —— 见 core/pet_prompt.ts。
   */
  personality: string;
}

export interface PetInstruction {
  id: string;
  /** 菜单里显示的名字 */
  name: string;
  /** 实际发给模型的提示词 */
  prompt: string;
}

// ───────────────────────────── 技能 ─────────────────────────────

/**
 * 技能作用域。
 *
 * V2 的核心变更：删除「全局技能」，技能只在工作区内生效，
 * 且在同一工作区的不同会话间共享，不跨工作区。
 *
 * 物理载体：`<workspace>/.toolshell/skills/` 下的**符号链接**，
 * 指向用户真正存放技能的目录，避免复制。
 */
export interface Skill {
  /** 工作区内唯一：取自 SKILL.md frontmatter 的 name */
  name: string;
  description: string;
  /** 所属工作区 id —— 技能不跨工作区 */
  workspaceId: string;
  /** 符号链接本身的绝对路径 */
  linkPath: string;
  /** 链接指向的真实目录 */
  targetPath: string;
  /** 是否在工作区内启用（开关状态存在工作区级配置中） */
  enabled: boolean;
  /** 该技能声明的工具名（来自 tools.json，仅声明，必须有执行者才生效） */
  declaredTools: string[];
  /** SKILL.md 正文字数，用于注入预算估算 */
  bodyLength: number;
}


// ───────────────────────────── Agent 循环 ─────────────────────────────

/** 一次 agent run 的终止原因 */
export type StopReason =
  | 'completed'
  | 'max_turns'
  | 'max_tool_calls'
  | 'token_budget'
  | 'time_budget'
  | 'user_cancelled'
  | 'error'
  | 'no_progress';

export interface LoopBudget {
  /** 最大轮次（一次 LLM 调用 + 工具执行算一轮） */
  maxTurns: number;
  /** 最大工具调用次数 */
  maxToolCalls: number;
  /** token 上限 */
  maxTokens: number;
  /** 墙钟上限（毫秒） */
  maxDurationMs: number;
  /** 连续无进展轮次上限，达到即停 */
  noProgressLimit: number;
}

/** 循环运行期状态 */
export interface LoopState {
  turn: number;
  toolCallCount: number;
  tokensUsed: number;
  /**
   * 最近一次请求实际占用窗口的 prompt token。
   *
   * 和 tokensUsed 的区别：tokensUsed 是整轮累计消耗，只增不减；
   * 这个是「当前上下文占了多少」，压缩之后会回落。进度条看它。
   */
  lastPromptTokens: number;
  /** 最近一次请求里由提供方缓存承接的 prompt token（命中） */
  lastCacheReadTokens?: number;
  /** 最近一次请求里新写入缓存的 token（Anthropic 的 cache_creation） */
  lastCacheWriteTokens?: number;
  startedAt: number;
  stopReason?: StopReason;
  /** 连续无进展轮次计数 */
  noProgressStreak: number;
}

// ───────────────────────────── 事件流 ─────────────────────────────

/**
 * Agent 运行时向 UI 推送的事件。用 discriminated union，
 * UI 侧 switch 即可穷尽处理。
 */
export type AgentEvent =
  | { type: 'turn_start'; turn: number }
  | { type: 'token'; text: string }
  | { type: 'reasoning'; text: string }
  | { type: 'tool_start'; callId: string; name: string; args: Record<string, unknown> }
  | { type: 'tool_result'; callId: string; name: string; result: string; ok: boolean; durationMs: number; cancelled?: boolean }
  | {
      /** 每轮结束时的预算用量，供 UI 画进度条 */
      type: 'budget';
      used: {
        turns: number;
        toolCalls: number;
        tokens: number;
        durationMs: number;
        /** 最近一次请求实际占用的 prompt token（上下文占用，压缩后会回落） */
        promptTokens?: number;
        /** 最近一次请求里其中有多少是缓存命中（提供方不一定上报，缺省 0） */
        cacheReadTokens?: number;
        /** 最近一次请求里新写入缓存的 token 数 */
        cacheWriteTokens?: number;
      };
      limit: {
        maxTurns: number;
        maxToolCalls: number;
        maxTokens: number;
        maxDurationMs: number;
        /**
         * 模型的上下文窗口（模型卡里那个 1M）。
         * 和 maxTokens（一次 run 的累计 token 上限）不是一回事：
         * 占比条要看的是「这次请求塞了窗口的百分之几」。
         */
        contextWindow?: number;
      };
    }
  | {
      type: 'approval_request';
      callId: string;
      name: string;
      args: Record<string, unknown>;
    }
  | {
      /** 用户在一轮任务进行中插入的补充内容，已并入下一轮上下文 */
      type: 'injected';
      count: number;
      /** 并入的正文（UI 用它把这些话补进对话记录） */
      texts?: string[];
    }
  | {
      /**
       * 上下文被压缩：更早的消息并进了摘要。
       * UI 用它提示「已压缩 N 条」，before/after 是估算 token。
       */
      type: 'compact';
      localOnly?: boolean;
      dropped: number;
      before: number;
      after: number;
    }
  | {
      /**
       * 释放了上下文里的重型资源（技能正文 / 大工具输出）。
       * UI 用它提示「省下多少」，saved 是估算 token。
       */
      type: 'evict';
      released: Array<{ id: string; label: string; tokens: number; reason: string }>;
      saved: number;
    }
  | { type: 'turn_end'; turn: number; hasToolCalls: boolean; nudged?: boolean }
  | {
      type: 'usage';
      promptTokens: number;
      completionTokens: number;
      /** 其中缓存命中的 prompt token */
      cacheReadTokens?: number;
      /** 新写入缓存的 token */
      cacheWriteTokens?: number;
    }
  | {
      type: 'budget_extended';
      reasonCode: string;
      reasonParams?: Record<string, string | number>;
      budget: LoopBudget;
    }
  | { type: 'done'; reason: StopReason; finalText: string }
  | { type: 'error'; message: string };

// ───────────────────────────── 工具 ─────────────────────────────

export interface ToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface ToolResult {
  ok: boolean;
  /** 给模型看的文本结果 */
  content: string;
  /** 附带的结构化数据（仅 UI 用，不进上下文） */
  meta?: Record<string, unknown>;
  /**
   * 工具产出的图片（data URL，已缩到给模型看的尺寸）。
   *
   * 只有**模型支持图片**（模型卡勾了「支持图片」）时 loop 才会把它们
   * 作为一条 user 消息塞进上下文；否则直接丢掉 —— 文本模型看不懂，
   * 只会白占 token。
   */
  images?: string[];
}

/**
 * 一个外部命令行工具的探测结果。
 *
 * 这是「本机有什么能用」的唯一事实来源：设置页展示它，
 * 系统提示词摘要它，env_probe 工具返回它。
 */
export interface ToolProbe {
  /** 稳定 id，如 git / python / xelatex */
  id: string;
  name: string;
  /** 实际命中的可执行文件名（可能是候补，如 python3 / py） */
  command: string;
  found: boolean;
  /** 绝对路径，找不到时为空 */
  path: string;
  version: string;
  purpose: string;
  category: string;
}

/**
 * 插件系统的核心接口。
 *
 * 内置工具与第三方工具都通过 ToolRegistry 注册。第三方脚本由宿主启动，
 * 通过标准输入接收参数，工作目录和取消信号由宿主管理。
 */
export interface PluginContext {
  workspacePath: string;
  sessionId: string;
  signal: AbortSignal;
}

export interface ToolPlugin {
  /** 唯一 id，如 builtin.fs.read */
  id: string;
  /** 工具定义，注册到 LLM 用 */
  definition: ToolDefinition;
  /** 是否需要用户确认（manual 模式下） */
  requiresApproval: boolean;
  execute(args: Record<string, unknown>, ctx: PluginContext): Promise<ToolResult>;
}
