import 'dart:convert';

import '../agent/agent_hook.dart';
import '../llm/llm_client.dart';
import '../logger/app_logger.dart';

/// 一个"已加载到上下文"的技能正文。
///
/// 正文一旦加载就驻留在上下文里（system prompt 的技能区 / skill_load 的工具结果），
/// 只有在**连续若干轮都没被用到**时才会被真正删除——这就把"技能可卸载"
/// 变成了确定性行为，而不是靠模型自觉。
class LoadedSkill {
  LoadedSkill({
    required this.name,
    required this.path,
    required this.body,
    required this.loadedIteration,
  }) : lastUsedIteration = loadedIteration;

  final String name;
  final String path;
  final String body;
  final int loadedIteration;

  /// 最后一次"被用到"的迭代号（本轮内容里出现了技能名或技能目录）。
  int lastUsedIteration;

  /// 已经被判定为"最近没再用"，等下一次刷新时删除。
  bool markedUnused = false;
}

/// 技能正文的生命周期管理（会话级）。
///
/// 规则（对应"先标记、压缩时删除"的思路）：
/// 1. 技能被加载（自动命中或 `toolshell_skill_load`）→ 记一条记录；
/// 2. 每一轮结束时检查：本轮内容里有没有出现技能名/技能目录
///    → 出现过 = 用到（刷新 lastUsed，清掉标记）；
///    连续 [graceIterations] 轮没出现 = 标记为待淘汰（markedUnused）；
/// 3. 下一次 LLM 请求开始前（hook 的 onBeforeLlmCall），已标记的技能被真正
///    移出上下文：system prompt 里删掉正文块，`skill_load` 的工具结果替换成占位。
///
/// 之所以挂在"下一次请求前"而不是压缩器内部：压缩是后台行为、时机不固定，
/// 而"下一轮开始前"与用户描述的"新一轮压缩开始时"等价，且确定、可测。
class SkillLifecycle {
  SkillLifecycle({
    this.maxLoaded = 4,
    this.graceIterations = 2,
    this.bodyCharLimit = 24000,
  });

  /// 同时最多保留几个技能的正文（防止一次加载一堆把上下文吃满）。
  final int maxLoaded;

  /// 连续多少轮没用到就先打标记（下一轮请求前删除）。
  final int graceIterations;

  /// 单个技能正文的字符上限（超出截断，避免一个 30k 字符的技能独占上下文）。
  final int bodyCharLimit;

  final Map<String, LoadedSkill> _loaded = <String, LoadedSkill>{};
  int _iteration = 0;

  /// 当前迭代号（每次 LLM 请求前 +1）。
  int get iteration => _iteration;

  List<LoadedSkill> get loaded => _loaded.values.toList();

  bool isLoaded(String name) => _loaded.containsKey(name);

  /// 加载技能正文；已加载则刷新记录（幂等）。
  ///
  /// 超过 [maxLoaded] 时淘汰"最久没用"的那个，保证上下文不被技能正文淹没。
  LoadedSkill load({
    required String name,
    required String path,
    required String body,
  }) {
    final existing = _loaded[name];
    if (existing != null) {
      existing.lastUsedIteration = _iteration;
      existing.markedUnused = false;
      return existing;
    }

    if (_loaded.length >= maxLoaded) {
      final victim = _loaded.values.reduce(
        (a, b) => a.lastUsedIteration <= b.lastUsedIteration ? a : b,
      );
      _loaded.remove(victim.name);
      AppLogger.instance.log('[SkillLifecycle] 超出上限 $maxLoaded，淘汰最久未用的技能: ${victim.name}');
    }

    final clipped = body.length > bodyCharLimit
        ? '${body.substring(0, bodyCharLimit)}\n…[技能正文超过 $bodyCharLimit 字符，已截断；'
              '需要后面部分用 toolshell_read 读 $path/SKILL.md]'
        : body;

    final record = LoadedSkill(
      name: name,
      path: path,
      body: clipped,
      loadedIteration: _iteration,
    );
    _loaded[name] = record;
    AppLogger.instance.log(
      '[SkillLifecycle] 加载技能正文: $name (${clipped.length} 字符, 迭代 $_iteration)',
    );
    return record;
  }

  /// 显式卸载（模型或用户要求时）。
  bool unload(String name) {
    final removed = _loaded.remove(name) != null;
    if (removed) {
      AppLogger.instance.log('[SkillLifecycle] 主动卸载技能: $name');
    }
    return removed;
  }

  /// 开始新一次 LLM 请求前调用：推进迭代号，返回"本轮该淘汰的技能"。
  List<LoadedSkill> beginIteration() {
    _iteration++;
    final evicted = _loaded.values.where((s) => s.markedUnused).toList();
    for (final skill in evicted) {
      _loaded.remove(skill.name);
    }
    if (evicted.isNotEmpty) {
      AppLogger.instance.log(
        '[SkillLifecycle] 第 $_iteration 轮前卸载未再使用的技能: '
        '${evicted.map((s) => s.name).join(", ")}',
      );
    }
    return evicted;
  }

  /// 本轮结束后调用：根据本轮内容判断哪些技能"用到了"。
  ///
  /// [usageText] 本轮 assistant 文本 + 工具调用参数 + 工具结果拼成的文本。
  /// 判定方式刻意保守：只有出现技能名或技能目录才算"用到"，
  /// 避免模型只是客套提一句就永久占着上下文。
  void endIteration(String usageText) {
    for (final skill in _loaded.values) {
      final used =
          usageText.contains(skill.name) ||
          (skill.path.isNotEmpty && usageText.contains(skill.path));
      if (used) {
        skill.lastUsedIteration = _iteration;
        skill.markedUnused = false;
      } else if (_iteration - skill.lastUsedIteration >= graceIterations) {
        skill.markedUnused = true;
        AppLogger.instance.log(
          '[SkillLifecycle] 技能 ${skill.name} 连续 ${_iteration - skill.lastUsedIteration} 轮未使用，'
          '标记为待卸载',
        );
      }
    }
  }

  /// 生成注入 system prompt 的正文块（只有 active 的技能）。
  String buildBodiesSection() {
    if (_loaded.isEmpty) return '';
    final buffer = StringBuffer();
    for (final skill in _loaded.values) {
      buffer
        ..writeln()
        ..writeln('---')
        ..writeln('# 技能: ${skill.name}（已加载，可直接执行）')
        ..writeln('> 技能目录: ${skill.path}')
        ..writeln()
        ..write(skill.body);
    }
    return buffer.toString();
  }
}

/// 把 [SkillLifecycle] 接到 agent loop 的 hook 上。
///
/// - 每次 LLM 请求前：推进迭代、真正删掉"已标记"的技能（system prompt 正文块
///   + skill_load 工具结果），然后重建 system prompt 的技能区；
/// - 每次 LLM 响应后 / 每次工具结果后：累积"本轮用到了什么"；
/// - 一轮结束时判定谁该被标记。
class SkillLifecycleHook extends AgentHook {
  SkillLifecycleHook({
    required this.lifecycle,
    required this.rebuildSection,
  });

  final SkillLifecycle lifecycle;

  /// 重建 system prompt 的技能区（索引 + 当前已加载正文）。
  final Future<String> Function() rebuildSection;

  final StringBuffer _usageBuffer = StringBuffer();

  @override
  Future<void> onBeforeLlmCall(
    List<Map<String, dynamic>> messages,
    List<Map<String, dynamic>> tools,
  ) async {
    // 上一次请求的"使用情况"先结算，再决定淘汰
    if (_usageBuffer.isNotEmpty) {
      lifecycle.endIteration(_usageBuffer.toString());
      _usageBuffer.clear();
    }

    final evicted = lifecycle.beginIteration();
    if (evicted.isEmpty) return;

    // 1) 把被淘汰技能的 skill_load 结果换成占位（正文不再占上下文）
    for (final message in messages) {
      if (message['role'] != 'tool') continue;
      final content = message['content'];
      if (content is! String || !content.contains('"skill"')) continue;
      for (final skill in evicted) {
        if (!content.contains('"${skill.name}"')) continue;
        message['content'] = jsonEncode({
          'status': 'ok',
          'skill': skill.name,
          'evicted': true,
          'note': '技能正文已从上下文卸载（连续 ${lifecycle.graceIterations} 轮未使用），'
              '需要时重新调用 toolshell_skill_load(name="${skill.name}")',
        });
        break;
      }
    }

    // 2) 重建 system prompt 的技能区（正文块里已经不含被淘汰的技能）
    if (messages.isNotEmpty && messages.first['role'] == 'system') {
      final section = await rebuildSection();
      final content = messages.first['content'];
      if (content is String) {
        // 技能区在 system prompt 末尾，直接换掉尾部即可
        final marker = content.indexOf('\n\n## 可用技能（索引）');
        messages.first['content'] = marker >= 0
            ? '${content.substring(0, marker)}$section'
            : '$content$section';
      }
    }
  }

  @override
  Future<void> onAfterLlmCall(
    String? content,
    List<ToolCall> toolCalls,
    int durationMs,
  ) async {
    if (content != null && content.isNotEmpty) {
      _usageBuffer.write(content);
    }
    for (final call in toolCalls) {
      _usageBuffer.write(call.name);
      _usageBuffer.write(jsonEncode(call.arguments));
    }
  }

  @override
  Future<String?> onAfterToolResult(String toolName, String result) async {
    // 只累计"前若干字符"：工具结果可能极大，判断关键词足够了
    _usageBuffer.write(
      result.length > 4000 ? result.substring(0, 4000) : result,
    );
    return null;
  }
}
