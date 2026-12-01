import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:path/path.dart' as p;
import 'package:remind_ai/core/skill/skill_frontmatter.dart';

/// SKILL.md 的 YAML frontmatter 解析 / 剥离 / 修复。
///
/// 规则：`name` 与 `description` 必须存在且非空，否则技能不合法。
void main() {
  group('parseSkillFrontmatter - 正常情况', () {
    test('解析出 name 与 description，并切出正文', () {
      const raw = '---\n'
          'name: pdf\n'
          'description: Read, split and merge PDF files.\n'
          '---\n'
          '# PDF\n'
          '正文第一行\n';

      final result = parseSkillFrontmatter(raw);
      expect(result.isValid, isTrue);
      expect(result.frontmatter!.name, 'pdf');
      expect(
        result.frontmatter!.description,
        'Read, split and merge PDF files.',
      );
      expect(result.frontmatter!.body.trim(), '# PDF\n正文第一行');
    });

    test('带引号的值会去掉引号', () {
      const raw = '---\n'
          'name: "quoted-skill"\n'
          "description: '单引号描述'\n"
          '---\n'
          'body\n';

      final result = parseSkillFrontmatter(raw);
      expect(result.frontmatter!.name, 'quoted-skill');
      expect(result.frontmatter!.description, '单引号描述');
    });

    test('折叠块标量（>）会拼成一行（ppt-master 那种写法）', () {
      const raw = '---\n'
          'name: ppt-master\n'
          'description: >\n'
          '  AI-driven presentation workflow for generating editable PPTX decks,\n'
          '  reconstructing page visuals, and enhancing finished PPTX files.\n'
          '  Use when the user asks for a slide deck.\n'
          '---\n'
          '# PPT\n';

      final result = parseSkillFrontmatter(raw);
      expect(result.isValid, isTrue);
      expect(
        result.frontmatter!.description,
        'AI-driven presentation workflow for generating editable PPTX decks, '
        'reconstructing page visuals, and enhancing finished PPTX files. '
        'Use when the user asks for a slide deck.',
      );
    });

    test('保留块标量（|）会保留换行', () {
      const raw = '---\n'
          'name: multi\n'
          'description: |\n'
          '  第一行\n'
          '  第二行\n'
          '---\n'
          'body\n';

      final result = parseSkillFrontmatter(raw);
      expect(result.frontmatter!.description, contains('第一行'));
      expect(result.frontmatter!.description, contains('第二行'));
    });

    test('非 name/description 的键收进 extra，不影响合法性', () {
      const raw = '---\n'
          'name: archify\n'
          'description: diagrams\n'
          'license: MIT\n'
          'version: "2.6"\n'
          '---\n'
          'body\n';

      final result = parseSkillFrontmatter(raw);
      expect(result.isValid, isTrue);
      expect(result.frontmatter!.extra['license'], 'MIT');
      expect(result.frontmatter!.extra['version'], '2.6');
    });

    test('容忍 BOM 与 CRLF', () {
      const raw = '\uFEFF---\r\nname: crlf\r\ndescription: ok\r\n---\r\nbody\r\n';
      final result = parseSkillFrontmatter(raw);
      expect(result.isValid, isTrue);
      expect(result.frontmatter!.name, 'crlf');
      expect(result.frontmatter!.description, 'ok');
    });
  });

  group('parseSkillFrontmatter - 缺字段', () {
    test('只有 name、没有 description → 不合法', () {
      const raw = '---\nname: only-name\n---\nbody\n';
      final result = parseSkillFrontmatter(raw);
      expect(result.hasFrontmatter, isTrue);
      expect(result.isValid, isFalse);
      expect(result.errors.join(), contains('description'));
    });

    test('只有 description、没有 name → 不合法', () {
      const raw = '---\ndescription: only desc\n---\nbody\n';
      final result = parseSkillFrontmatter(raw);
      expect(result.isValid, isFalse);
      expect(result.errors.join(), contains('name'));
    });

    test('key 存在但值为空 → 不合法', () {
      const raw = '---\nname:\ndescription:   \n---\nbody\n';
      final result = parseSkillFrontmatter(raw);
      expect(result.isValid, isFalse);
      expect(result.errors, containsAll(['缺少 name', '缺少 description']));
    });
  });

  group('parseSkillFrontmatter - 畸形输入', () {
    test('完全没 frontmatter → hasFrontmatter=false', () {
      const raw = '# ECharts Guide\n\n正文……\n';
      final result = parseSkillFrontmatter(raw);
      expect(result.hasFrontmatter, isFalse);
      expect(result.isValid, isFalse);
      expect(result.problem, contains('缺少 YAML frontmatter'));
    });

    test('开头是水平分割线而不是 frontmatter（gurobi-expert 那种）', () {
      const raw = '\n---\n\n# Gurobi Expert\n\n## Overview\n\n正文……\n';
      final result = parseSkillFrontmatter(raw);
      expect(result.hasFrontmatter, isFalse);
    });

    test('有开头 `---` 但没有结束行 → 当作正文', () {
      const raw = '---\nname: broken\n\n正文\n';
      final result = parseSkillFrontmatter(raw);
      expect(result.hasFrontmatter, isFalse);
    });

    test('空字符串不抛异常', () {
      expect(parseSkillFrontmatter('').hasFrontmatter, isFalse);
    });
  });

  group('stripFrontmatter', () {
    test('去掉 frontmatter 只留正文', () {
      const raw = '---\nname: a\ndescription: b\n---\n\n# 标题\n正文\n';
      expect(stripFrontmatter(raw).trim(), '# 标题\n正文');
    });

    test('没有 frontmatter 时原样返回（连空行都不动）', () {
      const raw = '\n# 标题\n\n正文\n';
      expect(stripFrontmatter(raw), raw);
    });

    test('正文里的 `---` 不会被再剥一次', () {
      const raw = '---\nname: a\ndescription: b\n---\n# 标题\n\n---\n\n第二节\n';
      final body = stripFrontmatter(raw);
      expect(body.trim().startsWith('# 标题'), isTrue);
      expect(body, contains('---'));
    });
  });

  group('deriveDescriptionFromBody', () {
    test('跳过标题/引用/表格/代码围栏，取第一段实质文字', () {
      const body = '# 标题\n'
          '> 引用\n'
          '| a | b |\n'
          '```\ncode\n```\n'
          '  This is the real description line.  \n'
          '第二行\n';

      expect(
        deriveDescriptionFromBody(body),
        'This is the real description line.',
      );
    });

    test('剥掉行内 markdown', () {
      const body = '用 **加粗** 和 `code` 以及 [链接](https://x) 说明。\n';
      expect(deriveDescriptionFromBody(body), '用 加粗 和 code 以及 链接 说明。');
    });

    test('过长会截断并加省略号', () {
      final body = '${'描述' * 200}\n';
      final desc = deriveDescriptionFromBody(body, maxLength: 50);
      expect(desc.length, lessThanOrEqualTo(51));
      expect(desc.endsWith('…'), isTrue);
    });

    test('空正文返回空串', () {
      expect(deriveDescriptionFromBody('# 只有标题\n'), '');
    });
  });

  group('fixSkillFrontmatter', () {
    late Directory root;

    setUp(() async {
      root = await Directory.systemTemp.createTemp('fm_fix_');
    });

    tearDown(() async {
      if (await root.exists()) await root.delete(recursive: true);
    });

    Future<Directory> makeSkill(String name, String content) async {
      final dir = Directory(p.join(root.path, name));
      await dir.create(recursive: true);
      await File(p.join(dir.path, 'SKILL.md')).writeAsString(content);
      return dir;
    }

    test('没有 frontmatter 的技能会被补上（名字取目录名）', () async {
      final dir = await makeSkill(
        'web-search',
        '# web-search — 免费网络搜索\n\n用于搜索网页并抓取正文。\n',
      );

      final fix = await fixSkillFrontmatter(dir);
      expect(fix.action, 'added');

      final raw = await File(p.join(dir.path, 'SKILL.md')).readAsString();
      final parsed = parseSkillFrontmatter(raw);
      expect(parsed.isValid, isTrue);
      expect(parsed.frontmatter!.name, 'web-search');
      expect(parsed.frontmatter!.description, contains('用于搜索网页'));
      // 原正文保留
      expect(parsed.frontmatter!.body, contains('免费网络搜索'));
    });

    test('缺 description 的会被补全，其他键与正文不变', () async {
      final dir = await makeSkill(
        'gurobi-expert',
        '---\nname: gurobi-expert\nlicense: MIT\n---\n# Gurobi\n正文\n',
      );

      final fix = await fixSkillFrontmatter(dir);
      expect(fix.action, 'completed');

      final parsed = parseSkillFrontmatter(
        await File(p.join(dir.path, 'SKILL.md')).readAsString(),
      );
      expect(parsed.isValid, isTrue);
      expect(parsed.frontmatter!.description, isNotEmpty);
      expect(parsed.frontmatter!.extra['license'], 'MIT');
      expect(parsed.frontmatter!.body, contains('# Gurobi'));
    });

    test('优先用 .skill_meta.json 里用户编辑过的描述', () async {
      final dir = await makeSkill('meta-skill', '# 标题\n正文\n');
      await File(
        p.join(dir.path, '.skill_meta.json'),
      ).writeAsString('{"description":"用户在技能页填的描述"}');

      await fixSkillFrontmatter(dir);
      final parsed = parseSkillFrontmatter(
        await File(p.join(dir.path, 'SKILL.md')).readAsString(),
      );
      expect(parsed.frontmatter!.description, '用户在技能页填的描述');
    });

    test('幂等：已经合法的技能不会被改（unchanged）', () async {
      final dir = await makeSkill(
        'ok-skill',
        '---\nname: ok-skill\ndescription: 已经合规\n---\n# ok\n',
      );
      final before = await File(p.join(dir.path, 'SKILL.md')).readAsString();

      final fix = await fixSkillFrontmatter(dir);
      expect(fix.action, 'unchanged');
      expect(
        await File(p.join(dir.path, 'SKILL.md')).readAsString(),
        before,
      );
    });

    test('dryRun 不会写文件', () async {
      final dir = await makeSkill('dry', '# 标题\n正文\n');
      final before = await File(p.join(dir.path, 'SKILL.md')).readAsString();

      final fix = await fixSkillFrontmatter(dir, dryRun: true);
      expect(fix.action, 'added');
      expect(await File(p.join(dir.path, 'SKILL.md')).readAsString(), before);
    });

    test('没有 SKILL.md 的目录被跳过', () async {
      final dir = Directory(p.join(root.path, 'empty'));
      await dir.create(recursive: true);
      final fix = await fixSkillFrontmatter(dir);
      expect(fix.action, 'skipped');
    });
  });
}
