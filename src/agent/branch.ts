// 分叉分支用的「上下文转写」：把父会话整段对话压成一份有界的纯文本，
// 交给摘要模型生成分支要继承的上下文摘要。
//
// 为什么不直接把完整 wire 消息丢给摘要模型：一个长会话可能有上万次工具调用，
// renderForSummary 会把每次调用都铺成一行 → 摘要请求本身就爆窗口。
// 这里只留：用户消息、助手正文（各截断），以及每轮用到的工具名（不带参数/结果）。

import type { Message } from '@/core/types';

const USER_CHARS = 3000;
const ASSISTANT_CHARS = 2500;
const MAX_TOOL_NAMES = 16;

/** 整份转写文本的字符上限（约 7 万 token；留足余量给模型窗口） */
export const BRANCH_TRANSCRIPT_LIMIT = 160_000;

function clip(text: string, max: number): string {
  const t = text.trim();
  return t.length > max ? `${t.slice(0, max)}…` : t;
}

/** 生成给摘要模型的会话转写（有界：超限时保留头部目标 + 尾部最近进展，中间省略） */
export function renderBranchTranscript(
  messages: Message[],
  limit = BRANCH_TRANSCRIPT_LIMIT,
): string {
  const blocks: string[] = [];
  for (const m of messages) {
    if (m.role === 'user') {
      const text = clip(m.content ?? '', USER_CHARS);
      if (text) blocks.push(`【用户】${text}`);
    } else if (m.role === 'assistant') {
      const text = clip(m.content ?? '', ASSISTANT_CHARS);
      if (text) blocks.push(`【助手】${text}`);
      const calls = m.toolCalls ?? [];
      if (calls.length > 0) {
        const counts = new Map<string, number>();
        for (const tc of calls) counts.set(tc.name, (counts.get(tc.name) ?? 0) + 1);
        const parts: string[] = [];
        let i = 0;
        for (const [name, n] of counts) {
          if (i >= MAX_TOOL_NAMES) {
            parts.push(`等 ${counts.size} 种`);
            break;
          }
          parts.push(n > 1 ? `${name}×${n}` : name);
          i++;
        }
        blocks.push(`【工具调用】${parts.join('、')}（共 ${calls.length} 次）`);
      }
    }
  }
  if (blocks.length === 0) return '';

  const full = blocks.join('\n');
  if (full.length <= limit) return full;

  // 头部留给目标/背景，尾部留给最近进展；中间最早的细节省略掉
  const headBudget = Math.floor(limit * 0.35);
  let hEnd = 0;
  let hLen = 0;
  while (hEnd < blocks.length) {
    const add = blocks[hEnd]!.length + (hEnd ? 1 : 0);
    if (hLen + add > headBudget) break;
    hLen += add;
    hEnd++;
  }
  const tailBudget = limit - headBudget;
  let tStart = blocks.length;
  let tLen = 0;
  while (tStart > hEnd) {
    const add = blocks[tStart - 1]!.length + (tStart < blocks.length ? 1 : 0);
    if (tLen + add > tailBudget) break;
    tLen += add;
    tStart--;
  }
  const head = blocks.slice(0, hEnd).join('\n');
  const tail = blocks.slice(tStart).join('\n');
  const skipped = tStart - hEnd;
  return `${head}${head ? '\n' : ''}…（中间省略 ${skipped} 段较早的对话）…\n${tail}`;
}