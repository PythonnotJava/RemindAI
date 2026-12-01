/// 画图连续失败计数（可单测的纯逻辑）。
///
/// 为什么单独抽出来：画图失败后模型经常原样重试，不设闸门就会一路重试到
/// 预算烧光（每次都是完整的上游请求 + 退避等待）。策略本身很简单，
/// 但需要确定性行为，所以独立成类并配单测：
/// - 一次成功 → 清零；
/// - 连续失败到 [maxFailures] → `exhausted`，调用方应直接拒绝并让模型停下；
/// - 用户发新消息 → [reset]，重新给机会。
class ImageRetryGuard {
  ImageRetryGuard({this.maxFailures = 5});

  /// 允许的连续失败次数（默认 5，和产品要求一致）。
  final int maxFailures;

  int _failures = 0;

  int get failures => _failures;

  /// 已到上限，后续调用应被拒绝。
  bool get exhausted => _failures >= maxFailures;

  /// 还能再试几次（到上限后为 0）。
  int get remaining => maxFailures - _failures;

  void recordFailure() {
    if (_failures < maxFailures) _failures++;
  }

  void reset() => _failures = 0;
}
