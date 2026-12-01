/// 压缩质量度量 —— final.md §5「唯一待标定的量：ρ(x)」。
///
/// 压缩率（省了多少 token）是**成本**指标，不是质量指标。
/// 一个把整段历史换成「之前聊过一些事」的实现，压缩率能到 99%，
/// 但信息全丢了。所以必须同时量**保真度**：
///
///     ρ = 压缩后仍然存活的事实条数 / 压缩前抽到的事实条数
///
/// 事实由事实账本（`SummaryBudget.extractFacts`）抽取 —— 标识符、编号、
/// 端点、路径、带单位的数值。这些正是「丢了就再也算不出来」的那类内容。
library;

import 'summary_budget.dart';

/// 一次压缩的质量快照。
class CompactionMetrics {
  const CompactionMetrics({
    required this.tokensBefore,
    required this.tokensAfter,
    required this.factsBefore,
    required this.factsAfter,
    required this.factsSurvived,
    required this.keptMessages,
    required this.summarizedMessages,
  });

  /// 压缩前估算 token。
  final int tokensBefore;

  /// 压缩后估算 token。
  final int tokensAfter;

  /// 压缩前抽到的事实条数。
  final int factsBefore;

  /// 压缩后可抽到的事实条数。
  final int factsAfter;

  /// 压缩前的事实里，压缩后仍然存在的条数。
  final int factsSurvived;

  /// 被逐字保留（`keep`）的消息数。
  final int keptMessages;

  /// 进入摘要器的消息数。
  final int summarizedMessages;

  /// 压缩率 = 压缩后 / 压缩前。越小省得越多（0.1 = 省掉 90%）。
  double get ratio => tokensBefore == 0 ? 1 : tokensAfter / tokensBefore;

  /// 保真度 ρ。没有事实时记 1.0（无内容可丢，不算退化）。
  double get rho => factsBefore == 0 ? 1 : factsSurvived / factsBefore;

  /// 双指标同时达标才算健康：省了至少一半，且事实没怎么丢。
  bool get healthy => ratio <= 0.5 && rho >= 0.9;

  Map<String, dynamic> toJson() => <String, dynamic>{
        'tokensBefore': tokensBefore,
        'tokensAfter': tokensAfter,
        'ratio': double.parse(ratio.toStringAsFixed(4)),
        'factsBefore': factsBefore,
        'factsAfter': factsAfter,
        'factsSurvived': factsSurvived,
        'rho': double.parse(rho.toStringAsFixed(4)),
        'keptMessages': keptMessages,
        'summarizedMessages': summarizedMessages,
        'healthy': healthy,
      };

  @override
  String toString() {
    // 先算好再插值：把表达式塞进字符串既难读，也容易踩插值语法的坑
    final pct = (ratio * 100).toStringAsFixed(1);
    final r = rho.toStringAsFixed(2);
    return '压缩 $tokensBefore→$tokensAfter token (ratio=$pct%), '
        '事实 $factsSurvived/$factsBefore 存活 (ρ=$r), '
        'keep=$keptMessages 条 / 摘要=$summarizedMessages 条';
  }
}

/// 事实是否在压缩后的文本里存活。
///
/// 判定方式是**子串包含**，因为事实抽取出来的是原文片段
/// （`INC-7741`、`4321ms`、`POST /v1/chat`），摘要如果保住了就一定能找到。
bool factSurvives(String value, String haystack) {
  final needle = value.trim();
  if (needle.isEmpty) return false;
  return haystack.contains(needle);
}

/// 把消息列表拼成一段可搜索的文本。
String flattenForMatch(List<Map<String, dynamic>> messages) {
  final buf = StringBuffer();
  for (final m in messages) {
    final c = m['content'];
    if (c is String) buf.writeln(c);
    final calls = m['tool_calls'];
    if (calls is List) {
      for (final call in calls) {
        if (call is Map) {
          final fn = call['function'];
          if (fn is Map && fn['arguments'] is String) {
            buf.writeln(fn['arguments']);
          }
        }
      }
    }
  }
  return buf.toString();
}

/// 量一次压缩。
///
/// [tokenOf] 由调用方传入（压缩器内部有 `_estimateTokens`），
/// 避免这里重复实现一套分词口径 —— 两处口径不一致会让指标失真。
CompactionMetrics measureCompaction({
  required List<Map<String, dynamic>> before,
  required List<Map<String, dynamic>> after,
  required int Function(List<Map<String, dynamic>>) tokenOf,
  required List<LedgerFact> ledgerBefore,
  int keptMessages = 0,
  int summarizedMessages = 0,
}) {
  final afterText = flattenForMatch(after);
  var survived = 0;
  for (final f in ledgerBefore) {
    if (factSurvives(f.value, afterText)) survived++;
  }
  // 压缩后重新抽一遍：既用于诊断「摘要引入了新事实」，也让 ρ 的分母口径可复核
  final factsAfter = SummaryBudget.extractFacts(after).length;

  return CompactionMetrics(
    tokensBefore: tokenOf(before),
    tokensAfter: tokenOf(after),
    factsBefore: ledgerBefore.length,
    factsAfter: factsAfter,
    factsSurvived: survived,
    keptMessages: keptMessages,
    summarizedMessages: summarizedMessages,
  );
}
