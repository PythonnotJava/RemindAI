// 宠物的内置指令。
//
// 和用户自建指令分开存放：内置的始终存在、不可删除，
// 用户自建的追加在后面。之前把内置的塞进 customInstructions 当默认值，
// 结果用户一旦自己加过一条，默认值就再也不会出现 —— 那个模型是错的。

export interface PetInstructionItem {
  id: string;
  name: string;
  prompt: string;
  /** 内置项不可编辑/删除 */
  builtin?: boolean;
}

export const BUILTIN_PET_INSTRUCTIONS: PetInstructionItem[] = [
  {
    id: 'builtin-what',
    name: '是什么',
    prompt: '解释用户选中的这段内容是什么，用简洁直白的语言说清它指代什么。',
    builtin: true,
  },
  {
    id: 'builtin-why',
    name: '为什么',
    prompt: '解释用户选中的这段内容为什么会这样：它的成因、依据或设计理由。',
    builtin: true,
  },
  {
    id: 'builtin-how',
    name: '怎么做',
    prompt: '说明用户选中的这段内容该如何实现或操作，给出关键步骤和注意点。',
    builtin: true,
  },
];
