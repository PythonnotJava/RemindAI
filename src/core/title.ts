// 会话标题：按第一句话自动起名。
//
// 为什么不用模型生成：起标题要快、要免费、要可预测。多一次请求既慢又花钱，
// 而"第一句话最有信息量"这件事九十以上都成立。所以做确定性启发式，规则只有
// 三条：去掉客套、按标点断句、超长截断。

/** 开头的客套/指令词——删掉之后才是"用户到底要什么" */
const LEADING_FILLER = [
  /^(?:麻烦|劳驾|辛苦)?(?:你|您)?(?:帮我|帮忙|帮|给我|替我)/,
  /^(?:请|麻烦|辛苦)(?:你|您)?(?:帮我|帮忙)?/,
  /^(?:我想|我需要|我要|想要|想要你)/,
  /^(?:能不能|可不可以|能否|可以|能)/,
  /^(?:先|just|please)\s*/i,
];

/** 结尾的语气词，留着标题会显得拖沓 */
const TRAILING_NOISE = /[。！？!?，,、；;：:\s…··]+$/;

function stripMarkdown(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, ' ') // 代码块
    .replace(/`([^`]+)`/g, '$1')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ') // 图片
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1') // 链接留文字
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/[*_~>]+/g, ' ');
}

export interface AutoTitleOptions {
  /** 最多保留多少个字符（中日韩按 1 个算） */
  maxChars?: number;
  /** 实在取不出内容时的兜底（一般是"新对话"） */
  fallback?: string;
}

/**
 * 从第一句用户输入里取出会话标题。
 *
 * 规则：
 *   1. 斜杠命令 → 取命令后的描述（`/skill-cti 写个通知` → `写个通知`）；
 *      没有描述就退回命令名本身
 *   2. 去掉开头的客套（帮我/请/我想…）与 markdown 噪音
 *   3. 按第一个句末标点断句（这样"帮我做个表。再画个图"取前半句）
 *   4. 超过 maxChars 就截断加省略号
 */
export function autoTitle(raw: string, opts: AutoTitleOptions = {}): string {
  const maxChars = opts.maxChars ?? 18;
  const fallback = opts.fallback ?? '新对话';

  let text = (raw ?? '').trim();
  if (!text) return fallback;

  // 1) 斜杠命令
  if (text.startsWith('/')) {
    const [label, ...rest] = text.split(/\s+/);
    const desc = rest.join(' ').trim();
    if (!desc) return (label ?? '').slice(0, maxChars) || fallback;
    text = desc;
  }

  // 2) 清洗 + 去客套（可能叠了好几层，比如"麻烦你帮我写…"）
  text = stripMarkdown(text).replace(/\s+/g, ' ').trim();
  for (let i = 0; i < 3; i++) {
    let changed = false;
    for (const re of LEADING_FILLER) {
      const next = text.replace(re, '').trim();
      if (next !== text && next.length > 0) {
        text = next;
        changed = true;
      }
    }
    if (!changed) break;
  }

  // 3) 断句：只取第一句（逗号不算，否则"帮我分析这个表格"会被切成"分析这个表格"）
  const sentenceEnd = text.search(/[。！？!?；;\n]/);
  if (sentenceEnd > 0 && sentenceEnd <= maxChars * 2) {
    text = text.slice(0, sentenceEnd);
  }

  text = text.replace(TRAILING_NOISE, '').trim();
  // 只剩客套词（"帮我""请"）或者短到一个字，等于没内容
  if (!text || [...text].length < 2) return fallback;
  if (/^(?:帮我|帮忙|帮|给我|请|麻烦|我想|我要|看看|试试)$/.test(text)) return fallback;

  // 4) 截断
  const chars = [...text];
  if (chars.length > maxChars) {
    return `${chars.slice(0, maxChars).join('')}…`;
  }
  return text;
}
