import 'package:flutter_test/flutter_test.dart';
import 'package:remind_ai/core/agent/transformers/compaction_hooks.dart';
import 'package:remind_ai/core/agent/transformers/compaction_policy.dart';
import 'package:remind_ai/core/agent/transformers/context_compactor.dart';
import 'package:remind_ai/core/agent/transformers/summary_budget.dart';
import 'package:remind_ai/core/llm/llm_client.dart';

/// 一旦被调用就失败——用来证明"宿主接管后不再调用 LLM"。
class _ThrowingLlm implements LlmClient {
  @override
  String get model => 'stub-model';

  @override
  int get outputTokenBudget => 12800;

  @override
  Future<ChatResponse> chat(
    List<Map<String, dynamic>> messages, {
    List<Map<String, dynamic>>? tools,
  }) async => throw StateError('不该调用 LLM');

  @override
  Stream<StreamEvent> chatStreamFull(
    List<Map<String, dynamic>> messages, {
    List<Map<String, dynamic>>? tools,
    int? maxTokensOverride,
  }) => const Stream<StreamEvent>.empty();
}

class _SummaryLlm implements LlmClient {
  _SummaryLlm(this._content);
  final String _content;

  @override
  String get model => 'stub-model';

  @override
  int get outputTokenBudget => 12800;

  @override
  Future<ChatResponse> chat(
    List<Map<String, dynamic>> messages, {
    List<Map<String, dynamic>>? tools,
  }) async => ChatResponse(content: _content, finishReason: 'stop');

  @override
  Stream<StreamEvent> chatStreamFull(
    List<Map<String, dynamic>> messages, {
    List<Map<String, dynamic>>? tools,
    int? maxTokensOverride,
  }) => const Stream<StreamEvent>.empty();
}

Map<String, dynamic> _msg(String role, String content) => {
      'role': role,
      'content': content,
    };

void main() {
  // ─────────────────────────────────────────────────────────────
  // 方案 A：意图 → 派生 → 溯源
  // ─────────────────────────────────────────────────────────────
  group('CompactionPolicy 派生', () {
    test('balanced 档位等于改造前的取值（纯增量重构）', () {
      final p = CompactionPolicy.derive(
        contextWindow: 128000,
        outputReserve: 12800,
      );
      expect(p.fidelity, FidelityLevel.balanced);
      expect(p.thresholdRatio, 0.45);
      expect(p.safetyMarginTokens, 8000);
      expect(p.keepRecentTurns, 4);
      expect(p.tailBudgetRatio, 0.25);
      expect(p.toolResultChars, 5000);
      expect(p.toolHeadChars, 400);
      expect(p.toolTailChars, 400);
      expect(p.narrativeBaseChars, 600);
      expect(p.factsEnabled, isTrue);
    });

    test('三档保真度单调递增', () {
      final compact = CompactionPolicy.derive(
        fidelity: FidelityLevel.compact,
        contextWindow: 128000,
        outputReserve: 12800,
      );
      final balanced = CompactionPolicy.derive(
        contextWindow: 128000,
        outputReserve: 12800,
      );
      final faithful = CompactionPolicy.derive(
        fidelity: FidelityLevel.faithful,
        contextWindow: 128000,
        outputReserve: 12800,
      );

      expect(compact.keepRecentTurns, lessThan(balanced.keepRecentTurns));
      expect(balanced.keepRecentTurns, lessThan(faithful.keepRecentTurns));
      expect(compact.narrativeBaseChars, lessThan(balanced.narrativeBaseChars));
      expect(balanced.narrativeBaseChars, lessThan(faithful.narrativeBaseChars));
      expect(compact.toolResultChars, lessThan(faithful.toolResultChars));
    });

    test('节奏意图只影响触发比例', () {
      final rare = CompactionPolicy.derive(
        cadence: CompactionCadence.rare,
        contextWindow: 128000,
        outputReserve: 12800,
      );
      final eager = CompactionPolicy.derive(
        cadence: CompactionCadence.eager,
        contextWindow: 128000,
        outputReserve: 12800,
      );
      expect(rare.thresholdRatio, greaterThan(eager.thresholdRatio));
      // 保真相关不受节奏影响
      expect(rare.narrativeBaseChars, eager.narrativeBaseChars);
    });

    test('trace() 为每个派生值给出可读来源', () {
      final trace = CompactionPolicy.derive(
        contextWindow: 128000,
        outputReserve: 12800,
      ).trace();
      expect(trace.keys, contains('narrativeBaseChars'));
      for (final entry in trace.entries) {
        expect(entry.value.source, isNotEmpty,
            reason: '${entry.key} 缺少来源说明');
      }
    });

    test('叙述预算随事实数增长并被夹在区间内', () {
      final p = CompactionPolicy.derive(
        contextWindow: 128000,
        outputReserve: 12800,
      );
      expect(p.narrativeBudget(0), 600);
      expect(p.narrativeBudget(4), 600 + 4 * 25);
      // 事实极多时不超过上限
      expect(p.narrativeBudget(1000), p.narrativeCeilingChars);
    });
  });

  // ─────────────────────────────────────────────────────────────
  // 方案 C：事实层（确定性抽取）
  // ─────────────────────────────────────────────────────────────
  group('SummaryBudget 事实抽取', () {
    test('抓到各类结构性事实', () {
      final facts = SummaryBudget.extractFacts([
        _msg(
          'tool',
          'ORDER_THRESHOLD 默认 4321ms；工单 INC-7741；端点 POST /v1/settle；'
          '截止日期 2026-12-15；分片键 tenant_id',
        ),
      ]);
      final values = facts.map((f) => f.value).toList();
      expect(values.any((v) => v.contains('4321ms')), isTrue);
      expect(values.any((v) => v.contains('INC-7741')), isTrue);
      expect(values.any((v) => v.contains('ORDER_THRESHOLD')), isTrue);
      expect(values.any((v) => v.contains('POST /v1/settle')), isTrue);
      expect(values.any((v) => v.contains('2026-12-15')), isTrue);
    });

    test('没有单位的裸数字也能抓到（「误设为 97」）', () {
      final facts = SummaryBudget.extractFacts([
        _msg('tool', '根因定位在 connection_pool 耗尽，最大连接数被误设为 97。'),
      ]);
      expect(facts.any((f) => f.value.contains('97')), isTrue);
    });

    test('关键要点行的分数高于同消息里的普通行（加成逐行算）', () {
      final facts = SummaryBudget.extractFacts([
        _msg(
          'tool',
          '普通噪声 req=aaa1\n普通噪声 req=bbb2\n[要点] 灰度比例确定为 13%，不得提高。',
        ),
      ]);
      expect(facts, isNotEmpty);
      // 排序后第一条应该是带 [要点] 的那条
      expect(facts.first.value.contains('13%') || facts.first.value.contains('灰度'),
          isTrue);
    });

    test('近重复噪声会被压制（同形状最多 2 条）', () {
      final buffer = StringBuffer();
      for (var i = 0; i < 30; i++) {
        buffer.writeln('req=abc$i');
      }
      final facts = SummaryBudget.extractFacts([_msg('tool', buffer.toString())]);
      final reqFacts = facts.where((f) => f.value.startsWith('req=')).toList();
      expect(reqFacts.length, lessThanOrEqualTo(2));
    });

    test('系统提示词不参与抽取', () {
      final facts = SummaryBudget.extractFacts([
        _msg('system', '你必须遵守 ORDER_THRESHOLD 的约束'),
      ]);
      expect(facts, isEmpty);
    });

    test('renderFactBlock 无事实返回 null，有事实带声明头', () {
      expect(SummaryBudget.renderFactBlock(const []), isNull);
      final block = SummaryBudget.renderFactBlock([
        const LedgerFact(kind: 'id', value: 'INC-7741', score: 5),
      ]);
      expect(block, contains('事实清单'));
      expect(block, contains('INC-7741'));
      expect(block, contains('不得改写'));
    });

    test('mergeFacts 去重并保留高分', () {
      final merged = SummaryBudget.mergeFacts(
        [const LedgerFact(kind: 'id', value: 'INC-7741', score: 5)],
        [const LedgerFact(kind: 'id', value: 'INC-7741', score: 9)],
      );
      expect(merged.length, 1);
      expect(merged.first.score, 9);
    });
  });

  // ─────────────────────────────────────────────────────────────
  // 方案 B：扩展点
  // ─────────────────────────────────────────────────────────────
  group('CompactionHooks 扩展点', () {
    test('decide 返回 false 可否决压缩', () {
      var allow = false;
      final c = ContextCompactor(
        llm: _ThrowingLlm(),
        contextWindow: 6000,
        maxOutputTokens: 1000,
        keepRecentTurns: 2,
        hooks: CompactionHooks(decide: (_) => allow),
      );
      // 内容量必须足以顶穿阈值（约 2250 tokens），否则否决与否都会返回 false
      final messages = <Map<String, dynamic>>[
        for (var i = 0; i < 8; i++) _msg('user', 'q$i ${'x' * 2000}'),
      ];
      expect(c.shouldActivate(messages), isFalse, reason: '宿主否决应阻止压缩');
      allow = true;
      expect(c.shouldActivate(messages), isTrue, reason: '放行后应正常触发');
    });

    test('summarize 完全接管后不再调用 llm', () async {
      final c = ContextCompactor(
        llm: _ThrowingLlm(), // 一旦调用就抛错
        contextWindow: 6000,
        maxOutputTokens: 1000,
        keepRecentTurns: 2,
        cacheAlignedSummary: false,
        hooks: CompactionHooks(
          summarize: (ctx, prompt) async => '宿主产出的摘要',
        ),
      );
      final result = await c.transform(_longConversation());
      expect(result[1]['content'], contains('宿主产出的摘要'));
    });

    test('rewritePrompt 能改到指令，rewriteSummary 能改到正文', () async {
      String? seenDefaultPrompt;
      final c = ContextCompactor(
        llm: _SummaryLlm('原始摘要'),
        contextWindow: 6000,
        maxOutputTokens: 1000,
        keepRecentTurns: 2,
        cacheAlignedSummary: false,
        hooks: CompactionHooks(
          rewritePrompt: (ctx, defaultPrompt) {
            seenDefaultPrompt = defaultPrompt;
            return '$defaultPrompt\n【宿主附加要求】保持中文。';
          },
          rewriteSummary: (ctx, summary) => '$summary\n[HOST-MARK]',
        ),
      );
      final result = await c.transform(_longConversation());
      // 默认指令里应该已经有事实层/叙述层分离的硬规则
      expect(seenDefaultPrompt, contains('硬规则'));
      expect(seenDefaultPrompt, contains('事实清单'));
      expect(result[1]['content'], contains('[HOST-MARK]'));
    });

    test('onEvicted 接管被淘汰消息的去向', () async {
      final captured = <List<Map<String, dynamic>>>[];
      final c = ContextCompactor(
        llm: _SummaryLlm('摘要'),
        contextWindow: 6000,
        maxOutputTokens: 1000,
        keepRecentTurns: 2,
        cacheAlignedSummary: false,
        hooks: CompactionHooks(
          onEvicted: (ctx, evicted) => captured.add(evicted),
        ),
      );
      await c.transform(_longConversation());
      expect(captured, hasLength(1));
      expect(captured.first, isNotEmpty);
    });
  });

  // ─────────────────────────────────────────────────────────────
  // 端到端：事实层 + 叙述层同时出现在重组结果里
  // ─────────────────────────────────────────────────────────────
  group('事实层与叙述层分离（600 字问题的修复）', () {
    test('重组结果同时含事实清单与摘要，且工具配对完整', () async {
      final c = ContextCompactor(
        llm: _SummaryLlm('叙述摘要正文'),
        contextWindow: 6000,
        maxOutputTokens: 1000,
        keepRecentTurns: 2,
        cacheAlignedSummary: false,
      );
      final messages = _longConversation();
      final result = await c.transform(messages);

      final summaryMessage = result[1]['content'] as String;
      expect(result[1]['role'], 'system');
      expect(summaryMessage, contains('事实清单'));
      // 事实层不占叙述预算：数值必须活下来
      expect(summaryMessage, contains('INC-7741'));
      expect(summaryMessage, contains('4321ms'));
      // 叙述层仍在
      expect(summaryMessage, contains('叙述摘要正文'));

      // 工具配对完整性不受影响
      final callIds = <String>{};
      final resultIds = <String>{};
      for (final m in result) {
        final calls = m['tool_calls'];
        if (calls is List) {
          for (final tc in calls) {
            callIds.add((tc as Map)['id'] as String);
          }
        }
        if (m['role'] == 'tool') resultIds.add(m['tool_call_id'] as String);
      }
      expect(resultIds.difference(callIds), isEmpty);
      expect(callIds.difference(resultIds), isEmpty);
    });

    test('关闭事实账本时退回纯摘要（行为可预期）', () async {
      final c = ContextCompactor(
        llm: _SummaryLlm('叙述摘要正文'),
        contextWindow: 6000,
        maxOutputTokens: 1000,
        keepRecentTurns: 2,
        cacheAlignedSummary: false,
        policyOverride: CompactionPolicy.derive(
          contextWindow: 6000,
          outputReserve: 1000,
          factsEnabled: false,
        ),
      );
      final result = await c.transform(_longConversation());
      expect(result[1]['content'], isNot(contains('事实清单')));
      expect(result[1]['content'], contains('叙述摘要正文'));
    });
  });
}

/// 一段足够长的对话：早期含一组工具调用与关键事实，尾部是多轮问答。
List<Map<String, dynamic>> _longConversation() {
  return <Map<String, dynamic>>[
    _msg('system', 'SYS'),
    {
      'role': 'assistant',
      'content': '',
      'tool_calls': [
        {
          'id': 'call_1',
          'type': 'function',
          'function': {'name': 'read_spec', 'arguments': '{}'},
        },
      ],
    },
    {
      'role': 'tool',
      'tool_call_id': 'call_1',
      'content': 'ORDER_THRESHOLD 默认 4321ms；工单 INC-7741；'
          '最大连接数被误设为 97。${'x' * 600}',
    },
    for (var i = 0; i < 8; i++) ...[
      _msg('user', '问题$i ${'y' * 200}'),
      _msg('assistant', '回答$i ${'z' * 200}'),
    ],
  ];
}
