import 'package:flutter_test/flutter_test.dart';
import 'package:remind_ai/core/image/image_retry_guard.dart';

/// 画图子 Agent 的连续失败闸门：默认 5 次，成功/新消息清零。
void main() {
  test('默认上限是 5 次', () {
    final guard = ImageRetryGuard();
    expect(guard.maxFailures, 5);
    expect(guard.failures, 0);
    expect(guard.exhausted, isFalse);
    expect(guard.remaining, 5);
  });

  test('连续失败到 5 次即耗尽，并且不会继续累加', () {
    final guard = ImageRetryGuard();
    for (var i = 0; i < 5; i++) {
      expect(guard.exhausted, isFalse, reason: '第 ${i + 1} 次失败前还不该耗尽');
      guard.recordFailure();
    }
    expect(guard.failures, 5);
    expect(guard.exhausted, isTrue);
    expect(guard.remaining, 0);

    // 再记也不会超过上限
    guard.recordFailure();
    expect(guard.failures, 5);
  });

  test('还差一次时给出准确的 remaining', () {
    final guard = ImageRetryGuard();
    for (var i = 0; i < 4; i++) {
      guard.recordFailure();
    }
    expect(guard.exhausted, isFalse);
    expect(guard.remaining, 1);
  });

  test('成功一次（reset）后重新有 5 次机会', () {
    final guard = ImageRetryGuard();
    for (var i = 0; i < 5; i++) {
      guard.recordFailure();
    }
    expect(guard.exhausted, isTrue);

    guard.reset();
    expect(guard.failures, 0);
    expect(guard.exhausted, isFalse);
    expect(guard.remaining, 5);
  });

  test('自定义上限生效', () {
    final guard = ImageRetryGuard(maxFailures: 2);
    guard.recordFailure();
    expect(guard.exhausted, isFalse);
    guard.recordFailure();
    expect(guard.exhausted, isTrue);
  });
}
