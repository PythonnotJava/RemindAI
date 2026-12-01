import 'dart:convert';
import 'dart:io';

import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:path/path.dart' as p;

import '../settings/app_settings.dart';
import '../db/daos/memory_dao.dart';
import '../db/daos/worktree_sessions_dao.dart';
import '../image/image_agent_capability.dart';
import '../image/image_agent_service.dart';
import '../isolate/compute_service.dart';
import '../llm/llm_client.dart';
import '../llm/llm_provider.dart';
import '../logger/app_logger.dart';
import '../llm/context_capacity.dart';
import '../llm/models.dart';
import '../mcp/mcp_tool_names.dart';
import '../memory/memory_manager.dart';
import '../memory/project_config.dart';
import '../memory/qdrant_service.dart';
import '../search/search_capability.dart';
import '../skill/skill_frontmatter.dart';
import '../skill/skill_lifecycle.dart';
import '../skill/skill_injector.dart';
import '../skill/skill_model.dart';
import '../skill/skill_registry.dart';
import '../toolshell/agent_loop.dart';
import '../toolshell/budget.dart';
import '../toolshell/executor.dart';
import '../toolshell/read_only_executor.dart';
import '../toolshell/git_availability.dart';
import 'subagent/subagent_pool.dart';
import 'subagent/subagent_task.dart';
import 'subagent/subagent_tools.dart';
import '../toolshell/worktree_manager.dart';
import '../tools/builtin_tool_names.dart';
import '../../providers/database_provider.dart';
import '../../providers/experts_provider.dart';
import '../../providers/kb_provider.dart';
import '../../providers/mcp_provider.dart';
import '../../providers/search_provider.dart';
import '../../providers/settings_provider.dart';
import '../../providers/skills_provider.dart';
import '../../features/chat/chat_provider.dart';
import 'agent_capability.dart';
import 'agent_hook.dart';
import 'message_pipeline.dart';
import 'tool_middleware.dart';
import 'tool_pipeline.dart';
import 'transformers/compaction_policy.dart';
import 'hooks/memory_recall_hook.dart';
import 'hooks/memory_store_hook.dart';
import 'hooks/kb_recall_hook.dart';
import 'hooks/schedule_hook.dart';
import 'hooks/system_probe_hook.dart';
import 'middleware/logging_middleware.dart';
import 'middleware/permission_middleware.dart';
import 'transformers/context_compactor.dart';

/// 「降低每轮消耗」的工具使用策略。
///
/// 放在 system prompt 的稳定前缀里：执行预算有限，能不能跑完取决于单轮的
/// 信息密度——并行调用、批量读取、一次定位，比"多轮试探"划算得多。
const String kToolEfficiencyGuidance = '''

# 工具使用效率
- 互不依赖的多个操作放进同一次回复：一轮可以带多个 tool_call，也可以用
  toolshell_run_parallel 一次发起一批（读文件、搜代码、查资料尤其适合）。
  不要"读一个文件 → 等结果 → 再读一个"这样一问一答地消耗轮次。
- 批量读取：一次读多个文件/多段内容，优先只取需要的片段，避免整文件反复全量读。
- 探索性检索（大范围搜代码、试错验证、对比多个方案）先精确定位，再把读取压成
  一次并行批（toolshell_run_parallel 里放多个 search/read 子调用），
  不要"读一个 → 猜一个"地反复试探。
- 执行预算是有限的：工具轮、工具调用总量、墙钟、token 四个维度都在计数；
  重复调用同一个工具且结果不变会被判定为空转并直接终止。

# 自主执行
- 用户给了目标就直接动手做完：能调工具解决的一律先做，不要把"你可以在终端执行 X"
  当成交付。只有用户明确说"只讲步骤 / 别动手"时才只给方案。
- 不要问"需要我执行吗""要不要继续"：默认继续推进，直到任务完成或被真实阻塞。
- 只有这三种情况先停下来问用户：①不可逆且会丢数据（删库、格式化、
  `git reset --hard`、恢复出厂设置）；②缺少只有用户才能提供的东西
  （密码、验证码、账号，或必须在手机上人工点"允许"）；③要花钱或对外发消息。
- 缺信息时先用工具自己查（`system_probe`、读文件、`命令 --help`），不要靠猜或反问。
  例如装 Android 应用前先 `system_probe(category="android")` 看设备与 SDK，别硬猜路径。
- 多步流程写成**一段脚本一次跑完**（一次 `toolshell_exec` 里串起多条命令），
  "命令 → 看结果 → 再命令"一步一轮会烧光预算。
- 长驻/持续输出类命令（日志跟踪、起服务）必须用一次性形式：
  `adb logcat -d -t 500`、`... | Select-Object -Last 200`，或重定向到文件后再
  `toolshell_read`，否则会一直等到超时（超时会强杀进程树，拿不到中途输出）。

# 子 Agent（并行委派）
- 遇到**可以并行推进、彼此独立**的调研/分析类工作（"分别读 A/B/C 三块并总结"
  "查清这个报错的所有出现位置"），可以派生 1~3 个子 Agent：
  `toolshell_agent_spawn(title=…, instruction=…)`。它**立即返回**，你继续干自己的活，
  不要等、不要轮询。
- 子 Agent 用和你相同的模型，只读模式下只有 read/search；它**看不到**你的对话历史，
  所以 instruction 必须自包含：目标、范围、约束、输出格式、验收标准。
- 不要为"三两步就能自己做完"的小事派生，也不要派生"替你做决策"的活；
  同时最多 3 个在跑，本会话上限 12 个。
- 完成时结果会自动作为一条系统消息进入上下文。只有"现在就必须用它的结果"时
  才 `toolshell_agent_wait(id=…)`；平时不要反复查 status。
''';

/// Agent 执行上下文 — 封装一次对话所需的全部运行时资源
///
/// 由 [AgentContextBuilder] 构建,将 chat_provider 中散落的
/// 600+ 行 setup 逻辑收敛到一处。
class AgentContext {
  final LlmClient llm;
  final ToolPipeline pipeline;
  final List<AgentHook> hooks;
  final List<Map<String, dynamic>> tools;
  final String systemPrompt;

  /// system prompt 的稳定前缀（领域专家 + 元技能），会话期间不随用户技能变化。
  /// 用于中途刷新 system prompt 时保留专家角色与元技能说明。
  final String systemPromptPrefix;

  /// system prompt 的用户技能区（可能随会话中途启用/停用技能而变化）。
  final String skillsSection;

  final List<Map<String, dynamic>> messages;
  final MessagePipeline messagePipeline;

  /// 工具级进展追踪器（与 ToolPipeline 共用同一实例）
  final ToolProgressTracker? progressTracker;

  /// 模型的上下文窗口大小（token 数）
  final int contextWindow;

  AgentContext({
    required this.llm,
    required this.pipeline,
    required this.hooks,
    required this.tools,
    required this.systemPrompt,
    this.systemPromptPrefix = '',
    this.skillsSection = '',
    required this.messages,
    this.messagePipeline = const MessagePipeline(),
    this.progressTracker,
    this.contextWindow = 0,
  });

  /// 创建 AgentLoop 实例
  ///
  /// 普通对话同样受执行预算保护（四维计数 + 软上限看进展），
  /// 不再是"闷头跑满 50 轮"。
  AgentLoop createLoop({
    ExecutionBudget? budget,
    ToolProgressTracker? tracker,
  }) {
    final execBudget =
        budget ?? ExecutionBudget(limits: ExecutionLimits.coding);
    return AgentLoop(
      llm: llm,
      executor: _PipelineAsExecutor(pipeline),
      tools: tools,
      messages: messages,
      messagePipeline: messagePipeline,
      hooks: hooks,
      contextWindow: contextWindow,
      budget: execBudget,
      progressTracker: tracker ?? progressTracker,
      maxToolCallRounds: execBudget.limits.hardRounds,
    );
  }

  /// 获取 Executor 实例（用于 AutonomousLoop 等外部消费）
  Executor get executor => _PipelineAsExecutor(pipeline);
}

/// 适配器: 让 ToolPipeline 满足 AgentLoop 要求的 Executor 接口
class _PipelineAsExecutor extends Executor {
  final ToolPipeline _pipeline;

  _PipelineAsExecutor(this._pipeline) : super(projectRoot: '.');

  @override
  Future<String> run(String toolName, Map<String, dynamic> args) =>
      _pipeline.run(toolName, args);
}

/// Agent 上下文构建器
///
/// 从 Riverpod Ref 中读取各种 Provider 状态,
/// 构建出完整的 AgentContext。
class AgentContextBuilder {
  final Ref _ref;

  /// 技能注入器 — 跨轮次复用以维护 pin 状态和 prompt 缓存
  SkillInjector? _skillInjector;

  /// 技能正文生命周期（加载 / 使用判定 / 卸载），会话级
  final SkillLifecycle _skillLifecycle = SkillLifecycle();

  /// 子 Agent 池（主 Agent 派生、并行、非阻塞），会话级
  SubAgentPool? _subAgentPool;

  AgentContextBuilder(this._ref);

  /// 构建 AgentContext
  ///
  /// [modelCard] 当前使用的模型卡
  /// [existingMessages] 已有的 agent 消息历史 (续对话时传入)
  /// [sessionAutoApprove] 本次会话是否已切换为 auto 模式
  /// [onPermissionRequest] 权限确认回调
  /// [userInput] 当前用户输入（用于 SkillRouter 相关性匹配）
  Future<AgentContext> build({
    required ModelCard modelCard,
    required List<Map<String, dynamic>> existingMessages,
    required bool sessionAutoApprove,
    Future<bool> Function(String, Map<String, dynamic>)? onPermissionRequest,
    String userInput = '',
  }) async {
    // ─── 工作目录 ───
    var workDir = _ref.read(workingDirectoryProvider);
    final hasRealWorkDir = workDir.isNotEmpty;
    if (workDir.isEmpty) {
      final root = await AppSettings.getRootDir();
      workDir = p.join(root, 'workspace');
    }

    // ─── Worktree 隔离: 若存在有效的活跃隔离工作树，Executor 的实际
    // 根目录重定向到那里，而不是 workDir。这是唯一的重定向点——
    // 是否"进入/离开隔离"完全由 LLM 通过 toolshell_worktree_start/finish
    // 工具决定，框架这里只负责在每次构建上下文时校验并生效。
    // 只在真正有工作目录时才可能生效 (纯对话模式没有 .toolshell，也没有该功能)。
    var effectiveRoot = workDir;
    if (hasRealWorkDir) {
      var activeWorktree = _ref.read(activeWorktreeProvider);

      // 持久化恢复: 若内存态为空(刚启动或刚切换工作目录)，尝试从 SQLite
      // 里恢复该 workDir 下仍在 active 状态的会话。这解决了"应用重启后
      // 实验分支变孤儿"的问题——只要 DB 里有记录且磁盘目录仍存在就恢复。
      if (activeWorktree.isEmpty) {
        try {
          final dao = WorktreeSessionsDao(_ref.read(databaseProvider));
          final activeSessions = await dao.getActive(workDir: workDir);
          if (activeSessions.isNotEmpty) {
            activeWorktree = activeSessions.first.worktreePath;
            AppLogger.instance.log(
              '[AgentContext] 从 DB 恢复活跃 worktree: $activeWorktree',
            );
          }
        } catch (e) {
          // DB 查询失败不应阻断主流程(可能是首次运行、表还未建好等)
          AppLogger.instance.log('[AgentContext] 尝试恢复 worktree 会话失败(忽略): $e');
        }
      }

      if (activeWorktree.isNotEmpty) {
        final worktreesRoot = p.join(workDir, '.toolshell', 'worktrees');
        final normalized = p.normalize(activeWorktree);
        final stillValid =
            p.isWithin(worktreesRoot, normalized) &&
            await Directory(normalized).exists();
        if (stillValid) {
          effectiveRoot = normalized;
          // 同步内存态(可能是刚从 DB 恢复的)
          _ref.read(activeWorktreeProvider.notifier).state = normalized;
        } else {
          // 工作树已被移除(finish 完成或被手动删除)，清掉失效状态，
          // 避免下一轮继续错误地定向到一个不存在的目录。
          // 同时标记 DB 记录为已结束(以 'discard' 标记，因为目录已消失)。
          _ref.read(activeWorktreeProvider.notifier).state = '';
          try {
            final dao = WorktreeSessionsDao(_ref.read(databaseProvider));
            await dao.recordEnd(worktreePath: normalized, action: 'discard');
          } catch (_) {}
        }
      }
    }

    // ─── 项目配置 ───
    final projectConfig = await ProjectConfig.load(workDir);
    final sessionRecall = _ref.read(sessionMemoryRecallProvider);
    final sessionStore = _ref.read(sessionMemoryStoreProvider);
    final effectiveRecall = sessionRecall ?? projectConfig.longTermRecall;
    final effectiveStore = sessionStore ?? projectConfig.longTermStore;
    final effectiveMode = sessionAutoApprove
        ? PermissionMode.auto
        : projectConfig.mode;

    AppLogger.instance.log(
      '[AgentContext] workDir=$workDir, '
      'effectiveRecall=$effectiveRecall, effectiveStore=$effectiveStore, '
      'mode=$effectiveMode',
    );

    // ─── LLM 客户端 ───
    final llm = LlmClient(
      baseUrl: modelCard.baseUrl,
      apiKey: modelCard.apiKey,
      model: modelCard.model,
      provider: LlmProviderX.fromId(modelCard.provider),
      maxOutputTokens: modelCard.maxOutputTokens,
    );

    // ─── 记忆系统 ───
    MemoryManager? memoryManager;
    String? memoryCollection;
    bool useQdrant = false;

    final settings = _ref.read(settingsProvider).valueOrNull;
    final embCfg = settings?.embedding;
    if (embCfg != null && embCfg.isConfigured) {
      final dao = MemoryDao(_ref.read(databaseProvider));

      if (projectConfig.embeddings || embCfg.useQdrant) {
        final qdrant = QdrantService.instance;
        if (!qdrant.isRunning) {
          try {
            await qdrant.start();
          } catch (_) {}
        }
        useQdrant = qdrant.isRunning;
      }

      memoryManager = MemoryManager(
        embeddingBaseUrl: embCfg.baseUrl,
        embeddingApiKey: embCfg.apiKey,
        embeddingModel: embCfg.model,
        memoryDao: dao,
      );
      memoryCollection = MemoryManager.globalCollection;
    }

    // ─── 工具加载 ───
    final tools = await _loadTools();
    final toolSourceMapping = _lastSourceMapping;

    // ─── 可插拔能力 (Capabilities) ───
    final capabilities = await _collectCapabilities();
    final customHandlers = <String, CustomToolHandler>{};

    // ─── 子 Agent：主 Agent 可自主派生、并行、非阻塞 ───
    // 子 Agent 复用主 Agent 的模型卡（同一模型），拥有独立的消息历史、独立的
    // 只读/可写 Executor 与独立预算；派生后立即返回，主 Agent 继续工作，
    // 完成时结果作为一条 system 消息回到主上下文。
    final allowSubAgentWrite =
        effectiveMode == PermissionMode.auto || sessionAutoApprove;
    final subAgentPool = _subAgentPool ??= SubAgentPool(
      maxConcurrent: 3,
      maxTotalPerConversation: 12,
      runner: (task) => _runSubAgentTask(
        task,
        modelCard: modelCard,
        workDir: effectiveRoot,
        parentTools: tools,
        allowWrite: allowSubAgentWrite,
      ),
      onFinished: (task) => _onSubAgentFinished(task, existingMessages),
    );
    customHandlers[SubAgentTools.spawn] = (args) => _spawnSubAgent(
      subAgentPool,
      args,
      allowWrite: allowSubAgentWrite,
    );
    customHandlers[SubAgentTools.status] = (args) =>
        _subAgentStatus(subAgentPool, args);
    customHandlers[SubAgentTools.wait] = (args) =>
        _waitSubAgent(subAgentPool, args);
    customHandlers[SubAgentTools.cancel] = (args) =>
        _cancelSubAgent(subAgentPool, args);
    for (final name in SubAgentTools.names) {
      toolSourceMapping[name] = '子Agent';
    }
    tools.addAll(SubAgentTools.definitions);

    // 技能正文按需加载（渐进披露第二步）：system prompt 里只有技能索引，
    // 模型看到相关的名字后再用它把正文拉进上下文。与工作目录无关，
    // 所以注册在 if (hasRealWorkDir) 之外。
    {
      final skillRegistry = _ref.read(skillRegistryProvider);
      customHandlers['toolshell_skill_load'] = (args) =>
          _loadSkillBody(skillRegistry, args);
      toolSourceMapping['toolshell_skill_load'] = '元技能:ToolShell';
      customHandlers['toolshell_skill_unload'] = (args) =>
          _unloadSkillBody(args);
      toolSourceMapping['toolshell_skill_unload'] = '元技能:ToolShell';
    }

    // 技能安装工具 (toolshell_install_skill): 把工作目录里临时做好的技能
    // 提升到全局技能库。仅在工作目录模式注册 (其工具定义也只在 toolshell/tools.json)。
    if (hasRealWorkDir) {
      final registry = _ref.read(skillRegistryProvider);
      customHandlers['toolshell_install_skill'] = (args) =>
          _installSkill(registry, args);
      toolSourceMapping['toolshell_install_skill'] = '元技能:ToolShell';

      // Worktree 隔离工具 (版本工作流: 分支实验+存档/回退+合并/丢弃): 是否/
      // 何时使用完全由 LLM 判断，框架不做自动触发。但前提是系统装有 git——
      // 没有 git 就没有底层依赖，此时整套功能冻结：既不注册 handler，也把
      // 工具定义从 tools 列表里摘掉，避免 LLM 看到工具却调用失败。检测只在
      // 真正"触发"(即将构建含工作目录的会话)时做一次，结果进程内缓存，
      // 见 GitAvailability。
      //
      // 始终针对真实的主工作目录 workDir 操作 (而不是可能已被重定向的
      // effectiveRoot)，因为 git 仓库根在主工作目录，隔离工作树是从它派生的。
      final gitAvailable = await GitAvailability.isAvailable();
      if (gitAvailable) {
        customHandlers['toolshell_worktree_start'] = (args) =>
            _worktreeStart(workDir, args);
        toolSourceMapping['toolshell_worktree_start'] = '元技能:ToolShell';
        customHandlers['toolshell_worktree_finish'] = (args) =>
            _worktreeFinish(workDir, args);
        toolSourceMapping['toolshell_worktree_finish'] = '元技能:ToolShell';
        customHandlers['toolshell_worktree_checkpoint'] = (args) =>
            _worktreeCheckpoint(args);
        toolSourceMapping['toolshell_worktree_checkpoint'] = '元技能:ToolShell';
        customHandlers['toolshell_worktree_list_checkpoints'] = (args) =>
            _worktreeListCheckpoints(args);
        toolSourceMapping['toolshell_worktree_list_checkpoints'] =
            '元技能:ToolShell';
        customHandlers['toolshell_worktree_revert'] = (args) =>
            _worktreeRevert(args);
        toolSourceMapping['toolshell_worktree_revert'] = '元技能:ToolShell';
        customHandlers['toolshell_worktree_diff'] = (args) =>
            _worktreeDiff(args);
        toolSourceMapping['toolshell_worktree_diff'] = '元技能:ToolShell';
        customHandlers['toolshell_worktree_list'] = (args) =>
            _worktreeList(args);
        toolSourceMapping['toolshell_worktree_list'] = '元技能:ToolShell';
      } else {
        // 冻结: 从提供给 LLM 的工具列表中移除，而不是留着让调用必然失败。
        tools.removeWhere((t) {
          final name = (t['function'] as Map?)?['name'] as String?;
          return kWorktreeWorkflowToolNames.contains(name);
        });
        AppLogger.instance.log(
          '[AgentContext] 未检测到系统 git，版本工作流(worktree 隔离)工具已冻结',
        );
      }
    }

    for (final cap in capabilities) {
      if (!cap.isActive) continue;
      // 注册工具定义
      tools.addAll(cap.toolDefinitions);
      // 注册执行器
      customHandlers.addAll(cap.toolHandlers);
      // 注册 source mapping
      toolSourceMapping.addAll(cap.sourceMapping);
      AppLogger.instance.log(
        '[AgentContext] Capability 已注册: ${cap.displayName}',
      );
    }

    // ─── 系统提示词 ───
    // 拆成稳定前缀（专家+元技能）与用户技能区两段，
    // 便于会话中途技能变化时只刷新技能区，保护 prompt cache。
    // 传入 effectiveRoot（而非原始 workDir）确保 worktree 隔离生效时
    // 模型看到的"当前工作目录"与 Executor 实际使用的根目录一致。
    final systemPromptPrefix =
        '${await _buildSystemPromptPrefix(workDirOverride: effectiveRoot)}$kToolEfficiencyGuidance';
    // Capability 自带的系统提示（如画图引导）。放在稳定前缀之后、用户技能区
    // 之前，保证技能区刷新时不会把它冲掉。
    final capabilityPrompt = capabilities
        .where((cap) => cap.isActive)
        .map((cap) => cap.systemPromptExtension)
        .whereType<String>()
        .where((text) => text.trim().isNotEmpty)
        .join('\n\n');
    final stablePrompt = capabilityPrompt.isEmpty
        ? systemPromptPrefix
        : '$systemPromptPrefix\n\n$capabilityPrompt';
    final skillsSection = await _buildSkillsSection(
      userInput: userInput,
      existingMessages: existingMessages,
      memoryManager: memoryManager,
    );
    final systemPrompt = '$stablePrompt$skillsSection';

    // ─── 初始化消息历史 ───
    if (existingMessages.isEmpty) {
      existingMessages.add({'role': 'system', 'content': systemPrompt});
    }

    // ─── 中间件链 ───
    final middlewares = <ToolMiddleware>[
      LoggingMiddleware(sourceMapping: toolSourceMapping),
      if (effectiveMode == PermissionMode.normal && onPermissionRequest != null)
        PermissionMiddleware(onPermissionRequest: onPermissionRequest),
    ];

    // ─── 收集 skill 可读路径 (全局 + 项目级) ───
    final activeSkillPaths = _collectAllSkills()
        .where((s) => s.isActive && s.path.isNotEmpty)
        .map((s) => s.path)
        .toList();

    // ─── Executor (纯文件操作,不含权限/日志) ───
    final pythonPath = _ref.read(sessionPythonProvider);
    final npmPath = _ref.read(sessionNpmProvider);
    final executor = Executor(
      projectRoot: effectiveRoot,
      pythonPath: pythonPath,
      npmPath: npmPath,
      permissionMode: PermissionMode.auto, // 权限由中间件管理
      autoInstallPython: effectiveMode == PermissionMode.auto,
      memoryManager: memoryManager,
      memoryCollection: memoryCollection,
      readableExtraPaths: activeSkillPaths,
      // 交互式桌面会话：解除目录边界限制，可跨工作目录操作；
      // 越界写/删/执行仍由权限中间件逐次确认。
      allowOutsideRoot: true,
    );

    // ─── 工具级进展追踪（预算判定"有没有进展"的唯一证据源）───
    // 与 ToolPipeline 共用实例：管线是唯一执行出口，记录即覆盖全部工具。
    // workspaceRoot：只把工作区内的文件算作"产物"，避免把系统里本来就有
    // 的 python.exe / node.exe 之类误判成进展（历史 bug：检查点列出 20 个 exe）。
    final progressTracker = ToolProgressTracker(workspaceRoot: effectiveRoot);

    // ─── ToolPipeline ───
    final mcpState = _ref.read(mcpConnectionsProvider);
    final pipeline = ToolPipeline(
      executor: executor,
      middlewares: middlewares,
      mcpClients: mcpState.clients,
      mcpToolsCache: mcpState.toolsCache,
      mcpToolRoutes: _lastMcpRoutes,
      customHandlers: customHandlers,
      progressTracker: progressTracker,
    );

    // ─── Hooks ───
    final hasWorkDir = _ref.read(workingDirectoryProvider).isNotEmpty;
    final selectedKbIds = _ref.read(sessionKnowledgeBasesProvider);
    final hooks = <AgentHook>[
      if (effectiveRecall && memoryManager != null && memoryCollection != null)
        MemoryRecallHook(
          manager: memoryManager,
          collection: memoryCollection,
          useQdrant: useQdrant,
        ),
      if (selectedKbIds.isNotEmpty)
        KbRecallHook(dao: _ref.read(kbDaoProvider), kbIds: selectedKbIds),
      if (effectiveStore && memoryManager != null && memoryCollection != null)
        MemoryStoreHook(
          manager: memoryManager,
          collection: memoryCollection,
          llm: llm,
          messages: existingMessages,
          useQdrant: useQdrant,
        ),
      // Schedule 元技能 Hook — 强制驱动计划回顾
      if (hasWorkDir) ScheduleHook(projectRoot: workDir),
      // System 元技能 Hook — 首次会话自动探测开发环境
      if (hasWorkDir) SystemProbeHook(),
      // 技能正文生命周期：连续若干轮没用到的技能正文自动卸载
      SkillLifecycleHook(
        lifecycle: _skillLifecycle,
        rebuildSection: () => buildSkillsPrompt(),
      ),
      // 来自 Capabilities 的 hooks
      for (final cap in capabilities)
        if (cap.isActive) ...cap.hooks,
    ];

    return AgentContext(
      llm: llm,
      pipeline: pipeline,
      hooks: hooks,
      tools: tools,
      systemPrompt: systemPrompt,
      systemPromptPrefix: stablePrompt,
      skillsSection: skillsSection,
      messages: existingMessages,
      progressTracker: progressTracker,
      contextWindow: modelCard.contextWindow,
      messagePipeline: MessagePipeline([
        if (effectiveStore && memoryManager != null && memoryCollection != null)
          ContextCompactor(
            llm: llm,
            memoryManager: memoryManager,
            memoryCollection: memoryCollection,
            useQdrant: useQdrant,
            // contextWindow 为 0 时，ContextCompactor 用 128K 兜底
            contextWindow: modelCard.contextWindow,
            modelName: modelCard.model,
            // 输出预留跟模型卡走：否则用户把最大输出改大后阈值仍按固定值算，
            // 触发点偏晚，最后直接撞上游上限。
            maxOutputTokens: modelCard.maxOutputTokens,
            // 保真档位 / 节奏来自设置。两者都是默认值时传 null，
            // 压缩器沿用内部兼容映射（老用户行为不变）。
            policyOverride: CompactionPolicy.fromSettingsOrNull(
              contextWindow: modelCard.contextWindow > 0
                  ? modelCard.contextWindow
                  : 128000,
              outputReserve: modelCard.maxOutputTokens > 0
                  ? modelCard.maxOutputTokens
                  : kDefaultMaxOutputTokens,
              fidelityName:
                  _ref.read(settingsProvider).valueOrNull?.compactionFidelity,
              cadenceName:
                  _ref.read(settingsProvider).valueOrNull?.compactionCadence,
            ),
            // 自学习：按 (baseUrl, model) 记住"这条通道实际能装多少"
            capacityKey: ContextCapacityRegistry.keyOf(
              modelCard.baseUrl,
              modelCard.model,
            ),
            autoCapacity: ContextCapacityRegistry.instance.resolveCapForKey(
              ContextCapacityRegistry.keyOf(modelCard.baseUrl, modelCard.model),
              modelCard.contextWindow,
            ),
          ),
      ]),
    );
  }

  // ─── 工具加载 (从 chat_provider 提取) ───

  Map<String, String> _lastSourceMapping = {};

  /// 上一次 [_loadTools] 算出的 MCP 工具路由（暴露名 → serverId + 原始名）。
  /// 与工具列表同源，供 ToolPipeline 还原真实调用目标。
  List<McpToolRoute> _lastMcpRoutes = const [];

  /// 自定义工具 `toolshell_install_skill` 的执行体。
  ///
  /// 把工作目录里临时做好的技能目录 (须直接含 SKILL.md) 提升为全局技能，
  /// 落在 `Skills/` 目录、出现在技能页。安装后刷新 [skillsProvider] 让技能页即时更新。
  ///
  /// 安装成功后，若源目录位于 `<工作目录>/.toolshell/` 内（即模型用 /skill-cti 流程
  /// 搭建的临时 staging 目录），会删除该源目录——技能从"项目临时"毕业为"全局可复用"，
  /// 不在工作目录留副本。这样避免同一技能被项目技能扫描器重复加载（双载）。
  /// 内容已存入全局 Skills/，删除不丢数据；仅删模型显式传入、且确属工作目录 .toolshell 下的目录。
  ///
  /// 返回 JSON 字符串供模型解析。
  Future<String> _installSkill(
    SkillRegistry registry,
    Map<String, dynamic> args,
  ) async {
    final sourceDir = (args['source_dir'] as String?)?.trim() ?? '';
    final name = (args['name'] as String?)?.trim();
    if (sourceDir.isEmpty) {
      return jsonEncode({
        'status': 'error',
        'message': '缺少必需参数 source_dir (技能源目录的绝对路径)',
      });
    }
    try {
      final skill = await registry.installFromDirectory(
        sourceDir,
        name: (name != null && name.isNotEmpty) ? name : null,
      );
      // 刷新技能页数据源，让新技能立即出现在技能管理 UI
      _ref.invalidate(skillsProvider);
      AppLogger.instance.log(
        '[AgentContext] 技能已安装到全局: ${skill.name} (${skill.path})',
      );

      // 清理 staging 源目录：仅当其位于 <工作目录>/.toolshell/ 内时删除，
      // 避免技能在工作目录里残留成无法关闭的项目临时副本（导致双载）。
      final cleaned = await _cleanupStagingDir(sourceDir);
      if (cleaned) {
        _ref.invalidate(projectSkillsProvider);
      }

      return jsonEncode({
        'status': 'ok',
        'name': skill.name,
        'path': skill.path,
        'tool_count': skill.toolCount,
        'staging_cleaned': cleaned,
        'message':
            '技能「${skill.name}」已安装到全局技能库，可在技能页管理并在任意工作目录复用'
            '${cleaned ? "（工作目录的临时副本已清理）" : ""}。',
      });
    } catch (e) {
      AppLogger.instance.log('[AgentContext] 技能安装失败: $e');
      return jsonEncode({'status': 'error', 'message': '安装失败: $e'});
    }
  }

  /// 自定义工具 `toolshell_worktree_start` 的执行体。
  ///
  /// 在 `<工作目录>/.toolshell/worktrees/<name>_<时间戳>/` 创建一个基于当前
  /// HEAD 的新分支+新工作树，成功后把 [activeWorktreeProvider] 指向它——
  /// 下一次(以及本次调用之后同一轮内)构建 AgentContext 时，Executor 的
  /// projectRoot 会重定向到这个工作树，后续文件操作/命令执行自动隔离。
  ///
  /// 触发时机完全由 LLM 判断，本方法不做任何"是否该隔离"的启发式判断。
  Future<String> _worktreeStart(
    String workDir,
    Map<String, dynamic> args,
  ) async {
    final name = (args['name'] as String?)?.trim();
    final manager = WorktreeManager(workDir: workDir);
    final result = await manager.start(
      name: (name?.isNotEmpty ?? false) ? name : null,
    );

    if (result['status'] == 'ok') {
      _ref.read(activeWorktreeProvider.notifier).state =
          result['worktree_path'] as String;
      AppLogger.instance.log(
        '[AgentContext] Worktree 隔离已启动: ${result['worktree_path']} '
        '(分支 ${result['branch']})',
      );

      // 持久化记录: 写入 SQLite，使应用重启后能恢复此会话。
      try {
        final dao = WorktreeSessionsDao(_ref.read(databaseProvider));
        await dao.recordStart(
          workDir: workDir,
          worktreePath: result['worktree_path'] as String,
          branch: result['branch'] as String,
          name: name ?? '',
          baseCommit: '', // start 返回结果里暂不含 base hash，留空
        );
      } catch (e) {
        // 写入失败不阻断主流程——最坏情况就是退化为纯内存态。
        AppLogger.instance.log('[AgentContext] worktree 会话记录写入失败(忽略): $e');
      }
    }
    return jsonEncode(result);
  }

  /// 自定义工具 `toolshell_worktree_finish` 的执行体。
  ///
  /// [args.worktree_path] 可选：不传则使用当前活跃的隔离工作树。
  /// [args.action] 必需："merge" 或 "discard"。
  /// [args.commit_message] 可选：merge 前若有未提交改动，用它做提交信息。
  ///
  /// 成功后清空 [activeWorktreeProvider]，恢复对主工作目录的正常操作。
  Future<String> _worktreeFinish(
    String workDir,
    Map<String, dynamic> args,
  ) async {
    final action = (args['action'] as String?)?.trim() ?? '';
    final explicitPath = (args['worktree_path'] as String?)?.trim();
    final worktreePath = (explicitPath != null && explicitPath.isNotEmpty)
        ? explicitPath
        : _ref.read(activeWorktreeProvider);

    if (worktreePath.isEmpty) {
      return jsonEncode({
        'status': 'error',
        'code': 'NO_ACTIVE_WORKTREE',
        'detail': '当前没有活跃的隔离工作树，也未显式传入 worktree_path',
      });
    }

    final manager = WorktreeManager(workDir: workDir);
    final result = await manager.finish(
      worktreePath: worktreePath,
      action: action,
      commitMessage: (args['commit_message'] as String?)?.trim(),
    );

    if (result['status'] == 'ok') {
      // 只有在结束的是"当前活跃"的那个工作树时才清空全局状态；
      // 若模型显式传了别的 worktree_path，不动当前活跃状态。
      if (_ref.read(activeWorktreeProvider) == worktreePath) {
        _ref.read(activeWorktreeProvider.notifier).state = '';
      }
      AppLogger.instance.log(
        '[AgentContext] Worktree 隔离已结束: $worktreePath (${result['action']})',
      );

      // 持久化记录: 标记该会话为已结束。
      try {
        final dao = WorktreeSessionsDao(_ref.read(databaseProvider));
        await dao.recordEnd(
          worktreePath: worktreePath,
          action: result['action'] as String? ?? action,
        );
      } catch (e) {
        AppLogger.instance.log('[AgentContext] worktree 会话结束记录写入失败(忽略): $e');
      }
    }
    return jsonEncode(result);
  }

  /// 自定义工具 `toolshell_worktree_checkpoint` 的执行体。
  ///
  /// 在当前活跃(或显式指定)的隔离工作树内创建一个存档点，供之后
  /// `toolshell_worktree_revert` 退回。不改变 [activeWorktreeProvider]。
  Future<String> _worktreeCheckpoint(Map<String, dynamic> args) async {
    final explicitPath = (args['worktree_path'] as String?)?.trim();
    final worktreePath = (explicitPath != null && explicitPath.isNotEmpty)
        ? explicitPath
        : _ref.read(activeWorktreeProvider);

    if (worktreePath.isEmpty) {
      return jsonEncode({
        'status': 'error',
        'code': 'NO_ACTIVE_WORKTREE',
        'detail': '当前没有活跃的隔离工作树，也未显式传入 worktree_path',
      });
    }

    // checkpoint 只对隔离工作树有意义，manager 用哪个 workDir 构造无关紧要
    // (checkpoint 内部只操作 worktreePath 自身)，但保持与其他 handler 一致。
    final workDir = _ref.read(workingDirectoryProvider);
    final manager = WorktreeManager(workDir: workDir);
    final result = await manager.checkpoint(
      worktreePath: worktreePath,
      label: (args['label'] as String?)?.trim(),
    );
    if (result['status'] == 'ok') {
      AppLogger.instance.log(
        '[AgentContext] Worktree 存档点已创建: ${result['checkpoint']} '
        '(工作树 $worktreePath)',
      );
    }
    return jsonEncode(result);
  }

  /// 自定义工具 `toolshell_worktree_list_checkpoints` 的执行体。
  Future<String> _worktreeListCheckpoints(Map<String, dynamic> args) async {
    final explicitPath = (args['worktree_path'] as String?)?.trim();
    final worktreePath = (explicitPath != null && explicitPath.isNotEmpty)
        ? explicitPath
        : _ref.read(activeWorktreeProvider);

    if (worktreePath.isEmpty) {
      return jsonEncode({
        'status': 'error',
        'code': 'NO_ACTIVE_WORKTREE',
        'detail': '当前没有活跃的隔离工作树，也未显式传入 worktree_path',
      });
    }

    final workDir = _ref.read(workingDirectoryProvider);
    final manager = WorktreeManager(workDir: workDir);
    final result = await manager.listCheckpoints(worktreePath);
    return jsonEncode(result);
  }

  /// 自定义工具 `toolshell_worktree_revert` 的执行体。
  ///
  /// 把隔离工作树硬回退到某个存档点，用于"这一步走偏了，退回上一个
  /// 存档重新尝试"，比 discard 整个实验分支的代价小得多。
  Future<String> _worktreeRevert(Map<String, dynamic> args) async {
    final explicitPath = (args['worktree_path'] as String?)?.trim();
    final worktreePath = (explicitPath != null && explicitPath.isNotEmpty)
        ? explicitPath
        : _ref.read(activeWorktreeProvider);
    final checkpoint = (args['checkpoint'] as String?)?.trim() ?? '';

    if (worktreePath.isEmpty) {
      return jsonEncode({
        'status': 'error',
        'code': 'NO_ACTIVE_WORKTREE',
        'detail': '当前没有活跃的隔离工作树，也未显式传入 worktree_path',
      });
    }
    if (checkpoint.isEmpty) {
      return jsonEncode({
        'status': 'error',
        'code': 'INVALID_ARGS',
        'detail': '必须传入 checkpoint(存档点名或 commit hash)',
      });
    }

    final workDir = _ref.read(workingDirectoryProvider);
    final manager = WorktreeManager(workDir: workDir);
    final result = await manager.revert(
      worktreePath: worktreePath,
      checkpoint: checkpoint,
    );
    if (result['status'] == 'ok') {
      AppLogger.instance.log(
        '[AgentContext] Worktree 已回退: $worktreePath -> $checkpoint',
      );
    }
    return jsonEncode(result);
  }

  /// 自定义工具 `toolshell_worktree_diff` 的执行体。
  ///
  /// 让 Agent 在 merge 之前或实验途中查看"工作树相对于主分支改了什么"。
  /// 默认只返回 --stat (文件级摘要)，token 消耗极低；传 detail=true 时返回
  /// 完整 diff 内容(可配合 paths 限定只看某几个文件，避免 diff 过大)。
  Future<String> _worktreeDiff(Map<String, dynamic> args) async {
    final explicitPath = (args['worktree_path'] as String?)?.trim();
    final worktreePath = (explicitPath != null && explicitPath.isNotEmpty)
        ? explicitPath
        : _ref.read(activeWorktreeProvider);

    if (worktreePath.isEmpty) {
      return jsonEncode({
        'status': 'error',
        'code': 'NO_ACTIVE_WORKTREE',
        'detail': '当前没有活跃的隔离工作树，也未显式传入 worktree_path',
      });
    }

    final detail = args['detail'] == true;
    final rawPaths = args['paths'];
    List<String>? paths;
    if (rawPaths is List) {
      paths = rawPaths
          .cast<String>()
          .where((s) => s.trim().isNotEmpty)
          .toList();
      if (paths.isEmpty) paths = null;
    }

    final workDir = _ref.read(workingDirectoryProvider);
    final manager = WorktreeManager(workDir: workDir);
    final result = await manager.diff(
      worktreePath: worktreePath,
      detail: detail,
      paths: paths,
    );
    return jsonEncode(result);
  }

  /// 自定义工具 `toolshell_worktree_list` 的执行体。
  ///
  /// 返回当前工作目录关联的 worktree 会话列表(含活跃和历史)。
  /// Agent 可以用它了解"当前有没有未完成的实验分支""之前做过哪些实验"。
  Future<String> _worktreeList(Map<String, dynamic> args) async {
    final showHistory = args['include_history'] == true;
    final workDir = _ref.read(workingDirectoryProvider);

    try {
      final dao = WorktreeSessionsDao(_ref.read(databaseProvider));
      if (showHistory) {
        final sessions = await dao.getHistory(workDir: workDir, limit: 20);
        return jsonEncode({
          'status': 'ok',
          'sessions': sessions.map((s) => s.toJson()).toList(),
        });
      } else {
        final sessions = await dao.getActive(workDir: workDir);
        return jsonEncode({
          'status': 'ok',
          'sessions': sessions.map((s) => s.toJson()).toList(),
        });
      }
    } catch (e) {
      return jsonEncode({
        'status': 'error',
        'code': 'DB_QUERY_FAILED',
        'detail': '查询 worktree 会话记录失败: $e',
      });
    }
  }

  /// 自定义工具 `toolshell_skill_load` 的执行体：按名字取技能正文。
  ///
  /// 渐进披露的第二步——system prompt 里只放索引（name + description），
  /// 模型判断相关后再用这个工具把正文拉进上下文。这样技能正文不会常驻，
  /// 用不到的技能一个 token 都不占。
  Future<String> _loadSkillBody(
    SkillRegistry registry,
    Map<String, dynamic> args,
  ) async {
    final raw = args['name'] ?? args['skill'];
    final name = raw is String ? raw.trim() : '';
    if (name.isEmpty) {
      return jsonEncode({
        'status': 'error',
        'code': 'INVALID_ARGS',
        'detail': '缺少 name（技能名，见 system prompt 里的"可用技能（索引）"）',
      });
    }

    final skills = _collectAllSkills();
    Skill? match;
    for (final skill in skills) {
      if (skill.name == name || skill.id == name) {
        match = skill;
        break;
      }
    }
    match ??= () {
      for (final skill in skills) {
        if (skill.name.toLowerCase() == name.toLowerCase()) return skill;
      }
      return null;
    }();

    if (match == null) {
      return jsonEncode({
        'status': 'error',
        'code': 'SKILL_NOT_FOUND',
        'detail': '没有名为「$name」的技能。当前可用: '
            '${skills.map((s) => s.name).join(", ")}',
      });
    }
    if (!match.isActive) {
      return jsonEncode({
        'status': 'error',
        'code': 'SKILL_DISABLED',
        'detail': '技能「${match.name}」当前未启用，请让用户在技能页打开它',
      });
    }

    final body = await registry.loadSkillPrompt(match);
    if (body.trim().isEmpty) {
      return jsonEncode({
        'status': 'error',
        'code': 'SKILL_EMPTY',
        'detail': '技能「${match.name}」的 SKILL.md 没有正文',
      });
    }

    // 注册到生命周期：后续若连续若干轮没再用，会从上下文里自动卸载
    final record = _skillLifecycle.load(
      name: match.name,
      path: match.path,
      body: body,
    );
    final truncated = record.body.length < body.length;

    AppLogger.instance.log(
      '[SkillLoad] 按需加载技能正文: ${match.name} (${body.length} 字符'
      '${truncated ? ', 已截断' : ''})',
    );

    return jsonEncode({
      'status': 'ok',
      'skill': match.name,
      'name': match.name,
      'path': match.path,
      'chars': body.length,
      'content': record.body,
      'truncated': truncated,
      if (truncated)
        'hint': '正文过长已截断。需要后面的部分用 toolshell_read('
            'path="${match.path}/SKILL.md", start_line=…) 接着读；'
            '也可以先只读你需要的章节。',
      'note': '该技能正文已驻留上下文，最近用不到时会被自动卸载；'
          '需要立刻释放可调用 toolshell_skill_unload(name="${match.name}")。',
    });
  }

  /// 自定义工具 `toolshell_skill_unload` 的执行体：立刻卸载某个技能正文。
  Future<String> _unloadSkillBody(Map<String, dynamic> args) async {
    final raw = args['name'] ?? args['skill'];
    final name = raw is String ? raw.trim() : '';
    if (name.isEmpty) {
      return jsonEncode({
        'status': 'error',
        'code': 'INVALID_ARGS',
        'detail': '缺少 name（要卸载的技能名）；传 "*" 卸载全部已加载技能',
      });
    }

    if (name == '*') {
      final names = _skillLifecycle.loaded
          .map((s) => s.name)
          .toList(growable: false);
      for (final n in names) {
        _skillLifecycle.unload(n);
      }
      return jsonEncode({
        'status': 'ok',
        'unloaded': names,
        'note': '已卸载全部技能正文；下一轮 system prompt 只保留索引',
      });
    }

    final removed = _skillLifecycle.unload(name);
    return jsonEncode({
      'status': removed ? 'ok' : 'not_loaded',
      'skill': name,
      'note': removed
          ? '技能正文已卸载，下一轮起不再占用上下文；需要时可重新 toolshell_skill_load'
          : '该技能当前没有加载正文（可能本来就没加载，或已被自动卸载）',
    });
  }

  // ─── 子 Agent 工具执行体 ───────────────────────────────────

  /// `toolshell_agent_spawn`：派生一个子 Agent 后**立即返回**。
  Future<String> _spawnSubAgent(
    SubAgentPool pool,
    Map<String, dynamic> args, {
    required bool allowWrite,
  }) async {
    final title = (args['title'] as String?)?.trim() ?? '';
    final instruction = (args['instruction'] as String?)?.trim() ?? '';
    if (instruction.isEmpty) {
      return jsonEncode({
        'status': 'error',
        'code': 'INVALID_ARGS',
        'detail': '缺少 instruction：子 Agent 看不到你的对话历史，'
            '必须给出自包含的任务说明（目标/范围/约束/输出格式/验收标准）',
      });
    }

    final mode = switch ((args['mode'] as String?)?.trim().toLowerCase()) {
      'write' => SubAgentMode.write,
      _ => SubAgentMode.read,
    };
    if (mode == SubAgentMode.write && !allowWrite) {
      return jsonEncode({
        'status': 'error',
        'code': 'WRITE_NOT_ALLOWED',
        'detail': '当前会话没有授权写操作（normal 模式下子 Agent 不能弹窗确认），'
            '请用 mode=read 派生只读子 Agent，或先让用户把会话切到 auto 模式',
      });
    }

    final maxRounds = args['max_rounds'] is int
        ? args['max_rounds'] as int
        : null;
    final task = pool.spawn(
      title: title,
      instruction: instruction,
      mode: mode,
      maxRounds: maxRounds,
    );
    if (task == null) {
      return jsonEncode({
        'status': 'error',
        'code': 'SPAWN_LIMIT',
        'detail': '本会话已派生 ${pool.maxTotalPerConversation} 个子 Agent（上限），'
            '请先处理已有结果，或自己完成这件事',
      });
    }

    return jsonEncode({
      'status': 'accepted',
      'id': task.id,
      'title': task.title,
      'mode': task.mode.name,
      'queued': task.status == SubAgentStatus.queued,
      'note': '子 Agent 已开始后台执行，你不要等待，继续做手上的工作；'
          '它完成后结果会作为一条系统消息自动进入上下文。'
          '如果现在就必须用它的结果，用 toolshell_agent_wait(id="${task.id}")。',
    });
  }

  /// `toolshell_agent_status`：查状态（可选含正文）。
  Future<String> _subAgentStatus(
    SubAgentPool pool,
    Map<String, dynamic> args,
  ) async {
    final id = (args['id'] as String?)?.trim() ?? '';
    final includeResult = args['include_result'] == true;

    if (id.isEmpty) {
      if (pool.tasks.isEmpty) {
        return jsonEncode({
          'status': 'ok',
          'agents': const [],
          'note': '当前会话还没有派生过子 Agent',
        });
      }
      return jsonEncode({
        'status': 'ok',
        'active': pool.activeCount,
        'queued': pool.queuedCount,
        'agents': pool.tasks.map((t) => t.toJson()).toList(),
      });
    }

    final task = pool.find(id);
    if (task == null) {
      return jsonEncode({
        'status': 'error',
        'code': 'AGENT_NOT_FOUND',
        'detail': '没有这个子 Agent: $id。可用: ${pool.tasks.map((t) => t.id).join(", ")}',
      });
    }
    return jsonEncode({
      'status': 'ok',
      ...task.toJson(includeResult: includeResult),
    });
  }

  /// `toolshell_agent_wait`：等结果（模型主动选择阻塞）。
  Future<String> _waitSubAgent(
    SubAgentPool pool,
    Map<String, dynamic> args,
  ) async {
    final id = (args['id'] as String?)?.trim() ?? '';
    if (id.isEmpty) {
      return jsonEncode({
        'status': 'error',
        'code': 'INVALID_ARGS',
        'detail': '缺少 id',
      });
    }
    final task = pool.find(id);
    if (task == null) {
      return jsonEncode({
        'status': 'error',
        'code': 'AGENT_NOT_FOUND',
        'detail': '没有这个子 Agent: $id',
      });
    }

    final seconds = switch (args['timeout_seconds']) {
      final int v => v.clamp(5, 600),
      _ => 180,
    };
    final done = await pool.wait(id, timeout: Duration(seconds: seconds));

    if (!done.isTerminal) {
      return jsonEncode({
        'status': 'timeout',
        'id': done.id,
        'state': done.status.name,
        'note': '子 Agent 还没结束（已等 ${seconds}s）。先继续别的工作，'
            '它的结果稍后会自动出现；不要反复 wait。',
      });
    }
    return jsonEncode({
      'status': done.status == SubAgentStatus.done ? 'ok' : 'failed',
      'id': done.id,
      'state': done.status.name,
      if (done.error != null) 'error': done.error,
      if (done.result != null) 'result': done.result,
    });
  }

  /// `toolshell_agent_cancel`：取消。
  Future<String> _cancelSubAgent(
    SubAgentPool pool,
    Map<String, dynamic> args,
  ) async {
    final id = (args['id'] as String?)?.trim() ?? '';
    final ok = id.isNotEmpty && pool.cancel(id);
    return jsonEncode({
      'status': ok ? 'ok' : 'not_cancelled',
      'id': id,
      'note': ok ? '已取消' : '没有可取消的任务（不存在或已结束）',
    });
  }

  /// 真正跑一个子 Agent：独立 LlmClient（同主模型）+ 独立 Executor + 新 AgentLoop。
  Future<SubAgentRunResult> _runSubAgentTask(
    SubAgentTask task, {
    required ModelCard modelCard,
    required String workDir,
    required List<Map<String, dynamic>> parentTools,
    required bool allowWrite,
  }) async {
    final write = task.mode == SubAgentMode.write && allowWrite;
    final llm = LlmClient(
      baseUrl: modelCard.baseUrl,
      apiKey: modelCard.apiKey,
      model: modelCard.model,
      provider: LlmProviderX.fromId(modelCard.provider),
      maxOutputTokens: modelCard.maxOutputTokens,
    );

    final Executor executor = write
        ? Executor(
            projectRoot: workDir,
            pythonPath: _ref.read(sessionPythonProvider),
            npmPath: _ref.read(sessionNpmProvider),
            permissionMode: PermissionMode.auto,
            allowOutsideRoot: true,
          )
        : ReadOnlyExecutor(projectRoot: workDir, allowOutsideRoot: true);

    final tools = SubAgentTools.inheritFrom(parentTools, write: write);
    final messages = <Map<String, dynamic>>[
      {'role': 'system', 'content': _subAgentSystemPrompt(task)},
    ];
    final loop = AgentLoop(
      llm: llm,
      executor: executor,
      tools: tools,
      messages: messages,
      budget: ExecutionBudget(limits: ExecutionLimits.quick),
      maxToolCallRounds: task.maxRounds ?? 20,
    );

    var tokens = ComputeService.estimateTokens(task.instruction);
    var toolCalls = 0;
    final buffer = StringBuffer();

    await for (final event in loop.chat(task.instruction)) {
      switch (event) {
        case AgentDone(content: final content):
          return SubAgentRunResult(
            content: content.isNotEmpty ? content : buffer.toString(),
            toolCalls: toolCalls,
            tokens: tokens + ComputeService.estimateTokens(content),
          );
        case AgentError(message: final message):
          throw Exception(message);
        case AgentToken(text: final text):
          buffer.write(text);
          tokens += ComputeService.estimateTokens(text);
        case AgentReasoningToken(text: final text):
          tokens += ComputeService.estimateTokens(text);
        case AgentToolStart():
          toolCalls++;
        case AgentToolResult():
        case AgentHtmlGenerated():
        case AgentSvgGenerated():
        case AgentVideoGenerated():
        case AgentImageGenerated():
        case AgentBudgetTick():
        case AgentBudgetExtended():
          break;
        case AgentLoopLimitReached(rounds: final rounds):
          throw Exception('子 Agent 工具轮次达到上限($rounds)仍未收敛');
        case AgentBudgetStop(
          reason: final reason,
          checkpoint: final checkpoint,
        ):
          throw Exception(
            '子 Agent 预算耗尽(${reason.humanReason})\n'
            '${checkpoint.toMarkdown(reason: reason)}',
          );
      }
    }
    return SubAgentRunResult(
      content: buffer.toString(),
      toolCalls: toolCalls,
      tokens: tokens,
    );
  }

  /// 子 Agent 完成 → 作为一条 system 消息进入主上下文（主 Agent 下一轮可见）。
  void _onSubAgentFinished(
    SubAgentTask task,
    List<Map<String, dynamic>> messages,
  ) {
    if (task.status == SubAgentStatus.cancelled) return;
    final body = (task.result ?? task.error ?? '').trim();
    const maxBody = 8000;
    final clipped = body.length > maxBody
        ? '${body.substring(0, maxBody)}\n…（结果过长已截断，'
              '需要细节可用 toolshell_agent_status(id: "${task.id}", include_result: true) 或追问）'
        : body;

    messages.add({
      'role': 'system',
      'content': '[子 Agent 完成] ${task.id}「${task.title}」\n'
          '状态: ${task.status.name}｜用时: ${task.duration?.inSeconds ?? 0}s｜'
          '工具调用: ${task.toolCalls}｜估算 token: ${task.tokens}\n'
          '--- 结果 ---\n$clipped',
    });
    AppLogger.instance.log(
      '[SubAgent] ${task.id} 完成并回灌主上下文: '
      'status=${task.status.name}, chars=${body.length}',
    );
  }

  /// 子 Agent 的 system prompt：独立、自包含、不许再派生。
  String _subAgentSystemPrompt(SubAgentTask task) =>
      '你是主 Agent 派生出的**子 Agent**，负责一个独立子任务。\n'
      '任务：${task.title}\n'
      '能力：${task.mode == SubAgentMode.read ? "只读（read/search），不能修改任何文件" : "可读写/可执行命令"}，'
      '工作目录：见下。\n'
      '规则：\n'
      '- 你看不到主 Agent 与用户的对话，只能依据本任务说明工作；信息不足就说明缺什么，不要瞎猜。\n'
      '- 不要派生新的子 Agent（没有这个工具）。\n'
      '- 不要向用户提问（没有人会回答你），需要用户决策的地方写进结果里。\n'
      '- 完成后只输出**结果本身**：结论、关键证据（文件路径:行号）、以及必要时的最小代码/补丁。\n'
      '- 输出用中文，结构清晰，不要复述过程。';

  /// 若 [sourceDir] 位于当前工作目录的 `.toolshell/` 下，则删除它并返回 true；
  /// 否则不动并返回 false。用于 /skill-cti 安装后清理临时 staging 目录。
  ///
  /// 边界保护：解析为绝对/规范化路径后，严格校验 sourceDir 在
  /// `<工作目录>/.toolshell/` 之内，绝不删除工作目录本身或其外部路径。
  Future<bool> _cleanupStagingDir(String sourceDir) async {
    try {
      final workDir = _ref.read(workingDirectoryProvider);
      if (workDir.isEmpty) return false;

      final toolshellRoot = p.canonicalize(p.join(workDir, '.toolshell'));
      final src = p.canonicalize(sourceDir);

      // src 必须严格在 .toolshell/ 之内（且不等于 .toolshell 本身）
      final isInside = p.isWithin(toolshellRoot, src);
      if (!isInside) return false;

      final dir = Directory(src);
      if (await dir.exists()) {
        await dir.delete(recursive: true);
        AppLogger.instance.log('[AgentContext] 已清理 staging 技能目录: $src');
        return true;
      }
      return false;
    } catch (e) {
      AppLogger.instance.log('[AgentContext] 清理 staging 目录失败(忽略): $e');
      return false;
    }
  }

  /// 合并全局技能与项目级临时技能，供 Agent 运行时统一消费。
  ///
  /// 全局技能来自 [skillsProvider]（技能页可管理），项目技能来自
  /// [projectSkillsProvider]（仅扫描工作目录 `.toolshell/skills/`，恒定激活）。
  /// 两者数据源隔离：项目技能只在此处合并挂载，不污染任何全局技能管理 UI。
  ///
  /// 去重安全网：项目技能与全局技能同名时丢弃项目版（全局优先）。避免某技能既装到
  /// 全局、又在工作目录 `.toolshell/skills/` 留有同名副本时被重复加载（工具名注册两遍、
  /// 提示词注入两段）。这是纯内存去重，不删除任何文件。
  List<Skill> _collectAllSkills() {
    final global = _ref.read(skillsProvider).valueOrNull ?? const [];
    final project = _ref.read(projectSkillsProvider).valueOrNull ?? const [];
    final globalNames = global.map((s) => s.name).toSet();
    final dedupedProject = project
        .where((s) => !globalNames.contains(s.name))
        .toList();
    return [...global, ...dedupedProject];
  }

  Future<List<Map<String, dynamic>>> _loadTools() async {
    final tools = <Map<String, dynamic>>[];
    final sourceMapping = <String, String>{};

    final hasWorkspace = _ref.read(workingDirectoryProvider).isNotEmpty;
    if (hasWorkspace) {
      // toolshell
      final tsJson = await rootBundle.loadString(
        'assets/default_skills/toolshell/tools.json',
      );
      final tsTools = (jsonDecode(tsJson) as List).cast<Map<String, dynamic>>();
      for (final t in tsTools) {
        sourceMapping[(t['function'] as Map)['name'] as String] =
            '元技能:ToolShell';
      }
      tools.addAll(tsTools);

      // schedule
      final schJson = await rootBundle.loadString(
        'assets/default_skills/schedule/tools.json',
      );
      final schTools = (jsonDecode(schJson) as List)
          .cast<Map<String, dynamic>>();
      for (final t in schTools) {
        sourceMapping[(t['function'] as Map)['name'] as String] =
            '元技能:Schedule';
      }
      tools.addAll(schTools);

      // system
      final sysJson = await rootBundle.loadString(
        'assets/default_skills/system/tools.json',
      );
      final sysTools = (jsonDecode(sysJson) as List)
          .cast<Map<String, dynamic>>();
      for (final t in sysTools) {
        sourceMapping[(t['function'] as Map)['name'] as String] = '元技能:System';
      }
      tools.addAll(sysTools);

      // office（Word/Excel 底层引擎）
      final officeJson = await rootBundle.loadString(
        'assets/default_skills/office/tools.json',
      );
      final officeTools = (jsonDecode(officeJson) as List)
          .cast<Map<String, dynamic>>();
      for (final t in officeTools) {
        sourceMapping[(t['function'] as Map)['name'] as String] = '元技能:Office';
      }
      tools.addAll(officeTools);
    }

    // 用户技能 (全局 + 项目级临时技能)
    //
    // 技能 tools.json 只是**声明**，真正执行要靠 Executor 的 switch、自定义
    // handler 或 Capability。声明了却没有执行者的工具名，注入给模型只会换来
    // 一次必然失败的 UNKNOWN_TOOL，所以这里做两道过滤：
    // ① 与已加载工具同名 → 跳过（重复定义会让模型困惑该信哪个 schema）；
    // ② 名字没有任何执行者 → 丢弃并告警，提示改用 toolshell_exec 跑脚本。
    final registry = _ref.read(skillRegistryProvider);
    final skills = _collectAllSkills();
    final allSkillNames = skills
        .map((s) => '${s.name}(${s.isActive ? "激活" : "未启用"})')
        .toList();
    print('[SKILL] 技能列表(共${skills.length}): ${allSkillNames.join(", ")}');
    final knownToolNames = <String>{
      for (final t in tools)
        if (toolDefName(t) != null) toolDefName(t)!,
    };
    final dudTools = <String, List<String>>{}; // 技能名 → 无执行者的工具名
    for (final skill in skills) {
      if (!skill.isActive) continue;
      final skillTools = await registry.loadSkillTools(skill);
      final accepted = <Map<String, dynamic>>[];
      final duplicates = <String>[];
      for (final t in skillTools) {
        final name = toolDefName(t);
        if (name == null) continue;
        if (knownToolNames.contains(name)) {
          duplicates.add(name);
          continue;
        }
        if (!isKnownBuiltinTool(name)) {
          (dudTools[skill.name] ??= <String>[]).add(name);
          continue;
        }
        accepted.add(t);
        knownToolNames.add(name);
        sourceMapping[name] = '技能:${skill.name}';
      }
      if (duplicates.isNotEmpty) {
        AppLogger.instance.log(
          '[SKILL] 技能「${skill.name}」的 ${duplicates.length} 个工具与已加载工具同名，'
          '已跳过: ${duplicates.join(", ")}',
        );
      }
      final loadedNames = accepted
          .map((t) => toolDefName(t))
          .whereType<String>()
          .join(", ");
      print('[SKILL] ✓ 加载技能「${skill.name}」工具(${accepted.length}个): $loadedNames');
      tools.addAll(accepted);
    }
    if (dudTools.isNotEmpty) {
      // 只告警、不阻断：技能正文（SKILL.md）仍会注入，模型可改用
      // toolshell_exec / toolshell_read 完成同样的工作。
      final detail = dudTools.entries
          .map((e) => '「${e.key}」: ${e.value.join(", ")}')
          .join('；');
      AppLogger.instance.log(
        '[SKILL] ⚠ 以下技能工具没有执行者，已从工具列表剔除'
        '（请在 SKILL.md 里改用 toolshell_exec 运行技能脚本）: $detail',
      );
      print('[SKILL] ⚠ 无执行者的技能工具已跳过: $detail');
    }

    // MCP 工具（暴露名与路由表同源：可能被命名空间改写为 mcp__<server>__<tool>）
    final mcpConnections = _ref.read(mcpConnectionsProvider.notifier);
    final mcpRoutes = mcpConnections.getConnectedToolRoutes();
    final mcpTools = mcpConnections.getAllConnectedTools();
    for (final route in mcpRoutes) {
      sourceMapping[route.exposedName] = 'MCP:${route.serverId}';
    }
    tools.addAll(mcpTools);
    _lastMcpRoutes = mcpRoutes;

    _lastSourceMapping = sourceMapping;
    AppLogger.instance.log('[AgentContext] 已加载 ${tools.length} 个工具');
    return tools;
  }

  /// 公开方法: 构建系统提示词 (供 loadConversation 等外部场景使用)
  ///
  /// [userInput] 可选的用户输入，用于 SkillRouter 相关性匹配。
  /// 不传时退回全量注入所有激活技能。
  Future<String> buildSystemPrompt({String userInput = ''}) async {
    final prefix = await _buildSystemPromptPrefix();
    final skills = await _buildSkillsSection(userInput: userInput);
    return '$prefix$skills';
  }

  /// 计算当前激活用户技能的轻量签名。
  /// 用于判断会话中途技能集合是否变化，决定是否需要刷新 system prompt。
  /// 与 [_buildSkillsSection] 的数据来源保持一致（全局 + 项目级）。
  String computeSkillSignature() {
    final skills = _collectAllSkills();
    final active =
        skills
            .where((s) => s.isActive)
            .map((s) => '${s.name}|${s.path}')
            .toList()
          ..sort();
    return active.join(';;');
  }

  /// 构建 system prompt 的稳定前缀：领域专家 + 元技能（或全局模式提示）。
  /// 注意：领域专家为一次性消费（读取后置空），仅在新会话首次构建时注入。
  /// [workDirOverride] 实际生效的根目录（考虑 worktree 隔离重定向后的值）。
  /// 不传时回退到 workingDirectoryProvider 的原始值，用于外部无该上下文的调用场景。
  Future<String> _buildSystemPromptPrefix({String? workDirOverride}) async {
    final parts = <String>[];
    final String currentWorkDir =
        workDirOverride ?? _ref.read(workingDirectoryProvider);
    final hasWorkspace = currentWorkDir.isNotEmpty;

    // ─── 身份锚定 ───
    // 无论有无工作目录、有无领域专家，system prompt 最前面始终声明身份。
    // 这解决了 DeepSeek 等蒸馏模型在缺乏身份指令时自称"Claude"的问题——
    // 没有明确锚定时，模型会复述训练语料中频率最高的身份自称。
    //
    // 另外要显式压掉"把能力文档当身份"的倾向：下文会注入 ToolShell / Office /
    // Schedule 等技能文档，模型容易顺着它们自称"ToolShell 里的 AI 编程助手"。
    parts.add(
      '# 身份（最高优先级，优先于下文所有技能/能力文档）\n'
      '你是 **Remind AI** 智能助手，由 Remind AI 应用提供。\n'
      '- 用户问「你是谁 / 你叫什么 / 你是什么模型」时，回答“我是 Remind AI 智能助手”；'
      '需要时可补一句“底层模型由用户自己配置”。\n'
      '- 不要自称 ChatGPT、Claude、Gemini、DeepSeek、ToolShell、'
      '“AI 编程助手”、“工具外壳”或“某某里的助手”。\n'
      '- 下文出现的 ToolShell / Office / Schedule / System 等都是**你可以调用的能力**，'
      '不是你的身份；不要因为正在用这些工具就把自己描述成它们的助手。\n'
      '- 品牌写法是 “Remind AI”（中间有空格），不要写成其它形式。\n\n',
    );

    // ─── 当前日期/时间注入 ───
    // LLM 不知道"今天"是什么日期，必须显式告知。
    // 否则模型会使用训练数据截止时间（如"2025年"），生成过期的时间信息。
    final now = DateTime.now();
    final dateStr = '${now.year}年${now.month}月${now.day}日';
    final weekday = ['一', '二', '三', '四', '五', '六', '日'][now.weekday - 1];
    parts.add('当前日期: $dateStr (星期$weekday)\n\n');

    // 领域专家
    final activeExpert = _ref.read(activeExpertProvider);
    if (activeExpert != null) {
      parts.add('# 当前角色: ${activeExpert.name}\n\n${activeExpert.systemPrompt}');
      parts.add('\n\n---\n');
      _ref.read(activeExpertProvider.notifier).state = null;
    }

    if (hasWorkspace) {
      // 显式把当前工作目录的绝对路径告知模型，作为 ground truth。
      // 没有这一行，模型在用户未明确指定路径时只能自行猜测一个绝对路径，
      // 而写入工具默认不做越界拦截（allowOutsideRoot=true），猜错就会
      // 把文件写到工作目录之外。
      parts.add(
        '# 当前工作目录\n'
        '$currentWorkDir\n\n'
        '所有文件操作工具（读取/写入/搜索/删除等）的相对路径均基于此目录解析。'
        '除非用户明确要求写到其他位置，否则新建、修改文件默认使用相对路径，'
        '不要自行拼接其他绝对路径。\n\n---\n',
      );

      // 内置元技能的 SKILL.md 也带 YAML frontmatter（name/description 是硬性要求，
      // 四个内置技能同样得合规），注入前把那段剥掉，只喂正文。
      final tsPrompt = stripFrontmatter(
        await rootBundle.loadString('assets/default_skills/toolshell/SKILL.md'),
      );
      // 加一句框定：这是"能力说明"，避免模型把它当成自我身份来源。
      parts.add('\n\n---\n# 能力说明: ToolShell（你的文件/命令执行能力，不是你的身份）\n$tsPrompt');

      final schPrompt = stripFrontmatter(
        await rootBundle.loadString('assets/default_skills/schedule/SKILL.md'),
      );
      parts.add('\n\n---\n# 元技能: Schedule\n$schPrompt');

      final sysPrompt = stripFrontmatter(
        await rootBundle.loadString('assets/default_skills/system/SKILL.md'),
      );
      parts.add('\n\n---\n# 元技能: System\n$sysPrompt');

      final officePrompt = stripFrontmatter(
        await rootBundle.loadString('assets/default_skills/office/SKILL.md'),
      );
      parts.add('\n\n---\n# 元技能: Office\n$officePrompt');
    } else {
      parts.add(
        '当前处于全局模式（无工作目录），'
        '可以回答问题、分析内容、进行对话。如果需要文件操作能力，'
        '请先在设置中选择一个工作目录。',
      );
    }

    return parts.join();
  }

  /// 构建 system prompt 的用户技能区（渐进披露，两层）。
  ///
  /// 1. **索引层（常驻）**：所有激活技能的 `name` + `description`，一行一条，
  ///    约 20~40 token/条。让模型知道"有哪些能力"，但不背正文；
  /// 2. **正文层（按轮）**：只注入本轮相关性最高的
  ///    [SkillInjector.autoInjectLimit] 个技能正文。下一轮重新匹配，
  ///    用不上的技能自然消失（这就是"卸载"）；需要时模型还可以用
  ///    `toolshell_skill_load(name=…)` 现拉某个技能的正文。
  ///
  /// 之前的实现是"所有激活技能正文全量塞进 system prompt，且整个会话不换"，
  /// 十几个技能就是上万 token 常驻，直接吃掉上下文和 prompt cache。
  Future<String> _buildSkillsSection({
    String userInput = '',
    List<Map<String, dynamic>>? existingMessages,
    MemoryManager? memoryManager,
  }) async {
    final registry = _ref.read(skillRegistryProvider);
    final activeSkills = _collectAllSkills().where((s) => s.isActive).toList();
    if (activeSkills.isEmpty) return '';

    _skillInjector ??= SkillInjector(
      registry: registry,
      memoryManager: memoryManager,
      source: 'Chat',
    );

    final promptParts = <String>[];

    // 1) 索引：全局 + 项目级全都列（只名字与用途）
    promptParts.add(_skillInjector!.buildSkillIndex(activeSkills));

    // 2) 正文：新命中的技能加载进 lifecycle；已加载且最近还在用的技能继续保持
    //    （连续若干轮没用到 → 打标记 → 下一次 LLM 请求前由
    //     SkillLifecycleHook 真正删掉，这就是"可卸载"）。
    if (userInput.trim().isNotEmpty) {
      final notLoaded = activeSkills
          .where((s) => !_skillLifecycle.isLoaded(s.name))
          .toList();
      final injection = await _skillInjector!.inject(
        userInput: userInput,
        skillPool: notLoaded,
        context: _extractRecentContext(existingMessages),
        maxSkills: SkillInjector.autoInjectLimit,
      );
      for (final scored in injection.matched) {
        final body = await registry.loadSkillPrompt(scored.skill);
        if (body.trim().isEmpty) continue;
        _skillLifecycle.load(
          name: scored.skill.name,
          path: scored.skill.path,
          body: body,
        );
      }
      if (injection.matched.isNotEmpty) {
        AppLogger.instance.log(
          '[SkillInjection] 本轮加载 ${injection.matched.length} 个技能: '
          '${injection.matched.map((s) => s.skill.name).join(", ")}',
        );
      }
    }

    // 3) 已加载技能的正文块（跨轮保持，直到被卸载）
    final bodies = _skillLifecycle.buildBodiesSection();
    if (bodies.isNotEmpty) promptParts.add(bodies);

    if (promptParts.isEmpty) return '';
    return promptParts.join();
  }

  /// 只重建「技能区」，供 chat_provider 每轮刷新 system prompt 用。
  ///
  /// 每轮只替换这一段（稳定前缀与工具定义保持不动），既能让技能随话题
  /// 进/出，又不会每轮重建整个 AgentContext。
  Future<String> buildSkillsPrompt({String userInput = ''}) =>
      _buildSkillsSection(userInput: userInput);

  /// 从消息历史中提取最近 2 轮用户/助手内容作为辅助上下文
  List<String> _extractRecentContext(List<Map<String, dynamic>>? messages) {
    if (messages == null || messages.isEmpty) return [];
    final recent = <String>[];
    final userAssistant = messages
        .where((m) => m['role'] == 'user' || m['role'] == 'assistant')
        .toList();
    final tail = userAssistant.length > 4
        ? userAssistant.sublist(userAssistant.length - 4)
        : userAssistant;
    for (final msg in tail) {
      final content = msg['content'];
      if (content is String && content.isNotEmpty) {
        recent.add(content.length > 200 ? content.substring(0, 200) : content);
      }
    }
    return recent;
  }

  // ─── Capabilities 收集 ───

  /// 从当前 session 状态收集所有可插拔能力
  ///
  /// 新增能力时只需在此方法中追加实例化即可，
  /// AgentContextBuilder.build() 无需修改。
  Future<List<AgentCapability>> _collectCapabilities() async {
    final capabilities = <AgentCapability>[];

    // 搜索能力
    final searchProviderState = _ref.read(sessionSearchProvider);
    final searchSettings = _ref.read(searchSettingsProvider).valueOrNull;
    if (searchProviderState != SearchProvider.none && searchSettings != null) {
      final searchConfig = searchSettings.getConfig(searchProviderState);
      capabilities.add(
        SearchCapability(
          provider: searchProviderState,
          apiKey: searchConfig.apiKey,
        ),
      );
    }

    // 画图子 Agent — 用户选中一张模型卡后注册 image_generate 工具。
    // 选择为空 = 关闭；选中的卡被删除时仍保留能力，直接用主模型兜底。
    final imageAgentId = _ref.read(sessionImageAgentModelIdProvider).trim();
    if (imageAgentId.isNotEmpty) {
      try {
        final cachedCards = _ref.read(modelCardsProvider).valueOrNull;
        final cards =
            cachedCards ?? await _ref.read(modelCardsDaoProvider).getAll();
        ImageModelSpec? subSpec;
        for (final card in cards) {
          if (card.id == imageAgentId) {
            subSpec = ImageModelSpec(
              id: card.id,
              name: card.name,
              baseUrl: card.baseUrl,
              apiKey: card.apiKey,
              provider: card.provider,
              modelId: card.modelId,
            );
            break;
          }
        }
        // 默认不拿主模型兜底画图：纯文本主模型（DeepSeek/Claude 等）
        // 只能返回文本，强行调用只会产生“chat/completions 未返回图片”。
        // 只有用户明确知道主模型支持图片输出时才开启这个开关。
        final allowMainFallback = _ref.read(sessionImageFallbackToMainProvider);
        final mainCard = allowMainFallback
            ? _ref.read(activeModelCardProvider)
            : null;
        final mainSpec = mainCard == null
            ? null
            : ImageModelSpec(
                id: mainCard.id,
                name: mainCard.name,
                baseUrl: mainCard.baseUrl,
                apiKey: mainCard.apiKey,
                provider: mainCard.provider,
                modelId: mainCard.model,
              );
        if (subSpec != null || mainSpec != null) {
          capabilities.add(
            ImageAgentCapability(
              subCard: subSpec,
              mainCard: mainSpec,
              workDir: _ref.read(workingDirectoryProvider),
              registry: _ref.read(sessionImageRegistryProvider),
              unavailableReason: subSpec == null ? '子画图模型已被删除或不可用' : null,
            ),
          );
        }
      } catch (e) {
        // 画图能力装配失败不应阻断整个对话，记录后跳过。
        AppLogger.instance.log('[AgentContext] 画图能力装配失败(已跳过): $e');
      }
    }

    // 未来新能力在此追加:
    // capabilities.add(SandboxCapability(...));
    // capabilities.add(RAGCapability(...));

    return capabilities;
  }
}
