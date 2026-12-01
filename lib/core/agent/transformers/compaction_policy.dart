/// 压缩策略参数：**意图 → 派生 → 溯源**（Intent / Derive / Trace）。
///
/// 解决三个问题：
/// 1. **假旋钮**：`summaryMaxTokens` 之前声明了却从没被读过；十几个 `static const`
///    连旋钮都不算。
/// 2. **旋钮太多**：宿主面对 14 个裸参数无法判断该调哪个。
/// 3. **不可解释**：出了问题只能读 1574 行实现，没人说得清"为什么这次是 600 字"。
///
/// 设计：宿主只声明 3 个**意图**（模型能吃多少 / 多久压一次 / 保真到什么程度），
/// 其余 12 个数值由 [derive] 一张显式表算出，每个值都带 [DerivedValue.source]。
/// `balanced` 一列**逐字等于改造前的取值**，因此这是一次纯增量重构。
library;

/// 保真档位：越高越不容易丢事实，代价是摘要更长、压缩更浅。
enum FidelityLevel {
  /// 极限省 token：摘要短、尾巴薄。适合短会话或成本敏感场景。
  compact,

  /// 默认档：等于改造前的全部取值。
  balanced,

  /// 高保真：摘要更长、尾巴更厚、工具结果留得更多。适合长任务/关键工程。
  faithful,
}

/// 压缩节奏意图：决定触发比例。
enum CompactionCadence {
  /// 尽量晚压（省摘要钱，但历史重发更贵）。
  rare,

  /// 默认。
  normal,

  /// 尽量早压（历史重发便宜，但摘要次数多）。
  eager,
}

/// 一个派生值 + 它的来历（供 UI / 日志直接展示）。
class DerivedValue {
  const DerivedValue(this.value, this.source);

  final num value;

  /// 人话版的推导依据，例如 `fidelity=balanced → 600 字`。
  final String source;

  @override
  String toString() => '$value（$source）';
}

/// 压缩策略参数集合。不可变，用 [copyWith] 派生新实例。
class CompactionPolicy {
  const CompactionPolicy({
    required this.fidelity,
    required this.cadence,
    required this.contextWindow,
    required this.outputReserve,
    required this.thresholdRatio,
    required this.safetyMarginTokens,
    required this.keepRecentTurns,
    required this.tailBudgetRatio,
    required this.tailSoftCeilingFactor,
    required this.toolResultChars,
    required this.toolHeadChars,
    required this.toolTailChars,
    required this.summaryInputLimit,
    required this.summaryChunkTokens,
    required this.narrativeBaseChars,
    required this.narrativeFloorChars,
    required this.narrativeCeilingChars,
    required this.perFactChars,
    required this.factBlockChars,
    required this.cacheAlignedSummary,
    required this.factsEnabled,
  });

  final FidelityLevel fidelity;
  final CompactionCadence cadence;
  final int contextWindow;
  final int outputReserve;

  /// 触发比例（相对「可用输入」= 窗口 − 输出预留）。
  final double thresholdRatio;

  /// 阈值封顶余量：阈值不得超过「可用输入 − 该值」。
  final int safetyMarginTokens;

  final int keepRecentTurns;
  final double tailBudgetRatio;
  final double tailSoftCeilingFactor;

  /// 单个工具结果超过该字符数即原地缩减。
  final int toolResultChars;
  final int toolHeadChars;
  final int toolTailChars;

  /// 摘要请求自身的输入上限（超过走分块滚动摘要）。
  final int summaryInputLimit;
  final int summaryChunkTokens;

  /// 叙述层基准字数（原「600 字」就落在这里）。
  final int narrativeBaseChars;

  /// 叙述层下限（事实少时收紧到这里，但不低于它）。
  final int narrativeFloorChars;

  /// 叙述层上限（事实多时放宽到这里，但不超过它）。
  final int narrativeCeilingChars;

  /// 每条事实给叙述层追加的字数（用于衔接上下文，不是复述事实本身）。
  final int perFactChars;

  /// 事实账本自身的字符上限（超了按分数淘汰，见 SummaryBudget）。
  final int factBlockChars;

  final bool cacheAlignedSummary;

  /// 是否启用事实账本（确定性抽取，不占叙述预算）。
  final bool factsEnabled;

  /// 叙述层字数预算：事实越多，允许写得越长。
  int narrativeBudget(int factCount) {
    final raw = narrativeBaseChars + factCount * perFactChars;
    if (raw < narrativeFloorChars) return narrativeFloorChars;
    if (raw > narrativeCeilingChars) return narrativeCeilingChars;
    return raw;
  }

  /// 逐项溯源。UI 可直接渲染成"为什么是这个值"。
  Map<String, DerivedValue> trace() {
    final fid = 'fidelity=${fidelity.name}';
    final cad = 'cadence=${cadence.name}';
    return {
      'thresholdRatio': DerivedValue(thresholdRatio, '$cad → 比例'),
      'safetyMarginTokens': DerivedValue(safetyMarginTokens, '$fid → 余量'),
      'keepRecentTurns': DerivedValue(keepRecentTurns, '$fid → 保留轮数'),
      'tailBudgetRatio': DerivedValue(tailBudgetRatio, '$fid → 尾巴预算'),
      'toolResultChars': DerivedValue(toolResultChars, '$fid → 工具结果上限'),
      'summaryInputLimit': DerivedValue(summaryInputLimit, 'contextWindow → 分块输入上限'),
      'summaryChunkTokens': DerivedValue(summaryChunkTokens, 'contextWindow → 单块预算'),
      'narrativeBaseChars': DerivedValue(narrativeBaseChars, '$fid → 叙述基准字数'),
      'narrativeFloorChars': DerivedValue(narrativeFloorChars, '$fid → 叙述下限'),
      'narrativeCeilingChars': DerivedValue(narrativeCeilingChars, '$fid → 叙述上限'),
      'perFactChars': DerivedValue(perFactChars, '$fid → 每条事实追加字数'),
      'factBlockChars': DerivedValue(factBlockChars, '$fid → 账本字符上限'),
      'cacheAlignedSummary': DerivedValue(cacheAlignedSummary ? 1 : 0, 'cadence → 是否复用前缀'),
    };
  }

  CompactionPolicy copyWith({
    FidelityLevel? fidelity,
    CompactionCadence? cadence,
    int? contextWindow,
    int? outputReserve,
  }) {
    return CompactionPolicy.derive(
      fidelity: fidelity ?? this.fidelity,
      cadence: cadence ?? this.cadence,
      contextWindow: contextWindow ?? this.contextWindow,
      outputReserve: outputReserve ?? this.outputReserve,
      cacheAlignedSummary: cacheAlignedSummary,
      factsEnabled: factsEnabled,
    );
  }

  /// 从「意图」派生出全部数值。**唯一的推导入口**，不要绕过它手写数字。
  factory CompactionPolicy.derive({
    FidelityLevel fidelity = FidelityLevel.balanced,
    CompactionCadence cadence = CompactionCadence.normal,
    required int contextWindow,
    required int outputReserve,
    bool cacheAlignedSummary = true,
    bool factsEnabled = true,
    /// 旧参数的兼容入口：显式保留轮数优先于保真档位
    int? keepRecentTurnsOverride,

    /// 旧参数 `summaryMaxTokens` 的兼容入口：映射为叙述层字符上限
    int? narrativeCeilingOverride,
  }) {
    // ① 节奏 → 触发比例
    final thresholdRatio = switch (cadence) {
      CompactionCadence.rare => 0.60,
      CompactionCadence.normal => 0.45,
      CompactionCadence.eager => 0.35,
    };

    // ② 保真档位 → 其余全部
    final (
      keepRecentTurns,
      tailRatio,
      toolChars,
      toolHead,
      toolTail,
      narrativeBase,
      narrativeFloor,
      narrativeCeiling,
      perFact,
      factBlock,
      margin,
    ) = switch (fidelity) {
      FidelityLevel.compact => (2, 0.15, 3000, 300, 300, 300, 240, 500, 20, 800, 4000),
      FidelityLevel.balanced => (4, 0.25, 5000, 400, 400, 600, 450, 900, 25, 1200, 8000),
      FidelityLevel.faithful => (6, 0.35, 8000, 600, 600, 1200, 900, 2000, 30, 2000, 12000),
    };

    // ③ 窗口 → 摘要分块预算（保持与 128K 基准同比例）
    final scale = contextWindow <= 0 ? 1.0 : contextWindow / 128000.0;

    return CompactionPolicy(
      fidelity: fidelity,
      cadence: cadence,
      contextWindow: contextWindow,
      outputReserve: outputReserve,
      thresholdRatio: thresholdRatio,
      safetyMarginTokens: margin,
      keepRecentTurns: keepRecentTurnsOverride ?? keepRecentTurns,
      tailBudgetRatio: tailRatio,
      tailSoftCeilingFactor: 1.5,
      toolResultChars: toolChars,
      toolHeadChars: toolHead,
      toolTailChars: toolTail,
      summaryInputLimit: (24000 * scale).round().clamp(4000, 24000),
      summaryChunkTokens: (16000 * scale).round().clamp(2000, 16000),
      narrativeBaseChars: narrativeBase,
      narrativeFloorChars: narrativeFloor,
      narrativeCeilingChars: narrativeCeilingOverride ?? narrativeCeiling,
      perFactChars: perFact,
      factBlockChars: factBlock,
      cacheAlignedSummary: cacheAlignedSummary,
      factsEnabled: factsEnabled,
    );
  }

  /// 兼容旧调用：不传 policy 时按「改造前的取值」构造，行为逐字不变。
  factory CompactionPolicy.legacy({
    required int contextWindow,
    required int outputReserve,
    int keepRecentTurns = 4,
    bool cacheAlignedSummary = true,
  }) {
    return CompactionPolicy.derive(
      fidelity: FidelityLevel.balanced,
      cadence: CompactionCadence.normal,
      contextWindow: contextWindow,
      outputReserve: outputReserve,
      cacheAlignedSummary: cacheAlignedSummary,
      keepRecentTurnsOverride: keepRecentTurns,
    );
  }

  /// 从设置里的字符串构造策略。
  ///
  /// 两个意图都是默认值时返回 **null** —— 让压缩器沿用内部的兼容映射
  /// （这样已装好的用户行为完全不变，只有主动改过设置才切到派生路径）。
  static CompactionPolicy? fromSettingsOrNull({
    required int contextWindow,
    required int outputReserve,
    String? fidelityName,
    String? cadenceName,
  }) {
    final fidelity = parseFidelity(fidelityName);
    final cadence = parseCadence(cadenceName);
    if (fidelity == FidelityLevel.balanced &&
        cadence == CompactionCadence.normal) {
      return null;
    }
    return CompactionPolicy.derive(
      fidelity: fidelity,
      cadence: cadence,
      contextWindow: contextWindow,
      outputReserve: outputReserve,
    );
  }

  /// 宽松解析：无法识别时回落到默认档位，绝不抛错。
  static FidelityLevel parseFidelity(String? name) {
    return switch (name) {
      'compact' => FidelityLevel.compact,
      'faithful' => FidelityLevel.faithful,
      _ => FidelityLevel.balanced,
    };
  }

  /// 宽松解析：无法识别时回落到默认节奏。
  static CompactionCadence parseCadence(String? name) {
    return switch (name) {
      'rare' => CompactionCadence.rare,
      'eager' => CompactionCadence.eager,
      _ => CompactionCadence.normal,
    };
  }
}
