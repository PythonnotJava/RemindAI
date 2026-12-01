import 'dart:async';
import 'dart:collection';

import '../../logger/app_logger.dart';
import 'subagent_task.dart';

/// 子 Agent 运行结果。
class SubAgentRunResult {
  const SubAgentRunResult({
    required this.content,
    this.toolCalls = 0,
    this.tokens = 0,
  });

  final String content;
  final int toolCalls;
  final int tokens;
}

/// 真正执行子 Agent 的回调（由 agent_context 注入：独立的 LlmClient +
/// 只读或可写 Executor + 全新 AgentLoop）。
typedef SubAgentRunner = Future<SubAgentRunResult> Function(SubAgentTask task);

/// 子 Agent 池：主 Agent 派生任务、立即返回、后台并行跑。
///
/// 设计要点：
/// - **非阻塞**：`spawn` 只入队/启动，立刻返回任务快照，主 Agent 继续干活；
/// - **并发有界**：[maxConcurrent] 控制同时跑几个，超出的排队（避免一次派生
///   十几个把上游打爆）；
/// - **总量有界**：[maxTotalPerConversation] 防止一个会话无限派生；
/// - **完成回灌**：[onFinished] 在任务结束时回调，agent_context 用它把结果
///   作为一条 system 消息投进主上下文（主 Agent 下一轮就能看到）；
/// - **可测**：真正的执行体是注入的 [SubAgentRunner]，单测不需要 LLM。
class SubAgentPool {
  SubAgentPool({
    required this.runner,
    this.maxConcurrent = 3,
    this.maxTotalPerConversation = 12,
    this.onFinished,
  });

  final SubAgentRunner runner;
  final int maxConcurrent;
  final int maxTotalPerConversation;
  final void Function(SubAgentTask task)? onFinished;

  final LinkedHashMap<String, SubAgentTask> _tasks = LinkedHashMap();
  final Queue<SubAgentTask> _queue = Queue();
  int _seq = 0;
  int _active = 0;
  bool _disposed = false;

  List<SubAgentTask> get tasks => _tasks.values.toList(growable: false);

  int get activeCount => _active;

  int get queuedCount => _queue.length;

  SubAgentTask? find(String id) => _tasks[id];

  /// 是否还能再派生（总量未到上限）。
  bool get canSpawn => _tasks.length < maxTotalPerConversation && !_disposed;

  /// 派生一个子 Agent：立即返回，不等它跑完。
  ///
  /// 返回 null 表示已达总量上限（调用方应把原因告诉模型）。
  SubAgentTask? spawn({
    required String title,
    required String instruction,
    SubAgentMode mode = SubAgentMode.read,
    int? maxRounds,
  }) {
    if (!canSpawn) {
      AppLogger.instance.log(
        '[SubAgent] 拒绝派生：本会话已达上限 $maxTotalPerConversation 个',
      );
      return null;
    }
    final id = 'sa-${++_seq}';
    final task = SubAgentTask(
      id: id,
      title: title.trim().isEmpty ? '子任务 $id' : title.trim(),
      instruction: instruction.trim(),
      mode: mode,
      maxRounds: maxRounds,
    );
    _tasks[id] = task;
    _queue.add(task);
    AppLogger.instance.log(
      '[SubAgent] 派生 $id「${task.title}」(mode=${mode.name})，'
      '排队 ${_queue.length}，运行 $_active/$maxConcurrent',
    );
    _pump();
    return task;
  }

  /// 等待某个任务结束（主 Agent 真的需要结果时才调用）。
  ///
  /// 超时返回当前快照（可能仍是 running），不会抛异常。
  Future<SubAgentTask> wait(String id, {Duration timeout = const Duration(minutes: 5)}) async {
    final task = _tasks[id];
    if (task == null) {
      throw ArgumentError('没有这个子 Agent 任务: $id');
    }
    if (task.isTerminal) return task;
    final completer = Completer<void>();
    void check() {
      if (task.isTerminal && !completer.isCompleted) completer.complete();
    }

    _waiters[id] = [...(_waiters[id] ?? const []), check];
    final timer = Timer(timeout, () {
      if (!completer.isCompleted) completer.complete();
    });
    try {
      await completer.future;
    } finally {
      timer.cancel();
      _waiters[id]?.remove(check);
    }
    return task;
  }

  /// 取消任务：排队中的直接移除；运行中的标记 cancelled（结果会被丢弃）。
  bool cancel(String id) {
    final task = _tasks[id];
    if (task == null) return false;
    if (task.isTerminal) return false;
    if (task.status == SubAgentStatus.queued) {
      _queue.remove(task);
      task
        ..status = SubAgentStatus.cancelled
        ..finishedAt = DateTime.now();
      _notify(task);
      return true;
    }
    task.status = SubAgentStatus.cancelled;
    AppLogger.instance.log('[SubAgent] 已请求取消运行中的 $id（结果将被丢弃）');
    return true;
  }

  /// 会话结束时清理：排队任务全部取消并通知。
  void dispose() {
    _disposed = true;
    for (final task in _queue.toList()) {
      task
        ..status = SubAgentStatus.cancelled
        ..finishedAt = DateTime.now();
      _notify(task);
    }
    _queue.clear();
  }

  // ─── 内部调度 ───────────────────────────────────────────────

  final Map<String, List<void Function()>> _waiters = {};

  void _pump() {
    while (!_disposed && _active < maxConcurrent && _queue.isNotEmpty) {
      final task = _queue.removeFirst();
      _active++;
      unawaited(_run(task));
    }
  }

  Future<void> _run(SubAgentTask task) async {
    task
      ..status = SubAgentStatus.running
      ..startedAt = DateTime.now();
    try {
      final result = await runner(task);
      if (task.status == SubAgentStatus.cancelled) {
        task.finishedAt = DateTime.now();
        return;
      }
      task
        ..status = SubAgentStatus.done
        ..result = result.content
        ..toolCalls = result.toolCalls
        ..tokens = result.tokens
        ..finishedAt = DateTime.now();
    } catch (e) {
      if (task.status == SubAgentStatus.cancelled) {
        task.finishedAt = DateTime.now();
        return;
      }
      task
        ..status = SubAgentStatus.failed
        ..error = e.toString()
        ..finishedAt = DateTime.now();
      AppLogger.instance.log('[SubAgent] ${task.id} 失败: $e');
    } finally {
      _active = _active > 0 ? _active - 1 : 0;
      _notify(task);
      _pump();
    }
  }

  void _notify(SubAgentTask task) {
    for (final waiter in List<void Function()>.from(_waiters[task.id] ?? const [])) {
      try {
        waiter();
      } catch (_) {}
    }
    try {
      onFinished?.call(task);
    } catch (e) {
      AppLogger.instance.log('[SubAgent] onFinished 回调异常(忽略): $e');
    }
  }
}
