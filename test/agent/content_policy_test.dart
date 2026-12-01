import 'package:flutter_test/flutter_test.dart';
import 'package:remind_ai/core/agent/transformers/content_policy.dart';

Map<String, dynamic> _m(
  String role,
  String content, {
  List<Map<String, dynamic>>? toolCalls,
  String? toolCallId,
}) =>
    <String, dynamic>{
      'role': role,
      'content': content,
      'tool_calls': ?toolCalls,
      'tool_call_id': ?toolCallId,
    };

void main() {
  group('标签推断（确定性、零模型调用）', () {
    test('system 与 user 一律 keep —— 意图不可改写', () {
      expect(inferPolicy(_m('system', '你是助手')), ContentPolicy.keep);
      expect(inferPolicy(_m('user', '把 build 目录删了')), ContentPolicy.keep);
    });

    test('大工具输出 → aggregate（必须保留结构化要点）', () {
      final big = 'x' * (kAggregateThresholdChars + 1);
      expect(inferPolicy(_m('tool', big)), ContentPolicy.aggregate);
    });

    test('小工具输出 → summarize', () {
      expect(inferPolicy(_m('tool', 'ok')), ContentPolicy.summarize);
    });

    test('助手消息 → summarize（历史结论由摘要承载）', () {
      expect(inferPolicy(_m('assistant', '已完成')), ContentPolicy.summarize);
    });
  });

  group('显式标签优先于推断', () {
    test('把 user 显式标成 summarize 后不再是 keep', () {
      final msg = withPolicy(_m('user', '很长的一段需求'), ContentPolicy.summarize);
      expect(explicitPolicyOf(msg), ContentPolicy.summarize);
      expect(policyOf(msg), ContentPolicy.summarize);
    });

    test('未知标签名回落为推断结果，不抛异常', () {
      final msg = <String, dynamic>{'role': 'tool', 'content': 'ok', kPolicyKey: 'locate'};
      expect(explicitPolicyOf(msg), isNull);
      expect(policyOf(msg), ContentPolicy.summarize);
    });

    test('标签不是字符串时同样回落', () {
      final msg = <String, dynamic>{'role': 'user', 'content': 'x', kPolicyKey: 42};
      expect(policyOf(msg), ContentPolicy.keep);
    });
  });

  group('内部键剥离（发上游前必须做）', () {
    test('policy 被去掉，业务字段保留', () {
      final cleaned = stripInternalKeysOf(<String, dynamic>{
        'role': 'user',
        'content': 'hi',
        kPolicyKey: 'keep',
        '_origin': 'skill',
        'name': 'bob',
      });
      expect(cleaned.containsKey(kPolicyKey), isFalse);
      expect(cleaned.containsKey('_origin'), isFalse);
      expect(cleaned['role'], 'user');
      expect(cleaned['content'], 'hi');
      expect(cleaned['name'], 'bob');
    });

    test('列表版本逐条剥离，且不改动原对象', () {
      final input = <Map<String, dynamic>>[
        <String, dynamic>{'role': 'user', 'content': 'a', kPolicyKey: 'keep'},
        <String, dynamic>{'role': 'tool', 'content': 'b', '_pinned': true},
      ];
      final out = stripInternalKeys(input);
      expect(out.every((m) => !m.containsKey(kPolicyKey)), isTrue);
      expect(out.every((m) => !m.containsKey('_pinned')), isTrue);
      // 原列表仍带标签：剥离是「产出新列表」，不是原地抹掉
      expect(input.first.containsKey(kPolicyKey), isTrue);
    });
  });

  group('工具调用 id 提取（工具对闭包用）', () {
    test('取到所有 id', () {
      final msg = _m('assistant', '', toolCalls: <Map<String, dynamic>>[
        <String, dynamic>{
          'id': 'c1',
          'function': <String, dynamic>{'name': 'f', 'arguments': '{}'},
        },
        <String, dynamic>{
          'id': 'c2',
          'function': <String, dynamic>{'name': 'g', 'arguments': '{}'},
        },
      ]);
      expect(toolCallIdsOf(msg), <String>['c1', 'c2']);
    });

    test('没有 tool_calls 时返回空', () {
      expect(toolCallIdsOf(_m('user', 'hi')), isEmpty);
    });

    test('id 不是字符串时跳过', () {
      final msg = _m('assistant', '', toolCalls: <Map<String, dynamic>>[
        <String, dynamic>{'id': 7},
        <String, dynamic>{'id': ''},
      ]);
      expect(toolCallIdsOf(msg), isEmpty);
    });
  });
}
