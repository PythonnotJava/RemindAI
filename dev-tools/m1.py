import io

# ── 1. ModelCard 类型 ──
p = 'src/core/types.ts'
s = io.open(p, encoding='utf-8').read()

old = """export interface ModelCard {
  id: string;
  name: string;
  protocol: LlmProtocol;
  baseUrl: string;
  apiKey: string;
  modelId: string;
  /** 0 表示未知，由运行时自学习 */
  contextWindow: number;
  /** 0 表示使用默认 */
  maxOutputTokens: number;
  isDefault?: boolean;
  sortIndex: number;
}"""
new = """export interface ModelCard {
  id: string;
  name: string;
  /** 供应商，选填；空 = 未知 */
  provider?: string;
  /**
   * 头像。可以是 data URL（导入的图片）或单个 emoji/字符；
   * 空则用名称首字符兜底。
   */
  avatar?: string;
  protocol: LlmProtocol;
  baseUrl: string;
  apiKey: string;
  modelId: string;
  /** 上下文窗口，默认 1,000,000 */
  contextWindow: number;
  /** 最大输出 token，默认 128,000 */
  maxOutputTokens: number;
  isDefault?: boolean;
  sortIndex: number;
}

/** 新模型卡的默认值：大窗口 + 大输出，符合当前主流模型的量级 */
export const MODEL_CARD_DEFAULTS = {
  contextWindow: 1_000_000,
  maxOutputTokens: 128_000,
} as const;"""
assert old in s, 'ModelCard anchor missing'
s = s.replace(old, new, 1)

# ── 2. Settings：画图模型改成「选一张模型卡」 ──
s = s.replace(
    """  /** 画图模型卡：和对话模型卡分开，因为 base URL 与模型 id 通常不同 */
  imageCards: import('@/image/gen').ImageCard[];
  /** 当前启用哪张画图卡；空 = 不启用画图 */
  activeImageCardId: string;
  /**
   * 主模型兜底：没配画图模型时，用当前对话模型去画。
   * 只有当对话模型本身支持出图（如 Gemini 图像模型）时才有效。
   */
  imageFallbackToMain: boolean;""",
    """  /**
   * 画图用哪张模型卡；空 = 不启用画图。
   *
   * 不再单独维护「画图模型卡」列表 —— 模型卡本身就是模型配置，
   * 再开一套只是让用户重复填一遍 base URL 和 key。
   */
  imageModelCardId: string;""",
)

io.open(p, 'w', encoding='utf-8', newline='\n').write(s)
print('types updated')

# ── 3. store 默认值 ──
p2 = 'src/state/store.ts'
t = io.open(p2, encoding='utf-8').read()
t = t.replace(
    "  imageCards: [],\n  activeImageCardId: '',\n  imageFallbackToMain: false,",
    "  imageModelCardId: '',",
)
io.open(p2, 'w', encoding='utf-8', newline='\n').write(t)
print('store defaults updated')
