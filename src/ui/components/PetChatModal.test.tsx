import { describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

// 一起聊天的对话框：静态渲染能验证结构（输入框、朗读、退出都在），
// 交互部分（发消息、TTS）依赖真实环境，不在这里跑。

vi.mock('@tauri-apps/api/core', () => ({ invoke: async () => null }));
vi.mock('@tauri-apps/api/event', () => ({ listen: async () => () => {} }));
vi.mock('@/ui/api', () => ({ call: async () => null, api: {} }));
vi.mock('@/core/tts', () => ({
  speakWithEngine: async () => ({ ok: true }),
  stopTts: () => {},
}));
vi.mock('@/llm/client', () => ({
  streamWithRecovery: async function* () {
    yield { type: 'done', text: '' };
  },
}));
vi.mock('@/state/store', () => {
  const state = {
    settings: {
      pet: {
        ttsEngine: 'none',
        ttsMaxLength: 80,
        speechRate: 0,
        loudness: 0,
        personality: '',
        modelCardId: '',
      },
    },
    modelCards: [],
    toast: () => {},
  };
  // 组件里既用 useApp(selector) 也用 useApp.getState()
  const useApp: any = (sel?: any) => (sel ? sel(state) : state);
  useApp.getState = () => state;
  return { useApp };
});

vi.mock('@/core/pet_prompt', () => ({ petSystemPrompt: () => 'system' }));

const { PetChatModal } = await import('./PetChatModal');

const html = (): string =>
  renderToStaticMarkup(createElement(PetChatModal, { onClose: () => {} }));

describe('一起聊天对话框（galgame 布局）', () => {
  it('是通栏对话条 + 舞台留白，而不是居中卡片', () => {
    const h = html();
    expect(h).toContain('petchat-bar');
    expect(h).toContain('petchat-mask');
    expect(h).toContain('petchat-stage');
    expect(h).not.toContain('class="petchat"');
  });

  it('有输入框、发送、退出、朗读、记录', () => {
    const h = html();
    expect(h).toContain('textarea');
    expect(h).toContain('petchat-close');
    expect(h).toContain('petchat-input');
    expect(h).toContain('朗读这一句');
    expect(h).toContain('对话记录');
  });

  it('对话框自己不再挂 Live2D 实例', () => {
    // 曾经这里画了第二个画布，结果是关掉聊天后桌宠直接消失。
    // 立绘由桌宠自己放大挪到舞台上，所以这里不该出现 canvas。
    expect(html()).not.toContain('<canvas');
  });
});
