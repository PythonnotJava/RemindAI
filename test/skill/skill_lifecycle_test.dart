import 'package:flutter_test/flutter_test.dart';
import 'package:remind_ai/core/skill/skill_lifecycle.dart';

/// 技能正文的生命周期：加载 → 使用判定 → 标记 → 下一轮请求前卸载。
///
/// 对应"被勾选的技能被 agent 判断可加载后打标记，本轮不再用就标记，
/// 新一轮开始时删掉"的设计。
void main() {
  SkillLifecycle build({int grace = 2, int maxLoaded = 4}) =>
      SkillLifecycle(graceIterations: grace, maxLoaded: maxLoaded);

  group('加载与驻留', () {
    test('加载后进入 active 列表，正文块可注入', () {
      final lifecycle = build();
      lifecycle.beginIteration();

      lifecycle.load(name: 'pdf', path: '/skills/pdf', body: 'PDF 正文');

      expect(lifecycle.isLoaded('pdf'), isTrue);
      expect(lifecycle.loaded, hasLength(1));
      final section = lifecycle.buildBodiesSection();
      expect(section, contains('# 技能: pdf'));
      expect(section, contains('PDF 正文'));
      expect(section, contains('/skills/pdf'));
    });

    test('重复 load 幂等，不产生重复记录', () {
      final lifecycle = build();
      lifecycle.beginIteration();
      lifecycle.load(name: 'a', path: '', body: 'x');
      lifecycle.load(name: 'a', path: '', body: 'x');
      expect(lifecycle.loaded, hasLength(1));
    });

    test('超过 maxLoaded 时淘汰最久未用的', () {
      final lifecycle = build(maxLoaded: 2);
      lifecycle.beginIteration();
      lifecycle.load(name: 'old', path: '', body: 'o');

      lifecycle.beginIteration();
      lifecycle.load(name: 'mid', path: '', body: 'm');
      lifecycle.endIteration('用到了 mid');

      lifecycle.beginIteration();
      lifecycle.load(name: 'new', path: '', body: 'n');

      expect(lifecycle.loaded.map((s) => s.name), isNot(contains('old')));
      expect(lifecycle.isLoaded('mid'), isTrue);
      expect(lifecycle.isLoaded('new'), isTrue);
    });

    test('超长正文会被截断并给出提示', () {
      final lifecycle = SkillLifecycle(bodyCharLimit: 20);
      lifecycle.beginIteration();
      final record = lifecycle.load(
        name: 'long',
        path: '/skills/long',
        body: 'x' * 100,
      );
      expect(record.body.length, lessThan(200));
      expect(record.body, contains('已截断'));
    });
  });

  group('使用判定与标记', () {
    test('本轮出现技能名 → 视为用到，不打标记', () {
      final lifecycle = build(grace: 1);
      lifecycle.beginIteration();
      lifecycle.load(name: 'pdf', path: '/s/pdf', body: 'b');

      lifecycle.beginIteration();
      lifecycle.endIteration('用 toolshell_skill_load 读了 pdf 之后……');

      final record = lifecycle.loaded.single;
      expect(record.markedUnused, isFalse);
      expect(record.lastUsedIteration, lifecycle.iteration);
    });

    test('连续 grace 轮没出现 → 打标记', () {
      final lifecycle = build(grace: 2);
      lifecycle.beginIteration();
      lifecycle.load(name: 'pdf', path: '/s/pdf', body: 'b');

      // 第 2 轮：没用到
      lifecycle.beginIteration();
      lifecycle.endIteration('和技能无关的内容');
      expect(lifecycle.loaded.single.markedUnused, isFalse, reason: '还差一轮才到 grace');

      // 第 3 轮：依然没用到 → 标记
      lifecycle.beginIteration();
      lifecycle.endIteration('还是无关');
      expect(lifecycle.loaded.single.markedUnused, isTrue);
    });

    test('用到了就不会被标记，也不会被卸载', () {
      final lifecycle = build(grace: 1);
      lifecycle.beginIteration();
      lifecycle.load(name: 'pdf', path: '/s/pdf', body: 'b');

      for (var i = 0; i < 3; i++) {
        lifecycle.beginIteration();
        lifecycle.endIteration('继续处理 pdf 文件的第 $i 页');
      }

      expect(lifecycle.isLoaded('pdf'), isTrue);
      expect(lifecycle.loaded.single.markedUnused, isFalse);
    });

    test('被自动卸载后可以重新加载（恢复）', () {
      final lifecycle = build(grace: 1);
      lifecycle.beginIteration();
      lifecycle.load(name: 'pdf', path: '/s/pdf', body: 'b');

      lifecycle.beginIteration();
      lifecycle.endIteration('无关内容');
      lifecycle.beginIteration(); // 触发卸载
      expect(lifecycle.isLoaded('pdf'), isFalse);

      lifecycle.load(name: 'pdf', path: '/s/pdf', body: 'b');
      expect(lifecycle.isLoaded('pdf'), isTrue);
      expect(lifecycle.buildBodiesSection(), contains('# 技能: pdf'));
    });
  });

  group('卸载', () {
    test('已标记的技能在下一轮 beginIteration 时被真正移除', () {
      final lifecycle = build(grace: 1);
      lifecycle.beginIteration();
      lifecycle.load(name: 'pdf', path: '/s/pdf', body: 'b');

      lifecycle.beginIteration();
      lifecycle.endIteration('无关内容');

      final evicted = lifecycle.beginIteration();
      expect(evicted.map((s) => s.name), contains('pdf'));
      expect(lifecycle.isLoaded('pdf'), isFalse);
      expect(lifecycle.buildBodiesSection(), isEmpty);
    });

    test('手动 unload 立即移除，返回是否真的存在', () {
      final lifecycle = build();
      lifecycle.beginIteration();
      lifecycle.load(name: 'pdf', path: '', body: 'b');

      expect(lifecycle.unload('pdf'), isTrue);
      expect(lifecycle.isLoaded('pdf'), isFalse);
      expect(lifecycle.unload('pdf'), isFalse, reason: '重复卸载返回 false');
    });

    test('未被标记的技能不会被误删', () {
      final lifecycle = build(grace: 5);
      lifecycle.beginIteration();
      lifecycle.load(name: 'pdf', path: '', body: 'b');
      lifecycle.beginIteration();
      lifecycle.endIteration('没用到');

      expect(lifecycle.beginIteration(), isEmpty);
      expect(lifecycle.isLoaded('pdf'), isTrue);
    });
  });
}
