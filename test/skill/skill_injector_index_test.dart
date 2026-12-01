import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:path/path.dart' as p;
import 'package:remind_ai/core/skill/skill_injector.dart';
import 'package:remind_ai/core/skill/skill_model.dart';
import 'package:remind_ai/core/skill/skill_registry.dart';

/// 渐进披露：system prompt 只放"技能索引"（name + description），
/// 正文按轮少量注入 / 由 toolshell_skill_load 按需拉取。
void main() {
  late Directory tempRoot;
  late SkillRegistry registry;

  setUp(() async {
    tempRoot = await Directory.systemTemp.createTemp('skill_injector_idx_');
    registry = SkillRegistry(skillsPath: p.join(tempRoot.path, 'Skills'));
  });

  tearDown(() async {
    if (await tempRoot.exists()) await tempRoot.delete(recursive: true);
  });

  Skill skill(
    String name, {
    String description = '',
    String body = '',
    bool isProjectLevel = false,
    bool isActive = true,
  }) {
    final dir = Directory(p.join(tempRoot.path, 'skills', name))
      ..createSync(recursive: true);
    File(p.join(dir.path, 'SKILL.md')).writeAsStringSync(
      '---\nname: $name\ndescription: $description\n---\n$body\n',
    );
    return Skill(
      id: 'id-$name',
      name: name,
      description: description,
      path: dir.path,
      toolCount: 0,
      isActive: isActive,
      installedAt: DateTime(2026, 1, 1),
      isProjectLevel: isProjectLevel,
    );
  }

  group('buildSkillIndex', () {
    test('索引只含 name + description，并指引按需加载', () {
      final injector = SkillInjector(registry: registry);
      final index = injector.buildSkillIndex([
        skill('pdf', description: '读写 PDF 文件'),
        skill('web-search', description: '联网搜索并抓取正文'),
      ]);

      expect(index, contains('`pdf`'));
      expect(index, contains('读写 PDF 文件'));
      expect(index, contains('`web-search`'));
      expect(index, contains('toolshell_skill_load'));
      expect(index.length, lessThan(900), reason: '索引必须足够便宜');
    });

    test('项目级技能带标记', () {
      final injector = SkillInjector(registry: registry);
      final index = injector.buildSkillIndex([
        skill('proj', description: '项目规范', isProjectLevel: true),
      ]);
      expect(index, contains('（项目级）'));
    });

    test('超长 description 截断', () {
      final injector = SkillInjector(registry: registry);
      final injector2 = injector;
      final longDesc = '很长的描述' * 100;
      final index = injector2.buildSkillIndex([
        skill('long', description: longDesc),
      ]);
      expect(index, contains('…'));
      expect(index.length, lessThan(longDesc.length));
    });

    test('空列表返回空串', () {
      final injector = SkillInjector(registry: registry);
      expect(injector.buildSkillIndex(const []), isEmpty);
    });
  });

  group('inject 的 maxSkills 上限', () {
    test('命中很多技能时只注入前 N 个正文', () async {
      final injector = SkillInjector(registry: registry);
      final pool = [
        for (var i = 0; i < 6; i++)
          skill('s$i', description: 'flutter 布局技能 $i', body: 'BODY-$i'),
      ];

      final injection = await injector.inject(
        userInput: '帮我看看 flutter 的布局问题',
        skillPool: pool,
        maxSkills: 2,
      );

      expect(injection.matched.length, lessThanOrEqualTo(2));
      final sections = RegExp('# 技能: ').allMatches(injection.systemPrompt);
      expect(sections.length, injection.matched.length);
      // 只注入了截断后的数量，正文没有全量塞进来
      expect(
        RegExp('BODY-').allMatches(injection.systemPrompt).length,
        injection.matched.length,
      );
    });

    test('不相关时一个正文都不注入', () async {
      final injector = SkillInjector(registry: registry);
      final injection = await injector.inject(
        userInput: '今天天气怎么样',
        skillPool: [skill('pdf', description: 'PDF 处理', body: 'BODY')],
        maxSkills: 3,
      );
      expect(injection.matched, isEmpty);
      expect(injection.systemPrompt, isEmpty);
    });
  });
}
