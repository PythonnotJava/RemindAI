import 'package:flutter_test/flutter_test.dart';
import 'package:remind_ai/core/agent/transformers/compaction_metrics.dart';
import 'package:remind_ai/core/agent/transformers/summary_budget.dart';

Map<String, dynamic> _m(String role, String content) =>
    <String, dynamic>{'role': role, 'content': content};

void main() {
  group('ρ 的基本口径', () {
    test('ratio = 压缩后 / 压缩前', () {
      const m = CompactionMetrics(
        tokensBefore: 1000,
        tokensAfter: 100,
        factsBefore: 10,
        factsAfter: 1,
        factsSurvived: 9,
        keptMessages: 2,
        summarizedMessages: 8,
      );
      expect(m.ratio, closeTo(0.1, 1e-9));
      expect(m.rho, closeTo(0.9, 1e-9));
    });

    test('没有事实时 ρ 记 1.0（无内容可丢，不算退化）', () {
      const m = CompactionMetrics(
        tokensBefore: 100,
        tokensAfter: 10,
        factsBefore: 0,
        factsAfter: 0,
        factsSurvived: 0,
        keptMessages: 0,
        summarizedMessages: 3,
      );
      expect(m.rho, 1.0);
    });

    test('压缩前为 0 时 ratio 记 1，不产生除零', () {
      const m = CompactionMetrics(
        tokensBefore: 0,
        tokensAfter: 0,
        factsBefore: 0,
        factsAfter: 0,
        factsSurvived: 0,
        keptMessages: 0,
        summarizedMessages: 0,
      );
      expect(m.ratio, 1.0);
    });

    test('healthy 要求「省了至少一半」且「事实几乎没丢」', () {
      const good = CompactionMetrics(
        tokensBefore: 1000,
        tokensAfter: 400,
        factsBefore: 10,
        factsAfter: 1,
        factsSurvived: 10,
        keptMessages: 1,
        summarizedMessages: 5,
      );
      expect(good.healthy, isTrue);

      // 省得多但事实丢了一半 ⇒ 不健康
      const lossy = CompactionMetrics(
        tokensBefore: 1000,
        tokensAfter: 100,
        factsBefore: 10,
        factsAfter: 1,
        factsSurvived: 5,
        keptMessages: 0,
        summarizedMessages: 9,
      );
      expect(lossy.healthy, isFalse);

      // 保真但没省 ⇒ 也不算健康（压缩白做）
      const useless = CompactionMetrics(
        tokensBefore: 1000,
        tokensAfter: 900,
        factsBefore: 10,
        factsAfter: 9,
        factsSurvived: 10,
        keptMessages: 5,
        summarizedMessages: 1,
      );
      expect(useless.healthy, isFalse);
    });
  });

  group('factSurvives', () {
    test('子串包含即存活', () {
      expect(factSurvives('INC-7741', '事故 INC-7741 已关闭'), isTrue);
    });

    test('被改写就判死', () {
      expect(factSurvives('INC-7741', '事故编号已关闭'), isFalse);
    });

    test('空白值不算存活（避免空串恒真）', () {
      expect(factSurvives('   ', '任意文本'), isFalse);
    });
  });

  group('measureCompaction', () {
    /// 假分词：按字符数 / 4，够用且可预测。
    int tokens(List<Map<String, dynamic>> msgs) {
      var n = 0;
      for (final m in msgs) {
        final c = m['content'];
        if (c is String) n += (c.length / 4).ceil();
      }
      return n;
    }

    test('保留原文 ⇒ ρ 高；摘要改写 ⇒ ρ 掉下来', () {
      final before = <Map<String, dynamic>>[
        _m('user', '服务器 ORDER_THRESHOLD=90 报警，工单 INC-7741'),
        _m('assistant', '收到'),
        _m('tool', 'GET /v1/metrics 返回 4321ms'),
      ];
      final ledger = SummaryBudget.extractFacts(before);
      expect(ledger, isNotEmpty);

      // 完全保留
      final keptAll = measureCompaction(
        before: before,
        after: before,
        tokenOf: tokens,
        ledgerBefore: ledger,
        keptMessages: before.length,
      );
      expect(keptAll.rho, 1.0);

      // 只剩摘要，事实全丢
      final summarized = measureCompaction(
        before: before,
        after: <Map<String, dynamic>>[_m('system', '用户报了一个服务问题')],
        tokenOf: tokens,
        ledgerBefore: ledger,
        summarizedMessages: before.length,
      );
      expect(summarized.rho, lessThan(1.0));
      expect(summarized.ratio, lessThan(1.0));
    });

    test('压完更省 token ⇒ ratio < 1', () {
      final before = <Map<String, dynamic>>[
        _m('user', 'x' * 400),
        _m('assistant', 'y' * 400),
      ];
      final after = <Map<String, dynamic>>[_m('system', 'z' * 40)];
      final m = measureCompaction(
        before: before,
        after: after,
        tokenOf: tokens,
        ledgerBefore: const <LedgerFact>[],
      );
      expect(m.ratio, lessThan(0.5));
    });
  });
}
