/// 压缩扩展点：**按关注点替换，而不是整体 fork**。
///
/// 之前想改压缩行为只能改 `ContextCompactor`（1574 行），或者 fork 整个类。
/// 这里给出 5 个可选钩子，默认实现 = 改造前的行为，宿主可以只覆盖其中一个：
///
/// | 钩子 | 用途 |
/// |---|---|
/// | [decide] | 否决/放行本次压缩（例如成本紧张时跳过） |
/// | [rewritePrompt] | 改写摘要指令（加自己的模板、换语言、加必保留字段） |
/// | [summarize] | **完全接管摘要调用**（换本地小模型 / 模板式 / 检索式） |
/// | [rewriteSummary] | 后处理摘要（去水印、加结构化头、脱敏） |
/// | [onEvicted] | 接管被淘汰内容的去向（默认沉淀到长期记忆） |
///
/// 用法：
/// ```dart
/// ContextCompactor(
///   llm: llm,
///   policy: CompactionPolicy.derive(fidelity: FidelityLevel.faithful, ...),
///   hooks: CompactionHooks(
///     summarize: (ctx, prompt) => myLocalSummarizer(prompt),
///     onEvicted: (ctx, evicted) => mySink.put(evicted),
///   ),
/// )
/// ```
library;

import 'compaction_policy.dart';

/// 钩子拿到的上下文快照（只读，别在这里改 messages）。
class CompactionContext {
  const CompactionContext({
    required this.messages,
    required this.estimatedTokens,
    required this.threshold,
    required this.policy,
    this.compressible = const [],
    this.recent = const [],
    this.factBlock,
    this.narrativeBudget = 0,
  });

  /// 模型可见的完整转录（触发判定时的快照）。
  final List<Map<String, dynamic>> messages;
  final int estimatedTokens;
  final int threshold;
  final CompactionPolicy policy;

  /// 本次将被压缩的区间（仅在摘要相关钩子里非空）。
  final List<Map<String, dynamic>> compressible;

  /// 本次逐字保留的尾部（仅在摘要相关钩子里非空）。
  final List<Map<String, dynamic>> recent;

  /// 本次抽取到的事实清单文本（可能为 null，表示没抽到事实）。
  final String? factBlock;

  /// 本次叙述层字数预算。
  final int narrativeBudget;

  CompactionContext copyWith({
    List<Map<String, dynamic>>? compressible,
    List<Map<String, dynamic>>? recent,
    String? factBlock,
    int? narrativeBudget,
  }) {
    return CompactionContext(
      messages: messages,
      estimatedTokens: estimatedTokens,
      threshold: threshold,
      policy: policy,
      compressible: compressible ?? this.compressible,
      recent: recent ?? this.recent,
      factBlock: factBlock ?? this.factBlock,
      narrativeBudget: narrativeBudget ?? this.narrativeBudget,
    );
  }
}

/// 五个可选钩子。全部为 null 时行为与改造前完全一致。
class CompactionHooks {
  const CompactionHooks({
    this.decide,
    this.rewritePrompt,
    this.summarize,
    this.rewriteSummary,
    this.onEvicted,
  });

  /// 返回 false 可**跳过**本次压缩；返回 null/true 沿用默认判定。
  final bool? Function(CompactionContext ctx)? decide;

  /// 改写默认摘要指令（返回值即最终指令）。
  final String Function(CompactionContext ctx, String defaultPrompt)? rewritePrompt;

  /// 完全接管摘要调用：给出指令、拿回摘要正文。
  /// 一旦提供，内部不再调用 `llm.chat`。
  final Future<String> Function(CompactionContext ctx, String prompt)? summarize;

  /// 后处理摘要正文（在落盘前调用）。
  final String Function(CompactionContext ctx, String summary)? rewriteSummary;

  /// 被淘汰消息的去向。提供时**替代**默认的长期记忆沉淀。
  final void Function(CompactionContext ctx, List<Map<String, dynamic>> evicted)? onEvicted;

  /// 空钩子：全部走默认行为。
  static const CompactionHooks none = CompactionHooks();
}
