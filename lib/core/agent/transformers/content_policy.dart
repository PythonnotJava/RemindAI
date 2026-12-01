/// 内容策略标签 —— final.md §7「动态压缩比必须实现，但只能用标签驱动」。
///
/// 为什么必须有这一层：
/// 之前的分区是**位置驱动**（`messages.sublist(1, len - recentCount)`），
/// 意思是「够旧的都压」。但旧内容的价值并不一样：
///
/// - 用户当时说的需求，压成摘要后就只剩「用户提了个要求」，细节全丢；
/// - 「我调一下工具」这种助手话术，压掉零损失；
/// - 工具输出里那张表的列名，丢了就再也算不出后面的结论。
///
/// 所以压缩的**入口条件**必须是标签，而不是位置。位置只决定「哪些还在保真区」，
/// 标签决定「剩下的里谁能进摘要器」。
///
/// 三个标签（本轮不做 `locate`，它需要可精确重取的归档，留作独立一轮）：
///
/// | 标签 | 含义 | 压缩器行为 |
/// |---|---|---|
/// | `keep` | 用户意图 / 系统约束 / 当前任务 | **永不进摘要器**，逐字保留 |
/// | `summarize` | 叙述、结论、话术 | 进摘要器，正文可被改写 |
/// | `aggregate` | 大块工具输出、日志、表格 | 进摘要器，但结构化要点必须先抽进事实账本 |
library;

/// 内容策略。
enum ContentPolicy {
  /// 永不进摘要器：用户意图、系统约束、当前任务。
  keep,

  /// 可被摘要改写：叙述性内容。
  summarize,

  /// 必须保留结构化要点：工具输出、日志、表格。
  aggregate,
}

/// 标签键名。**内部键**，发上游前必须剥离（见 [stripInternalKeys]）。
const String kPolicyKey = 'policy';

/// 所有内部键（下划线开头的一律视为内部）。
///
/// 剥离是硬要求：消息 map 会**直接**发给 OpenAI 兼容网关，
/// 多出来的键在严格网关上会 400。这条不是洁癖，是能真炸的那种。
const Set<String> kInternalKeys = <String>{kPolicyKey, '_origin', '_pinned'};

/// 工具输出超过这个长度就按 `aggregate` 处理（要求保留结构化要点）。
const int kAggregateThresholdChars = 2000;

/// 中段里 `keep` 内容占可用输入的上限比例。
///
/// 稳定器：用户消息全 `keep`，长对话下 kept 会无限增长，
/// 最终把压缩变成「什么都没压」。超过就把最旧的 `keep` 降级为 `summarize`。
const double kMaxKeptRatio = 0.20;

/// 显式打标。
Map<String, dynamic> withPolicy(
  Map<String, dynamic> message,
  ContentPolicy policy,
) =>
    <String, dynamic>{...message, kPolicyKey: policy.name};

/// 读显式标签（没有 / 名字不认识 → null）。
ContentPolicy? explicitPolicyOf(Map<String, dynamic> message) {
  final raw = message[kPolicyKey];
  if (raw is! String) return null;
  for (final p in ContentPolicy.values) {
    if (p.name == raw) return p;
  }
  return null;
}

/// 推断标签 —— 确定性、零模型调用。
///
/// 这是**兜底**，不是主路径：正常应当由内容产生处显式打标。
/// 但历史消息（落库的旧数据）没有标签，必须能给出一个合理默认，
/// 否则升级后第一次压缩就会把用户需求当叙述压掉。
ContentPolicy inferPolicy(Map<String, dynamic> message) {
  final role = message['role'];
  final content = message['content'];

  if (role == 'system') return ContentPolicy.keep;

  // 用户消息 = 意图本身。摘要只能近似它，所以永不改写。
  if (role == 'user') return ContentPolicy.keep;

  if (role == 'tool') {
    final text = content is String ? content : '';
    return text.length >= kAggregateThresholdChars
        ? ContentPolicy.aggregate
        : ContentPolicy.summarize;
  }

  // 助手消息：历史结论由摘要承载即可；带 tool_calls 的那句更是纯话术。
  return ContentPolicy.summarize;
}

/// 有效策略：显式标签优先，否则推断。
ContentPolicy policyOf(Map<String, dynamic> message) =>
    explicitPolicyOf(message) ?? inferPolicy(message);

/// 剥掉单条消息的内部键。
Map<String, dynamic> stripInternalKeysOf(Map<String, dynamic> message) {
  if (!message.keys.any(kInternalKeys.contains)) return message;
  final out = <String, dynamic>{};
  for (final entry in message.entries) {
    if (kInternalKeys.contains(entry.key)) continue;
    out[entry.key] = entry.value;
  }
  return out;
}

/// 剥掉整个列表的内部键。**发给上游之前必须调用**。
List<Map<String, dynamic>> stripInternalKeys(
  List<Map<String, dynamic>> messages,
) =>
    messages.map(stripInternalKeysOf).toList(growable: false);

/// 工具调用 id（助手侧的 `tool_calls[].id`）。
List<String> toolCallIdsOf(Map<String, dynamic> message) {
  final calls = message['tool_calls'];
  if (calls is! List) return const <String>[];
  final ids = <String>[];
  for (final c in calls) {
    if (c is Map) {
      final id = c['id'];
      if (id is String && id.isNotEmpty) ids.add(id);
    }
  }
  return ids;
}
