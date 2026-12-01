import 'dart:convert';
import 'dart:io';

import 'package:archive/archive.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:path/path.dart' as p;
import 'package:remind_ai/core/skill/skill_frontmatter.dart';
import 'package:remind_ai/core/skill/skill_registry.dart';

/// 强制要求 SKILL.md 的 YAML frontmatter（name + description）之后，
/// 注册表这一层的行为：
/// 1. 安装/导入不合法技能 → 直接报错（fail fast）；
/// 2. 列目录时自动修复历史技能（旧版本导入的、没有 frontmatter 的）；
/// 3. name / description 以 frontmatter 为准（用户在技能页改过的描述优先）；
/// 4. 注入用的 prompt 不含 frontmatter。
void main() {
  late Directory tempRoot;
  late Directory skillsDir;
  late SkillRegistry registry;

  setUp(() async {
    tempRoot = await Directory.systemTemp.createTemp('skill_fm_registry_');
    skillsDir = Directory(p.join(tempRoot.path, 'Skills'));
    await skillsDir.create(recursive: true);
    registry = SkillRegistry(skillsPath: skillsDir.path);
  });

  tearDown(() async {
    if (await tempRoot.exists()) await tempRoot.delete(recursive: true);
  });

  Future<Directory> writeSkill(String name, String content) async {
    final dir = Directory(p.join(skillsDir.path, name));
    await dir.create(recursive: true);
    await File(p.join(dir.path, 'SKILL.md')).writeAsString(content);
    return dir;
  }

  group('listInstalled 自动修复历史技能', () {
    test('没有 frontmatter 的旧技能会被补全并正常加载', () async {
      await writeSkill('echart-guide', '# ECharts Guide\n\n用于画 ECharts 图表。\n');

      final skills = await registry.listInstalled();

      expect(skills, hasLength(1));
      expect(skills.single.name, 'echart-guide');
      expect(skills.single.description, isNotEmpty);

      // 文件确实被写回了 frontmatter
      final raw = await File(
        p.join(skillsDir.path, 'echart-guide', 'SKILL.md'),
      ).readAsString();
      final parsed = parseSkillFrontmatter(raw);
      expect(parsed.isValid, isTrue);
      expect(parsed.frontmatter!.body, contains('# ECharts Guide'));
    });

    test('name / description 取自 frontmatter，而不是目录名/空串', () async {
      await writeSkill(
        'dir-name',
        '---\nname: pretty-name\ndescription: 前端设计规范\n---\n# 正文\n',
      );

      final skills = await registry.listInstalled();
      expect(skills.single.name, 'pretty-name');
      expect(skills.single.description, '前端设计规范');
    });

    test('用户在技能页编辑过的描述优先于 frontmatter', () async {
      final dir = await writeSkill(
        'edited',
        '---\nname: edited\ndescription: frontmatter 里的描述\n---\n# 正文\n',
      );
      await File(
        p.join(dir.path, '.skill_meta.json'),
      ).writeAsString(jsonEncode({'description': '用户改过的描述'}));

      final skills = await registry.listInstalled();
      expect(skills.single.description, '用户改过的描述');
    });

    test('注入用的 prompt 不含 frontmatter', () async {
      await writeSkill(
        'strip-me',
        '---\nname: strip-me\ndescription: 测试剥离\n---\n# 标题\n\n正文内容\n',
      );

      final skill = (await registry.listInstalled()).single;
      final prompt = await registry.loadSkillPrompt(skill);
      expect(prompt, isNot(contains('description:')));
      expect(prompt, isNot(contains('---')));
      expect(prompt.trim(), startsWith('# 标题'));
    });
  });

  group('安装路径 fail fast', () {
    test('installFromDirectory：缺 frontmatter 直接拒绝', () async {
      final src = Directory(p.join(tempRoot.path, 'staging-bad'));
      await src.create(recursive: true);
      await File(
        p.join(src.path, 'SKILL.md'),
      ).writeAsString('# 没有 frontmatter\n');

      expect(
        () => registry.installFromDirectory(src.path),
        throwsA(
          predicate(
            (e) => e.toString().contains('frontmatter'),
            '错误信息要说明缺 frontmatter',
          ),
        ),
      );
    });

    test('installFromDirectory：有 frontmatter 时按 frontmatter 命名与描述', () async {
      final src = Directory(p.join(tempRoot.path, 'staging-ok'));
      await src.create(recursive: true);
      await File(p.join(src.path, 'SKILL.md')).writeAsString(
        '---\nname: good-skill\ndescription: 一个合规技能\n---\n# 正文\n',
      );

      final skill = await registry.installFromDirectory(src.path, name: 'good-skill');
      expect(skill.name, 'good-skill');
      expect(skill.description, '一个合规技能');
    });

    test('importFromZip：缺 frontmatter 的包被拒绝', () async {
      final archive = Archive();
      final bytes = utf8.encode('# 没有 frontmatter\n');
      archive.addFile(ArchiveFile('SKILL.md', bytes.length, bytes));
      final zipPath = p.join(tempRoot.path, 'bad.zip');
      File(zipPath).writeAsBytesSync(ZipEncoder().encode(archive));

      expect(
        () => registry.importFromZip(zipPath),
        throwsA(predicate((e) => e.toString().contains('frontmatter'))),
      );
    });

    test('importFromZip：带 frontmatter 的包正常导入', () async {
      final archive = Archive();
      final bytes = utf8.encode(
        '---\nname: zip-skill\ndescription: 来自 ZIP 的技能\n---\n# 正文\n',
      );
      archive.addFile(ArchiveFile('SKILL.md', bytes.length, bytes));
      final zipPath = p.join(tempRoot.path, 'zip-skill.zip');
      File(zipPath).writeAsBytesSync(ZipEncoder().encode(archive));

      final skill = await registry.importFromZip(zipPath);
      expect(skill.name, 'zip-skill');
      expect(skill.description, '来自 ZIP 的技能');
    });
  });
}
