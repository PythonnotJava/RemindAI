/// 摘要预算：把「字数预算」换成「信息预算」。
///
/// 背景：原来的 prompt 只有一句 `总长不超过 600 字`。这是**单层软约束**——
/// 模型面对 3000 字历史时只能自己决定删什么，往往会先删掉"看起来啰嗦"的
/// 数字和 ID，而那恰恰是最不能删的。
///
/// 三层改造：
/// 1. **事实层**（本文件）：确定性抽取数字/标识符/ID/日期/端点/路径/决策句，
///    **不占用叙述预算**，并且 prompt 里明令不得改写或删除。
/// 2. **叙述层**：字数预算改为弹性区间（事实多则放宽），见
///    [CompactionPolicy.narrativeBudget]。
/// 3. **超限淘汰**：账本超字符上限时按**分数**淘汰，不是按插入顺序截断。
///
/// ⚠️ 两个已验证的坑（移植自 tinymouse 的实测结论，别踩第二次）：
/// - 加成必须**逐行**算。按整条消息算的话，一条 200 行日志里只有末行是真信息，
///   却会让 200 行噪声全部拿到高分、把真事实挤出预算（实测 48 条噪声 vs 7 条真事实）。
/// - **没有单位的裸数字**要单独抽（「最大连接数被误设为 97」）。只抓「数字+单位」
///   会漏掉这类关键数值。
library;

import 'compaction_policy.dart';

/// 一条事实。`score` 用于超限时的淘汰排序。
class LedgerFact {
  const LedgerFact({
    required this.kind,
    required this.value,
    required this.score,
  });

  final String kind;
  final String value;
  final int score;

  @override
  String toString() => '[$kind] $value';
}

/// 事实抽取与渲染。
class SummaryBudget {
  SummaryBudget._();

  /// 各类事实的基础权重：标识符/ID/端点/决策句比泛化数值更值钱。
  static const Map<String, int> _kindWeight = {
    'id': 5,
    'identifier': 4,
    'endpoint': 4,
    'decision': 4,
    'path': 3,
    'date': 3,
    'kv': 2,
    'metric': 2,
    'number': 3,
  };

  /// 抽取规则（全部确定性，零模型调用）。
  static final Map<String, RegExp> _patterns = {
    // 带单位的数值：4321ms / 13% / 180 ms
    'metric': RegExp(r'\b\d+(?:\.\d+)?\s?(?:ms|s|sec|秒|%|KB|MB|GB|TB|tokens?|rps|qps|行)\b',
        caseSensitive: false),
    // 全大写标识符：ORDER_THRESHOLD
    'identifier': RegExp(r'\b[A-Z][A-Z0-9]*_[A-Z0-9_]+\b'),
    // 工单/事故编号：INC-7741 / T-1001
    'id': RegExp(r'\b[A-Z]{2,}-\d+\b'),
    // 日期
    'date': RegExp(r'\b\d{4}-\d{2}-\d{2}\b'),
    // HTTP 端点
    'endpoint': RegExp(r'\b(?:GET|POST|PUT|PATCH|DELETE)\s+/[\w/:{}.-]+'),
    // 文件路径
    'path': RegExp(r'(?:[A-Za-z]:\\|/)[\w\-./\\]{3,}'),
    // 配置键 = 值
    'kv': RegExp(r'\b[a-z][a-z0-9_]{2,}\s*=\s*[\w./:-]{2,}', caseSensitive: false),
    // 无单位的裸数字赋值：「最大连接数被误设为 97」
    'number': RegExp(r'(?:设为|改为|调整为|定为|等于)\s*(\d{1,7})(?![.\d%])'),
  };

  /// 决策/约束句的判定词。
  ///
  /// ⚠️ 只保留**明确的决策动词**。早期版本把「回滚 / 阈值」这类高频名词也放进来，
  /// 结果噪声语料里每行都命中，账本被灌满垃圾、真事实被挤出预算。
  static final RegExp _decisionHint = RegExp(
    r'(确定为|选定为|决定(?:采用|使用|以)|必须是|必须保留|必须|不得|不允许|禁止|截止日期|根因是)',
  );

  /// 关键要点行的标记（摘要文本里带这类标记的行权重更高）。
  static const List<String> _keyPointMarkers = ['要点', '【要点】', '注意：', 'IMPORTANT'];

  /// 把数字抹平成「形状」，用于识别近重复的填充句。
  static String _shapeOf(String value) {
    return value.replaceAll(RegExp(r'\d+'), '#').replaceAll(RegExp(r'\s+'), ' ').trim();
  }

  /// 从一段消息里抽取候选事实（已去重、已做近重复压制、已按分数排序）。
  ///
  /// @param messages 待抽取的消息列表
  /// @param maxFacts 最多保留条数
  /// @param maxChars 事实值的总字符上限（超出按分数淘汰）
  static List<LedgerFact> extractFacts(
    List<Map<String, dynamic>> messages, {
    int maxFacts = 48,
    int maxChars = 1200,
  }) {
    final seenValues = <String>{};
    final shapeCount = <String, int>{};
    final facts = <LedgerFact>[];

    for (final message in messages) {
      final role = message['role']?.toString() ?? '';
      if (role == 'system') continue; // 系统提示词不参与抽取（另有保护）
      final text = _textOf(message);
      if (text.isEmpty) continue;

      final userish = role == 'user' ? 2 : 0;

      for (final line in text.split(RegExp(r'\r?\n'))) {
        final trimmed = line.trim();
        if (trimmed.isEmpty) continue;
        // 加成逐行算：只有这一行本身带标记才加权
        final keyPoint = _keyPointMarkers.any(trimmed.contains) ? 3 : 0;

        for (final entry in _patterns.entries) {
          final kind = entry.key;
          for (final match in entry.value.allMatches(trimmed)) {
            final value = match.group(0)?.trim() ?? '';
            if (value.isEmpty) continue;
            _offer(
              facts: facts,
              seenValues: seenValues,
              shapeCount: shapeCount,
              kind: kind,
              value: value,
              boost: userish + keyPoint,
            );
          }
        }

        if (trimmed.length >= 8 &&
            trimmed.length <= 160 &&
            _decisionHint.hasMatch(trimmed)) {
          _offer(
            facts: facts,
            seenValues: seenValues,
            shapeCount: shapeCount,
            kind: 'decision',
            value: trimmed,
            boost: userish + keyPoint + (trimmed.length <= 60 ? 1 : 0),
          );
        }
      }
    }

    facts.sort((a, b) => b.score.compareTo(a.score));

    // 条数与字符双上限：都按分数淘汰，不按插入顺序
    final kept = <LedgerFact>[];
    var chars = 0;
    for (final fact in facts) {
      if (kept.length >= maxFacts) break;
      final cost = fact.value.length + 8; // 加 `- [kind] ` 的开销
      if (chars + cost > maxChars && kept.isNotEmpty) continue;
      kept.add(fact);
      chars += cost;
    }
    return kept;
  }

  static void _offer({
    required List<LedgerFact> facts,
    required Set<String> seenValues,
    required Map<String, int> shapeCount,
    required String kind,
    required String value,
    required int boost,
  }) {
    if (seenValues.contains(value)) return;
    // 近重复压制：同一「形状」最多保留 2 条（噪声语料里同句式会重复几十次）
    final shape = '$kind:${_shapeOf(value)}';
    final count = shapeCount[shape] ?? 0;
    if (count >= 2) return;
    shapeCount[shape] = count + 1;
    seenValues.add(value);
    facts.add(LedgerFact(
      kind: kind,
      value: value,
      score: (_kindWeight[kind] ?? 1) + boost,
    ));
  }

  /// 把事实清单渲染成可注入 prompt 的文本块。无事实时返回 null。
  static String? renderFactBlock(List<LedgerFact> facts, {int maxChars = 1200}) {
    if (facts.isEmpty) return null;
    final buffer = StringBuffer();
    buffer.writeln('【事实清单】（系统确定性抽取 · 权威 · 不得改写、合并或删除任何一条）');
    var used = 0;
    var emitted = 0;
    for (final fact in facts) {
      final line = '- ${fact.value}';
      if (used + line.length > maxChars && emitted > 0) break;
      buffer.writeln(line);
      used += line.length + 1;
      emitted++;
    }
    if (emitted == 0) return null;
    return buffer.toString().trimRight();
  }

  /// 合并新抽取的事实进已有账本（去重 + 保持分数排序 + 双上限）。
  static List<LedgerFact> mergeFacts(
    List<LedgerFact> existing,
    List<LedgerFact> incoming, {
    int maxFacts = 48,
    int maxChars = 1200,
  }) {
    final byValue = <String, LedgerFact>{};
    for (final fact in [...existing, ...incoming]) {
      final prev = byValue[fact.value];
      if (prev == null || fact.score > prev.score) byValue[fact.value] = fact;
    }
    final merged = byValue.values.toList()
      ..sort((a, b) => b.score.compareTo(a.score));
    final kept = <LedgerFact>[];
    var chars = 0;
    for (final fact in merged) {
      if (kept.length >= maxFacts) break;
      final cost = fact.value.length + 8;
      if (chars + cost > maxChars && kept.isNotEmpty) continue;
      kept.add(fact);
      chars += cost;
    }
    return kept;
  }

  /// 叙述层字数预算（转调 policy，便于集中一处）。
  static int narrativeBudget(CompactionPolicy policy, int factCount) {
    return policy.narrativeBudget(factCount);
  }

  static String _textOf(Map<String, dynamic> message) {
    final content = message['content'];
    if (content is String) return content;
    if (content is List) {
      final parts = <String>[];
      for (final part in content) {
        if (part is Map && part['type'] == 'text') {
          parts.add(part['text']?.toString() ?? '');
        }
      }
      return parts.join('\n');
    }
    return '';
  }
}
