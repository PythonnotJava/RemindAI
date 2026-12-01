import 'package:flutter_test/flutter_test.dart';
import 'package:remind_ai/core/agent/transformers/content_policy.dart';
import 'package:remind_ai/core/agent/transformers/context_compactor.dart';
import 'package:remind_ai/core/llm/llm_client.dart';

/// 返回固定摘要的桩：transform 的重组与保真逻辑才是被测对象。
class _SummaryLlm implements LlmClient {
  @override
  String get model => 'stub-model';

  @override
  int get outputTokenBudget => 12800;

  @override
  Future<ChatResponse> chat(
    List<Map<String, dynamic>> messages, {
    List<Map<String, dynamic>>? tools,
  }) async =>
      ChatResponse(content: 'SUMMARY_BODY', finishReason: 'stop');

  @override
  Stream<StreamEvent> chatStreamFull(
    List<Map<String, dynamic>> messages, {
    List<Map<String, dynamic>>? tools,
    int? maxTokensOverride,
  }) =>
      const Stream<StreamEvent>.empty();
}

Map<String, dynamic> _m(String role, String content) =>
    <String, dynamic>{'role': role, 'content': content};

/// 造一段足够长的对话，让中段非空。
List<Map<String, dynamic>> _longHistory({
  required Map<String, dynamic> markedKeep,
}) {
  return <Map<String, dynamic>>[
    _m('system', 'SYS_PROMPT'),
    markedKeep,
    _m('assistant', 'assistant-1'),
    _m('user', 'user-2'),
    _m('assistant', 'assistant-2'),
    _m('user', 'user-3'),
    _m('assistant', 'assistant-3'),
    _m('user', 'user-4'),
    _m('assistant', 'assistant-4'),
    _m('user', 'user-5'),
    _m('assistant', 'assistant-5'),
    _m('user', 'user-6'),
    _m('assistant', 'assistant-6'),
    _m('user', 'user-7'),
    _m('assistant', 'assistant-7'),
  ];
}

void main() {
  group('标签驱动分区', () {
    test('显式 keep 的消息逐字保留，即使它在很旧的位置', () async {
      const keepText = 'KEEP_REQ 把 ORDER_THRESHOLD 从 90 改成 95';
      final keep = withPolicy(_m('user', keepText), ContentPolicy.keep);
      // 上下文窗口取小值，让保真区只覆盖尾部几条
      final c = ContextCompactor(
        llm: _SummaryLlm(),
        contextWindow: 8000,
        modelName: 'stub-model',
        keepRecentTurns: 1,
      );

      final out = await c.transform(_longHistory(markedKeep: keep));
      final text = out.map((m) => m['content']).whereType<String>().join('\n');

      expect(text.contains(keepText), isTrue,
          reason: '显式 keep 的内容必须逐字出现在结果里');
    });

    test('标成 summarize 的旧消息被摘要取代（原文不再出现）', () async {
      final demoted = withPolicy(
        _m('user', 'DEMOTED_REQ 旧需求细节'),
        ContentPolicy.summarize,
      );
      final c = ContextCompactor(
        llm: _SummaryLlm(),
        contextWindow: 8000,
        modelName: 'stub-model',
        keepRecentTurns: 1,
      );

      final out = await c.transform(_longHistory(markedKeep: demoted));
      final text = out.map((m) => m['content']).whereType<String>().join('\n');

      // 摘要生效
      expect(text.contains('SUMMARY_BODY'), isTrue);
      // 被判 summarize 的旧内容不再逐字保留
      expect(text.contains('DEMOTED_REQ 旧需求细节'), isFalse,
          reason: '标成 summarize 的旧消息应当被摘要覆盖');
    });

    test('结果里不含任何内部键（policy 不会外泄到请求体）', () async {
      final keep = withPolicy(_m('user', 'KEEP_X'), ContentPolicy.keep);
      final c = ContextCompactor(
        llm: _SummaryLlm(),
        contextWindow: 8000,
        modelName: 'stub-model',
        keepRecentTurns: 1,
      );

      final out = await c.transform(_longHistory(markedKeep: keep));
      for (final m in out) {
        expect(m.containsKey(kPolicyKey), isFalse,
            reason: '内部键必须在返回前剥离');
      }
    });

    test('保住的 assistant.tool_calls 会带上它的 tool 结果（工具对不劈开）',
        () async {
      // 助手调用 + 工具结果都放在很旧的位置，且整对都被显式标成 keep
      final callMsg = withPolicy(
        <String, dynamic>{
          'role': 'assistant',
          'content': '',
          'tool_calls': <Map<String, dynamic>>[
            <String, dynamic>{
              'id': 'tc-keep',
              'function': <String, dynamic>{'name': 'read_file', 'arguments': '{}'},
            },
          ],
        },
        ContentPolicy.keep,
      );
      final toolMsg = withPolicy(
        <String, dynamic>{
          'role': 'tool',
          'tool_call_id': 'tc-keep',
          'content': 'TOOL_RESULT_MARK',
        },
        ContentPolicy.summarize, // 故意只保助手侧，验证闭包会把工具侧拉回来
      );

      final msgs = <Map<String, dynamic>>[
        _m('system', 'SYS_PROMPT'),
        callMsg,
        toolMsg,
        ..._longHistory(markedKeep: _m('user', 'filler')).skip(1),
      ];

      final c = ContextCompactor(
        llm: _SummaryLlm(),
        contextWindow: 8000,
        modelName: 'stub-model',
        keepRecentTurns: 1,
      );
      final out = await c.transform(msgs);

      final hasCall =
          out.any((m) => toolCallIdsOf(m).contains('tc-keep'));
      final hasResult =
          out.any((m) => m['role'] == 'tool' && m['tool_call_id'] == 'tc-keep');

      expect(hasCall, isTrue, reason: '助手侧被 keep 后应保留');
      expect(hasResult, isTrue,
          reason: '工具结果必须跟着它的 tool_calls 一起保留，否则会被当成孤立消息删掉');
      expect(hasCall == hasResult, isTrue);
    });


    test('aggregate 的工具输出即便被摘要，也要在事实块里留下结构化要点', () async {
      // 工具输出里有端点与编号 —— 这些丢了后面就再也算不出来
      final toolMsg = withPolicy(
        <String, dynamic>{
          'role': 'tool',
          'tool_call_id': 'tc-1',
          'content': 'POST /v1/orders 失败，工单 INC-9911，耗时 4321ms',
        },
        ContentPolicy.aggregate,
      );
      final callMsg = <String, dynamic>{
        'role': 'assistant',
        'content': '',
        'tool_calls': <Map<String, dynamic>>[
          <String, dynamic>{
            'id': 'tc-1',
            'function': <String, dynamic>{'name': 'http', 'arguments': '{}'},
          },
        ],
      };

      final msgs = <Map<String, dynamic>>[
        _m('system', 'SYS_PROMPT'),
        callMsg,
        toolMsg,
        for (var i = 0; i < 12; i++)
          _m(i.isEven ? 'user' : 'assistant', 'filler-$i'),
      ];

      final c = ContextCompactor(
        llm: _SummaryLlm(),
        contextWindow: 8000,
        modelName: 'stub-model',
        keepRecentTurns: 1,
      );
      final out = await c.transform(msgs);
      final text = out.map((m) => m['content']).whereType<String>().join('\n');

      // 原文被摘要掉了，但要点必须还在（事实块里）
      expect(text.contains('INC-9911'), isTrue,
          reason: 'aggregate 内容的编号必须进事实账本');
      expect(text.contains('/v1/orders'), isTrue,
          reason: '端点必须进事实账本');
    });

    test('全部标 summarize 时压缩率最低（回落到原有的摘要行为）', () async {
      final msgs = <Map<String, dynamic>>[
        _m('system', 'SYS_PROMPT'),
        for (var i = 0; i < 14; i++)
          withPolicy(
            _m(i.isEven ? 'user' : 'assistant', 'msg-$i'),
            ContentPolicy.summarize,
          ),
      ];
      final c = ContextCompactor(
        llm: _SummaryLlm(),
        contextWindow: 8000,
        modelName: 'stub-model',
        keepRecentTurns: 1,
      );
      final out = await c.transform(msgs);
      final text = out.map((m) => m['content']).whereType<String>().join('\n');
      expect(text.contains('SUMMARY_BODY'), isTrue);
      // 旧内容是逐条标记的，压缩后不应还剩很多
      final remaining = RegExp(r'msg-\d+').allMatches(text).length;
      expect(remaining, lessThan(6));
    });
  });
}
