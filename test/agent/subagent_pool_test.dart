import 'dart:async';

import 'package:flutter_test/flutter_test.dart';
import 'package:remind_ai/core/agent/subagent/subagent_pool.dart';
import 'package:remind_ai/core/agent/subagent/subagent_task.dart';

/// 子 Agent 池：非阻塞派生、并发上限、总量上限、等待/取消、完成回灌。
void main() {
  /// 可控 runner：每个任务拿到一个 Completer，测试自己决定何时完成。
  late Map<String, Completer<SubAgentRunResult>> gates;
  late List<String> started;
  late List<String> finished;

  SubAgentPool buildPool({int maxConcurrent = 3, int maxTotal = 12}) {
    return SubAgentPool(
      maxConcurrent: maxConcurrent,
      maxTotalPerConversation: maxTotal,
      runner: (task) {
        started.add(task.id);
        final gate = Completer<SubAgentRunResult>();
        gates[task.id] = gate;
        return gate.future;
      },
      onFinished: (task) => finished.add('${task.id}:${task.status.name}'),
    );
  }

  setUp(() {
    gates = {};
    started = [];
    finished = [];
  });

  test('spawn 立即返回（不等子 Agent 跑完）', () async {
    final pool = buildPool();
    final task = pool.spawn(title: 't1', instruction: '读 A 并总结');

    expect(task, isNotNull);
    // 关键性质：spawn 已经返回时，子 Agent 的 runner 还挂着没完成
    expect(gates[task!.id]!.isCompleted, isFalse);
    expect(task.isTerminal, isFalse);
    expect(task.status, SubAgentStatus.running);
    expect(pool.find(task.id), same(task));

    // 收尾
    gates[task.id]!.complete(const SubAgentRunResult(content: 'A'));
    await Future<void>.delayed(Duration.zero);
    expect(task.status, SubAgentStatus.done);
  });

  test('并发上限 3：第 4 个排队，前面的完成后才启动', () async {
    final pool = buildPool(maxConcurrent: 3);
    final tasks = [
      for (var i = 0; i < 4; i++) pool.spawn(title: 't$i', instruction: 'x')!,
    ];

    await Future<void>.delayed(Duration.zero);
    expect(started.length, 3);
    expect(pool.activeCount, 3);
    expect(pool.queuedCount, 1);

    // 完成第一个 → 队列里的第 4 个自动启动
    gates[tasks[0].id]!.complete(const SubAgentRunResult(content: 'A'));
    await Future<void>.delayed(Duration.zero);
    expect(started.length, 4);
  });

  test('完成后状态为 done，结果与统计写回', () async {
    final pool = buildPool();
    final task = pool.spawn(title: 't', instruction: 'x')!;
    await Future<void>.delayed(Duration.zero);

    gates[task.id]!.complete(
      const SubAgentRunResult(content: '结论：没问题', toolCalls: 5, tokens: 1200),
    );
    final done = await pool.wait(task.id, timeout: const Duration(seconds: 5));

    expect(done.status, SubAgentStatus.done);
    expect(done.result, '结论：没问题');
    expect(done.toolCalls, 5);
    expect(done.tokens, 1200);
    expect(done.duration, isNotNull);
    expect(finished, contains('${task.id}:done'));
  });

  test('runner 抛异常 → failed，错误信息保留', () async {
    final pool = SubAgentPool(
      runner: (task) async => throw Exception('模型 500'),
      maxConcurrent: 2,
    );
    final task = pool.spawn(title: 't', instruction: 'x')!;
    final done = await pool.wait(task.id, timeout: const Duration(seconds: 5));

    expect(done.status, SubAgentStatus.failed);
    expect(done.error, contains('模型 500'));
  });

  test('总量上限：超过 maxTotalPerConversation 后 spawn 返回 null', () async {
    final pool = buildPool(maxTotal: 2);
    expect(pool.spawn(title: 'a', instruction: 'x'), isNotNull);
    expect(pool.spawn(title: 'b', instruction: 'x'), isNotNull);
    expect(pool.spawn(title: 'c', instruction: 'x'), isNull);
    expect(pool.tasks, hasLength(2));
  });

  test('取消排队中的任务：直接 cancelled，不会被启动', () async {
    final pool = buildPool(maxConcurrent: 1);
    final first = pool.spawn(title: 'a', instruction: 'x')!;
    await Future<void>.delayed(Duration.zero);
    final queued = pool.spawn(title: 'b', instruction: 'x')!;

    expect(pool.cancel(queued.id), isTrue);
    expect(queued.status, SubAgentStatus.cancelled);
    expect(started, isNot(contains(queued.id)));

    gates[first.id]!.complete(const SubAgentRunResult(content: 'a'));
    await Future<void>.delayed(Duration.zero);
    expect(started, isNot(contains(queued.id)), reason: '已取消的任务不能再开跑');
  });

  test('取消运行中的任务：结果被丢弃，状态保持 cancelled', () async {
    final pool = buildPool();
    final task = pool.spawn(title: 'a', instruction: 'x')!;
    await Future<void>.delayed(Duration.zero);

    expect(pool.cancel(task.id), isTrue);
    gates[task.id]!.complete(const SubAgentRunResult(content: '迟到的结果'));
    await Future<void>.delayed(Duration.zero);

    expect(task.status, SubAgentStatus.cancelled);
    expect(task.result, isNull, reason: '取消后不该再写入结果');
  });

  test('wait 超时返回当前快照而不是抛异常', () async {
    final pool = buildPool();
    final task = pool.spawn(title: 'a', instruction: 'x')!;
    await Future<void>.delayed(Duration.zero);

    final snapshot = await pool.wait(
      task.id,
      timeout: const Duration(milliseconds: 50),
    );
    expect(snapshot.status, SubAgentStatus.running);
    expect(snapshot.isTerminal, isFalse);

    // 收尾，避免测试进程悬挂
    gates[task.id]!.complete(const SubAgentRunResult(content: 'ok'));
  });

  test('dispose 取消所有排队任务', () async {
    final pool = buildPool(maxConcurrent: 1);
    final running = pool.spawn(title: 'a', instruction: 'x')!;
    await Future<void>.delayed(Duration.zero);
    final queued = pool.spawn(title: 'b', instruction: 'x')!;

    pool.dispose();
    expect(queued.status, SubAgentStatus.cancelled);
    expect(pool.canSpawn, isFalse);

    gates[running.id]!.complete(const SubAgentRunResult(content: 'a'));
    await Future<void>.delayed(Duration.zero);
  });
}
