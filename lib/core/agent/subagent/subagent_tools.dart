/// 子 Agent 相关工具的定义与可继承工具白名单。
library;

/// 子 Agent（只读模式）可以继承的工具名。
const Set<String> kSubAgentReadToolNames = {
  'toolshell_read',
  'toolshell_search',
};

/// 子 Agent（可写模式）可以继承的工具名。
///
/// 只放 Executor 直接处理、且不需要走权限中间件的工具；`toolshell_run_parallel`
/// 与所有 worktree/android 工具都不给子 Agent，避免权限链路和预算统计被打乱。
const Set<String> kSubAgentWriteToolNames = {
  'toolshell_read',
  'toolshell_write',
  'toolshell_delete',
  'toolshell_search',
  'toolshell_exec',
  'toolshell_run_python',
  'toolshell_run_js',
};

/// 子 Agent 工具的 OpenAI function 定义。
///
/// 这些工具**只给主 Agent**（子 Agent 不再派生子 Agent，避免无限套娃）。
class SubAgentTools {
  static const String spawn = 'toolshell_agent_spawn';
  static const String status = 'toolshell_agent_status';
  static const String wait = 'toolshell_agent_wait';
  static const String cancel = 'toolshell_agent_cancel';

  static const Set<String> names = {spawn, status, wait, cancel};

  static const List<Map<String, dynamic>> definitions = [
    {
      'type': 'function',
      'function': {
        'name': spawn,
        'description':
            '派生一个子 Agent 去独立完成一件具体的事，**立即返回**（不等它跑完），'
            '你接着干别的；它跑完后结果会自动作为一条系统消息出现在上下文里。'
            '适用：可以并行推进的独立调研/分析/小改造（如"读这三块代码各自总结"'
            '"查清这个报错的所有出现位置"）。不适用：必须你自己连贯决策的主线工作、'
            '几十秒就能自己做完的小事、以及需要用户确认的操作。'
            '子 Agent 用的是和你相同的模型，只读模式下只有 read/search。'
            '同时最多 3 个在跑，超出的排队；会话总量上限 12 个。',
        'parameters': {
          'type': 'object',
          'properties': {
            'title': {'type': 'string', 'description': '短标题，用于汇报与日志'},
            'instruction': {
              'type': 'string',
              'description': '给子 Agent 的完整任务说明（它看不到你的对话历史，'
                  '必须自包含：目标、范围、约束、输出格式、验收标准）',
            },
            'mode': {
              'type': 'string',
              'enum': ['read', 'write'],
              'description': 'read=只读调研（默认，安全）；write=允许改文件/执行命令，'
                  '仅在会话已授权时可用',
            },
            'max_rounds': {
              'type': 'integer',
              'description': '可选：子 Agent 的工具轮次上限（默认走预算，一般不用填）',
            },
          },
          'required': ['title', 'instruction'],
        },
      },
    },
    {
      'type': 'function',
      'function': {
        'name': status,
        'description':
            '查看子 Agent 状态。不传 id 列出全部（排队/运行/完成/失败），'
            '传 id 看单个（含完成时的正文）。',
        'parameters': {
          'type': 'object',
          'properties': {
            'id': {'type': 'string', 'description': '子 Agent 任务 id（sa-1 这种）'},
            'include_result': {
              'type': 'boolean',
              'description': '是否包含已完成任务的正文（默认 false，只看状态）',
            },
          },
        },
      },
    },
    {
      'type': 'function',
      'function': {
        'name': wait,
        'description':
            '等某个子 Agent 结束（会阻塞你直到它完成或超时）。'
            '只有当你**现在就必须要它**的结果才能继续时才用；否则应该继续干活，'
            '等它的完成消息自动进来。',
        'parameters': {
          'type': 'object',
          'properties': {
            'id': {'type': 'string', 'description': '子 Agent 任务 id'},
            'timeout_seconds': {
              'type': 'integer',
              'description': '最长等待秒数（默认 180，最大 600）',
            },
          },
          'required': ['id'],
        },
      },
    },
    {
      'type': 'function',
      'function': {
        'name': cancel,
        'description': '取消一个子 Agent（排队中的立即移除；运行中的请求取消，结果丢弃）。',
        'parameters': {
          'type': 'object',
          'properties': {
            'id': {'type': 'string', 'description': '子 Agent 任务 id'},
          },
          'required': ['id'],
        },
      },
    },
  ];

  /// 按模式从父 Agent 的工具列表里挑出可继承的定义。
  static List<Map<String, dynamic>> inheritFrom(
    List<Map<String, dynamic>> parentTools, {
    required bool write,
  }) {
    final allowed = write ? kSubAgentWriteToolNames : kSubAgentReadToolNames;
    final picked = <Map<String, dynamic>>[];
    for (final tool in parentTools) {
      final fn = tool['function'];
      if (fn is! Map) continue;
      final name = fn['name'];
      if (name is String && allowed.contains(name)) picked.add(tool);
    }
    return picked;
  }
}
