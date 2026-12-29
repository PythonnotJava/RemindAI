import { expect, it, vi } from 'vitest';
import { speakWithEngine } from './tts';

const { call } = vi.hoisted(() => ({ call: vi.fn() }));
vi.mock('@/ui/api', () => ({ call }));
vi.mock('@/core/system', () => ({ isTtsAvailable: () => false, speak: vi.fn() }));
vi.mock('@/state/store', () => ({ useApp: { getState: () => ({ settings: { pet: {
  ttsEngine: 'volcano', volcanoApiKey: 'key', volcanoVoiceType: 'voice', speechRate: 0, loudness: 0,
} } }) } }));

it.each([['play_audio', 'connection refused'], ['tts_volcano', 'HTTP 401']])(
  '%s 失败不重复调用合成接口', async (failed, error) => {
    call.mockReset().mockImplementation(async (cmd: string) => {
      if (cmd === failed) throw new Error(error);
      if (cmd === 'tts_volcano') return { path: 'test', bytes: 1 };
      return '';
    });
    expect(await speakWithEngine('test')).toEqual({ ok: false, error });
    expect(call.mock.calls.filter(([cmd]) => cmd === 'tts_volcano')).toHaveLength(1);
  });
