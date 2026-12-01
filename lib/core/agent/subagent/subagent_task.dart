/// 子 Agent 任务模型（主 Agent 派生、并行、非阻塞）。
library;

/// 子 Agent 的能力模式。
enum SubAgentMode {
  /// 只读：只能 read / search，绝不会改文件、不弹权限窗。
  read,

  /// 可写：能 write / delete / exec / python / js。仅在会话已授权（auto 模式
  /// 或用户点过"本会话始终允许"）时允许，否则 spawn 直接拒绝。
  write,
}

/// 任务状态机：queued → running → done/failed/cancelled。
enum SubAgentStatus { queued, running, done, failed, cancelled }

/// 一个被派生的子 Agent 任务。
///
/// 生命周期由 [SubAgentPool] 驱动；本类只承载数据，方便直接序列化给模型
/// （`toolshell_agent_status` 的返回）和写日志。
class SubAgentTask {
  SubAgentTask({
    required this.id,
    required this.title,
    required this.instruction,
    required this.mode,
    this.maxRounds,
  });

  final String id;
  final String title;
  final String instruction;
  final SubAgentMode mode;

  /// 可选：覆盖子 Agent 的 tool_call 轮次上限（默认走预算）。
  final int? maxRounds;

  SubAgentStatus status = SubAgentStatus.queued;

  /// 最终回复文本（done 时有值）。
  String? result;

  /// 失败原因（failed 时有值）。
  String? error;

  DateTime? startedAt;
  DateTime? finishedAt;

  /// 子 Agent 实际用掉的工具调用次数（用于给主 Agent 汇报成本）。
  int toolCalls = 0;

  /// 子 Agent 估算消耗的 token（主聊天窗口的计数覆盖不到它）。
  int tokens = 0;

  bool get isTerminal =>
      status == SubAgentStatus.done ||
      status == SubAgentStatus.failed ||
      status == SubAgentStatus.cancelled;

  Duration? get duration => startedAt == null
      ? null
      : (finishedAt ?? DateTime.now()).difference(startedAt!);

  /// 给模型看的简要状态（不含正文，避免把结果重复塞两遍）。
  Map<String, dynamic> toJson({bool includeResult = false}) => {
    'id': id,
    'title': title,
    'mode': mode.name,
    'status': status.name,
    if (duration != null) 'elapsed_seconds': duration!.inSeconds,
    if (toolCalls > 0) 'tool_calls': toolCalls,
    if (error != null) 'error': error,
    if (result != null && includeResult) 'result': result,
    if (result != null && !includeResult)
      'result_chars': result!.length,
  };

  @override
  String toString() => 'SubAgentTask($id, $title, ${status.name})';
}
