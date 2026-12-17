import { beforeEach, describe, expect, it, vi } from 'vitest';

// 「性格注入」是这次新加的：默认空、注入后要生效、且不能顶掉基本规则。
// 三处入口（气泡 / 一起聊天 / 自定义指令）共用同一份提示词，所以直接测它。

let personality = '';

vi.mock('@/state/store', () => ({
  useApp: {
    getState: () => ({ settings: { pet: { personality } } }),
  },
}));

const { petSystemPrompt } = await import('@/core/pet_prompt');

beforeEach(() => {
  personality = '';
});

describe('宠物系统提示词', () => {
  it('默认不注入性格：只给基础规则', () => {
    const p = petSystemPrompt('bubble');
    expect(p).toContain('桌面小助手');
    expect(p).not.toContain('性格设定');
  });

  it('注入后附在末尾，并带上「不违背以上规则」的约束', () => {
    personality = '说话有点毒舌，但很靠谱';
    const p = petSystemPrompt('bubble');
    expect(p).toContain('说话有点毒舌，但很靠谱');
    expect(p).toContain('不违背以上规则');
    // 基础规则仍在（否则用户写「你是只猫」就会把规则顶掉）
    expect(p).toContain('不要自称是猫');
  });

  it('一起聊天用的是对话版规则（更短、口语）', () => {
    const chat = petSystemPrompt('chat');
    expect(chat).toContain('一两句');
    expect(chat).not.toBe(petSystemPrompt('bubble'));
  });

  it('空白性格等于没注入', () => {
    personality = '   \n  ';
    expect(petSystemPrompt('bubble')).not.toContain('性格设定');
  });
});
