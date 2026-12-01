// 回归测试：传输层 / 上游 5xx 重试策略（与 Fiveyu v3.32 同口径）。
//
// 现场错误原文：
//   `HTTP 503: {"error":{"message":"Service temporarily unavailable","type":"api_error","code":null}}`
// 以前 `agent_loop.dart` 的 catch 里只有"上下文超限 → 压缩重试"，这种情况一次就判死，
// 用户看到「错误：LLM 调用失败」+「循环错误：…」，整轮白跑。

import 'package:flutter_test/flutter_test.dart';
import 'package:remind_ai/core/llm/llm_retry_policy.dart';

const _k503 =
    'HTTP 503: {"error":{"message":"Service temporarily unavailable","type":"api_error","param":"","code":null}}';

void main() {
  group('classifyFailure', () {
    test('实测的 503 原文 → upstream', () {
      expect(classifyFailure(_k503), RetryKind.upstream);
    });

    test('502 / 504 同样可重试', () {
      expect(classifyFailure('HTTP 502: Bad Gateway'), RetryKind.upstream);
      expect(classifyFailure('HTTP 504: Gateway Timeout'), RetryKind.upstream);
    });

    test('500 / 501 不重试（重发结果一样）', () {
      expect(classifyFailure('HTTP 500: internal'), RetryKind.none);
      expect(classifyFailure('HTTP 501: not implemented'), RetryKind.none);
    });

    test('4xx 一次都不重试', () {
      for (final s in [400, 401, 403, 404, 429]) {
        expect(classifyFailure('HTTP $s: bad'), RetryKind.none, reason: 'HTTP $s');
      }
    });

    test('没有状态码的 Service temporarily unavailable 也认', () {
      expect(
        classifyFailure('Service temporarily unavailable'),
        RetryKind.upstream,
      );
    });

    test('连接超时归到 connectTimeout（预算更大）', () {
      expect(classifyFailure('接收超时 (模型响应过慢，可能需要增加超时时间)'),
          RetryKind.connectTimeout);
      expect(classifyFailure('DioExceptionType.connectionTimeout'),
          RetryKind.connectTimeout);
    });

    test('断连 / 空流归到 transport', () {
      expect(classifyFailure('SocketException: Connection reset by peer'),
          RetryKind.transport);
      expect(classifyFailure('LLM 流异常终止: 未收到完整响应'),
          RetryKind.transport);
      expect(classifyFailure('Connection closed before full header was received'),
          RetryKind.transport);
    });

    test('上游说 stream was interrupted 也算断连（否则一次都不重发）', () {
      expect(
        classifyFailure('LLM 调用失败: Upstream response stream was interrupted'),
        RetryKind.transport,
      );
    });

    test('用户主动取消不算断连（不能被误判成可重发）', () {
      expect(classifyFailure('请求已取消（用户取消）'), RetryKind.none);
    });

    test('不认识的内容不重试（别盲目放大故障）', () {
      expect(classifyFailure('Something else entirely'), RetryKind.none);
    });
  });

  group('预算与退避', () {
    test('三档预算：连接超时 4 / 上游 3 / 断连 3', () {
      expect(retryBudgetOf(RetryKind.connectTimeout), kConnectTimeoutRetryMax);
      expect(retryBudgetOf(RetryKind.upstream), kUpstreamRetryMax);
      expect(retryBudgetOf(RetryKind.transport), kTransportRetryMax);
      expect(retryBudgetOf(RetryKind.none), 0);
    });

    test('退避表与 Fiveyu 一致，越界沿用最后一档', () {
      expect(backoffOf(RetryKind.upstream, 1), 2000);
      expect(backoffOf(RetryKind.upstream, 2), 5000);
      expect(backoffOf(RetryKind.upstream, 3), 10000);
      expect(backoffOf(RetryKind.upstream, 9), 10000, reason: '超出表长沿用最后一档');
      expect(backoffOf(RetryKind.connectTimeout, 4), 8000);
      expect(backoffOf(RetryKind.transport, 1), 500);
      expect(backoffOf(RetryKind.none, 1), 0);
      expect(backoffOf(RetryKind.upstream, 0), 0, reason: '第 0 次不该等');
    });
  });

  group('终态文案', () {
    test('重试过要说出来', () {
      expect(retrySuffix(RetryKind.transport, 3), contains('已自动重试 3 次'));
    });

    test('5xx 要点明是上游的问题（别让用户怀疑自己的配置）', () {
      expect(retrySuffix(RetryKind.upstream, 3), contains('上游服务持续不可用'));
    });

    test('没重试过就不提重试', () {
      expect(retrySuffix(RetryKind.none, 0), isEmpty);
    });
  });
}
