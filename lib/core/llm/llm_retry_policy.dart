// 传输层 / 上游重试策略（与 Fiveyu v3.32 同口径）。
//
// 为什么要有这一层：以前 `agent_loop.dart` 的 catch 分支只做"上下文超限 → 压缩重试"，
// 遇到网络抖动（`terminated` / `SocketException`）或上游 503 时**一次就判死**，
// 用户看到「错误：LLM 调用失败: …」+「循环错误：…」，整轮白跑。
//
// 三档预算（与 Fiveyu 完全一致）：
//   · 连接超时（还没收到响应头）  → 5 次请求（首次 + 4 次重试），退避 1s/2s/4s/8s
//   · 上游暂时不可用（502/503/504）→ 4 次请求（首次 + 3 次重试），退避 2s/5s/10s
//   · 其它传输层断连（terminated / ECONNRESET / 空流）→ 4 次请求，退避 0.5s/1.5s/3s
//
// 都不重试：4xx（请求写错了）、500（服务端代码错）、501（请求不被支持）、用户取消。

/// 重试类别。`none` = 不该重发（立刻报错）。
enum RetryKind { none, transport, upstream, connectTimeout }

/// 连接超时的重发次数（不含首次）。与 Fiveyu `kConnectTimeoutRetryMax` 一致。
const int kConnectTimeoutRetryMax = 4;

/// 上游暂时不可用的重发次数（不含首次）。与 Fiveyu `kUpstreamRetryMax` 一致。
const int kUpstreamRetryMax = 3;

/// 其它传输层断连的重发次数（不含首次）。与 Fiveyu `kTransportRetryMax` 一致。
const int kTransportRetryMax = 3;

/// 各档退避（毫秒，索引 = 第几次重发 - 1；用尽后沿用最后一档）。
const List<int> kConnectTimeoutBackoffMs = [1000, 2000, 4000, 8000];
const List<int> kUpstreamBackoffMs = [2000, 5000, 10000];
const List<int> kTransportBackoffMs = [500, 1500, 3000];

/// 某类失败最多重发几次。
int retryBudgetOf(RetryKind kind) => switch (kind) {
      RetryKind.connectTimeout => kConnectTimeoutRetryMax,
      RetryKind.upstream => kUpstreamRetryMax,
      RetryKind.transport => kTransportRetryMax,
      RetryKind.none => 0,
    };

/// 第 [retryIndex] 次重发前等多久（1 = 第一次重发）。
int backoffOf(RetryKind kind, int retryIndex) {
  final table = switch (kind) {
    RetryKind.connectTimeout => kConnectTimeoutBackoffMs,
    RetryKind.upstream => kUpstreamBackoffMs,
    RetryKind.transport => kTransportBackoffMs,
    RetryKind.none => const <int>[],
  };
  if (table.isEmpty || retryIndex <= 0) return 0;
  return table[(retryIndex - 1).clamp(0, table.length - 1)];
}

/// 是否为"上游暂时不可用"（**只认 502/503/504**）。
///
/// 刻意不收 500 / 501：500 是服务端代码错、501 是请求不被支持，重发只会得到同样结果。
/// 现场原文：`HTTP 503: {"error":{"message":"Service temporarily unavailable",...}}`
bool isRetryableUpstreamText(String text) {
  final t = text.toLowerCase();
  // `HTTP 503:` 是我们自己的文案；裸 `503` 也可能出现（网关只回状态码）
  final m = RegExp(r'\bhttp\s*(5\d\d)\b').firstMatch(t) ??
      RegExp(r'\b(5\d\d)\b').firstMatch(t);
  if (m != null) {
    final code = m.group(1);
    return code == '502' || code == '503' || code == '504';
  }
  // 没有状态码时只认这两句（中转站会把 503 包成纯文案）
  return t.contains('service temporarily unavailable') ||
      t.contains('service unavailable');
}

/// 是否为"连接超时"（还没收到响应头）。
bool isConnectTimeoutText(String text) {
  final t = text.toLowerCase();
  if (RegExp(r'\b(4\d\d|5\d\d)\b').hasMatch(t)) return false; // 有状态码就另有分类
  return t.contains('连接超时') ||
      t.contains('发送超时') ||
      t.contains('接收超时') ||
      t.contains('connectiontimeout') ||
      t.contains('sendtimeout') ||
      t.contains('receivetimeout') ||
      t.contains('timeout') ||
      t.contains('etimedout');
}

/// 是否为"传输层断连"（连接被掐、空流、DNS/套接字错误）。
bool isTransportText(String text) {
  final t = text.toLowerCase();
  if (RegExp(r'\b(4\d\d|5\d\d)\b').hasMatch(t)) return false;
  return t.contains('terminated') ||
      t.contains('socketexception') ||
      t.contains('connection closed') ||
      t.contains('connection reset') ||
      t.contains('econnreset') ||
      t.contains('broken pipe') ||
      t.contains('epipe') ||
      t.contains('connection error') ||
      t.contains('连接失败') ||
      t.contains('连接被关闭') ||
      t.contains('未收到任何数据') ||
      t.contains('流异常终止') ||
      t.contains('未收到完整响应') ||
      // 中转站的另一种说法（实测）：`Upstream response stream was interrupted`
      // 只认具体的写法，不收泛词 "interrupted"（避免把用户主动取消也当断流）。
      t.contains('stream was interrupted') ||
      t.contains('response stream was interrupted') ||
      t.contains('upstream response stream');
}

/// 一次失败的最终归类（顺序即优先级：5xx > 超时 > 断连 > 不重试）。
RetryKind classifyFailure(String text) {
  if (isRetryableUpstreamText(text)) return RetryKind.upstream;
  if (isConnectTimeoutText(text)) return RetryKind.connectTimeout;
  if (isTransportText(text)) return RetryKind.transport;
  return RetryKind.none;
}

/// 终态文案尾巴：告诉用户"已经重试过"，以及"是谁的问题"。
String retrySuffix(RetryKind kind, int retries) {
  final tried = retries > 0 ? '（已自动重试 $retries 次）' : '';
  final upstream = kind == RetryKind.upstream
      ? '。上游服务持续不可用（不是你这边配置的问题），建议稍后再试或换一张模型卡'
      : '';
  return '$tried$upstream';
}
