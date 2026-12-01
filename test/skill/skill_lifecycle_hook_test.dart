import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:remind_ai/core/llm/llm_client.dart';
import 'package:remind_ai/core/skill/skill_lifecycle.dart';

/// 验证 hook 的两处"外科手术"：
/// 1. 被淘汰技能的正文从 system prompt 的技能区里消失（其余前缀保留）；
/// 2. 之前 skill_load 的工具结果被换成占位，不再占上下文。
void main() {
  List<Map<String, dynamic>> buildMessages() => [
    {
      'role': 'system',
      'content':
          'STABLE_PREFIX\n\n## 可用技能（索引）\n- `pdf`：PDF 处理\n\n'
          '# 技能: pdf（已加载，可直接执行）\n> 技能目录: /s/pdf\n\nPDF_BODY',
    },
    {'role': 'user', 'content': '帮我把这个 pdf 拆分'},
    {
      'role': 'tool',
      'tool_call_id': 'call-1',
      'content': jsonEncode({
        'status': 'ok',
        'skill': 'pdf',
        'name': 'pdf',
        'content': 'PDF_BODY',
      }),
    },
    {'role': 'assistant', 'content': '拆好了'},
  ];

  test('连续未使用 → 下一轮请求前把正文和工具结果都摘掉', () async {
    final lifecycle = SkillLifecycle(graceIterations: 1);
    var rebuildCalls = 0;

    final hook = SkillLifecycleHook(
      lifecycle: lifecycle,
      rebuildSection: () async {
        rebuildCalls++;
        return '\n\n## 可用技能（索引）\n- `pdf`：PDF 处理';
      },
    );

    final messages = buildMessages();

    // 第 1 轮：加载 pdf
    await hook.onBeforeLlmCall(messages, const []);
    lifecycle.load(name: 'pdf', path: '/s/pdf', body: 'PDF_BODY');
    await hook.onAfterLlmCall('正在处理 pdf', const <ToolCall>[], 10);

    // 第 2 轮：上一轮用到了 → 不标记、不删除
    await hook.onBeforeLlmCall(messages, const []);
    expect(lifecycle.isLoaded('pdf'), isTrue);
    var system = messages.first['content'] as String;
    expect(system, contains('PDF_BODY'), reason: '还在用，正文应保留');

    // 第 2 轮：没再用到
    await hook.onAfterLlmCall('跟技能无关的一句话', const <ToolCall>[], 10);

    // 第 3 轮：触发标记 + 卸载
    await hook.onBeforeLlmCall(messages, const []);

    expect(lifecycle.isLoaded('pdf'), isFalse);
    expect(rebuildCalls, greaterThan(0), reason: '应重建技能区');

    system = messages.first['content'] as String;
    expect(system, startsWith('STABLE_PREFIX'), reason: '稳定前缀不能丢');
    expect(system, contains('## 可用技能（索引）'));
    expect(system, isNot(contains('PDF_BODY')), reason: '正文必须消失');

    final toolMessage = messages.firstWhere((m) => m['role'] == 'tool');
    final toolContent = jsonDecode(toolMessage['content'] as String)
        as Map<String, dynamic>;
    expect(toolContent['evicted'], isTrue);
    expect('${toolContent['note']}', contains('toolshell_skill_load'));
    expect('${toolContent['content']}', isNot(contains('PDF_BODY')));
  });

  test('持续使用则不重建也不删除', () async {
    final lifecycle = SkillLifecycle(graceIterations: 2);
    var rebuildCalls = 0;
    final hook = SkillLifecycleHook(
      lifecycle: lifecycle,
      rebuildSection: () async {
        rebuildCalls++;
        return '';
      },
    );
    final messages = buildMessages();

    await hook.onBeforeLlmCall(messages, const []);
    lifecycle.load(name: 'pdf', path: '/s/pdf', body: 'PDF_BODY');

    for (var i = 0; i < 4; i++) {
      await hook.onAfterLlmCall('继续处理 pdf 的第 $i 节', const <ToolCall>[], 5);
      await hook.onBeforeLlmCall(messages, const []);
    }

    expect(lifecycle.isLoaded('pdf'), isTrue);
    expect(rebuildCalls, 0);
    expect(messages.first['content'], contains('PDF_BODY'));
  });
}
