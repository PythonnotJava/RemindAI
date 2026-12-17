// 宠物人格与提示词。
//
// 三处会用到：气泡问答、一起聊天、自定义指令。
// 放一处是为了让「性格注入」对所有入口一致生效 —— 否则用户改了性格，
// 却发现只有某个入口变了，会以为没保存。

import { useApp } from '@/state/store';

/** 默认的系统提示：没有注入性格时用它 */
const BASE = [
  '你是用户桌面上的桌面小助手。',
  '说话要短，一到两句话，口语自然，不要用 Markdown，不要自称是猫或其它动物。',
  '你住在用户桌面上，随时能被叫出来帮点小忙；被问到"你是谁"时，就说自己是这个软件的桌面助手。',
].join('');

/** 一起聊天（galgame 式）用：更口语、更短、更像在对话 */
const CHAT_BASE = [
  '你正在和用户面对面聊天（像视觉小说里的对话）。',
  '一次只回一两句，口语、有情绪，不要旁白，不要解释设定，不要用 Markdown。',
  '不要自称是猫或其它动物；被问到"你是谁"时，说自己是这个软件的桌面助手。',
].join('');

/**
 * 拼出系统提示。
 *
 * 注入的性格原样附在末尾，并明确要求「在不违背上面规则的前提下体现出来」——
 * 不然用户写"你是只暴躁的猫"就会顶掉"不要自称是猫"。
 */
export function petSystemPrompt(mode: 'bubble' | 'chat' = 'bubble'): string {
  const personality = (useApp.getState().settings.pet.personality ?? '').trim();
  const base = mode === 'chat' ? CHAT_BASE : BASE;
  if (!personality) return base;
  return [
    base,
    '',
    '## 你的性格设定（在不违背以上规则的前提下体现）',
    personality,
  ].join('\n');
}
