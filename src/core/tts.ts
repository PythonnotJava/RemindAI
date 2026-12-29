// 语音朗读：按当前选定的引擎分发。
//
// 两个引擎差别很大：
//   system  —— 浏览器 SpeechSynthesis，离线、即时，音色取决于系统
//   volcano —— 火山引擎 HTTP 合成，音色好，但依赖网络和凭据
//
// 统一返回 { ok, error }，调用方据此决定要不要弹通知 ——
// 语音失败绝不能静默，否则用户会以为软件坏了。

import { call } from '@/ui/api';
import { isTtsAvailable, speak as speakSystem } from '@/core/system';
import { useApp } from '@/state/store';

export interface SpeakResult {
  ok: boolean;
  error?: string;
  /** 火山失败后回退到了系统语音（调用方可据此提示一次） */
  fellBackTo?: 'system';
}

/** 正在播放的火山音频，切句时先停掉上一句 */
let currentAudio: HTMLAudioElement | null = null;

export function stopTts(): void {
  if (currentAudio) {
    currentAudio.pause();
    currentAudio = null;
  }
  // 火山那条路是 Rust 在播，也要一起停
  void call('stop_audio').catch(() => undefined);
}

/**
 * 用当前引擎朗读一段文本。
 *
 * 不抛异常，全部转成 { ok, error } —— 语音是附属功能，
 * 失败不该打断主流程，但必须让用户看到原因。
 */
export async function speakWithEngine(text: string): Promise<SpeakResult> {
  const pet = useApp.getState().settings.pet;
  const body = text.trim();
  if (!body) return { ok: true };
  if (pet.ttsEngine === 'none') return { ok: true };

  // —— 系统引擎 ——
  if (pet.ttsEngine === 'system') {
    if (!isTtsAvailable()) {
      return { ok: false, error: '当前系统不支持语音合成（缺少 speechSynthesis）' };
    }
    try {
      await speakSystem(body, { rate: pet.speechRate, volume: pet.loudness });
      return { ok: true };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  }

  // —— 火山引擎 ——
  if (!pet.volcanoApiKey.trim()) {
    return { ok: false, error: '还没填火山引擎的 API Key' };
  }
  if (!pet.volcanoVoiceType.trim()) {
    return { ok: false, error: '还没填火山引擎的音色（speaker）' };
  }

  let volcanoError = '';

  // 网络层的 TLS 抖动很常见（unexpected end of file / connection reset），
  // 重试一次往往就好了，所以别一次失败就宣告失败。
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const dataRoot = await call<string>('get_root_dir').catch(() => '');
      const got = await call<{ path: string; bytes: number }>('tts_volcano', {
        apiKey: pet.volcanoApiKey.trim(),
        voiceType: pet.volcanoVoiceType.trim(),
        text: body,
        // 设置里的 -50~100 刻度换算成 0.5~2 倍速
        speed: Math.max(0.2, 1 + pet.speechRate / 100),
        loudness: Math.max(0, 1 + pet.loudness / 100),
        dataRoot,
      });

      if (!got?.path) {
        volcanoError = '火山没有返回音频文件';
      } else if (!got.bytes) {
        volcanoError = '火山返回了空音频';
      } else {
        stopTts();
        // 交给 Rust 原生播放：webview 的 <audio> 在这环境解不了音频源
        // 已合成的语音播放失败时不重复请求收费的合成接口。
        try {
          await call('play_audio', { path: got.path });
        } catch (e) {
          volcanoError = e instanceof Error ? e.message : String(e);
          break;
        }
        return { ok: true };
      }
    } catch (e) {
      volcanoError = e instanceof Error ? e.message : String(e);
    }

    if (!/HTTP (429|502|503|504)\b|tls connection init failed|connection refused|dns/i.test(volcanoError)
        || /certificate|证书/i.test(volcanoError)) break;
    if (attempt === 1) await new Promise((r) => setTimeout(r, 1500));
  }

  // 火山彻底不可用时退回系统语音：宁可音色差一点，也比点了没声强。
  if (isTtsAvailable()) {
    try {
      await speakSystem(body, { rate: pet.speechRate, volume: pet.loudness });
      return { ok: true, fellBackTo: 'system' } as SpeakResult;
    } catch {
      /* 系统语音也失败，往下走报原始错误 */
    }
  }

  return { ok: false, error: volcanoError || '语音合成失败' };
}
