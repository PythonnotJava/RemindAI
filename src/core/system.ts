// 系统集成：系统通知 + 语音合成（TTS）。
//
// V1 用 local_notifier（Windows Toast）和 PowerShell System.Speech。
// V2 改用 Web 平台原生 API：
// - 通知：WebView2 支持 Notification API，效果等同系统 Toast
// - TTS：Web Speech API 的 speechSynthesis，自带系统语音，无需额外进程
//
// 这样省掉了两个平台专用依赖，且跨平台行为一致。

// ───────────────────────────── 通知 ─────────────────────────────

let permissionRequest: Promise<boolean> | undefined;

/** 请求通知权限。只在用户交互后调用，否则浏览器会拒绝。 */
export async function ensureNotifyPermission(): Promise<boolean> {
  if (typeof window === 'undefined' || !('Notification' in window)) return false;
  if (Notification.permission === 'granted') return true;
  if (Notification.permission === 'denied') return false;
  if (permissionRequest) return permissionRequest;
  try {
    permissionRequest = Notification.requestPermission().then(p => p === 'granted');
    return await permissionRequest;
  } catch {
    return false;
  } finally {
    permissionRequest = undefined;
  }
}

export interface NotifyOptions {
  title: string;
  body: string;
  /** 即使窗口在前台也弹出 */
  force?: boolean;
}

/**
 * 发一条系统通知。
 *
 * 默认只在窗口失去焦点时弹——用户正盯着界面时再弹一遍是干扰。
 */
export async function notify(opts: NotifyOptions): Promise<void> {
  const inForeground = () => !document.hidden && document.hasFocus();
  if (!opts.force && inForeground()) return;

  const granted = await ensureNotifyPermission();
  if (!granted || (!opts.force && inForeground())) return;

  try {
    // 正文太长会截断显示，这里主动截到 200 字
    const body = opts.body.length > 200 ? `${opts.body.slice(0, 200)}…` : opts.body;
    new Notification(opts.title, { body, silent: false });
  } catch {
    // 通知失败不影响主流程
  }
}

// ───────────────────────────── TTS ─────────────────────────────


export interface TtsOptions {
  rate: number; // -50 ~ 100（与 V1 的刻度一致）
  volume: number; // -50 ~ 100
  lang?: string;
}

let speaking = false;

/** 是否有可用的语音合成 */
export function isTtsAvailable(): boolean {
  return typeof window !== 'undefined' && 'speechSynthesis' in window;
}

/**
 * 朗读一段文本。
 *
 * 把 V1 的 -50~100 刻度映射到 Web Speech 的 0.1~10 倍速：
 * 0 对应 1.0（正常语速），100 对应约 2.0，-50 对应约 0.6。
 */
export async function speak(text: string, opts: TtsOptions): Promise<void> {
  if (!isTtsAvailable() || !text.trim()) return;

  // 同一时间只允许一句，避免多段叠着念
  if (speaking) {
    window.speechSynthesis.cancel();
    speaking = false;
  }

  const utter = new SpeechSynthesisUtterance(text);
  utter.rate = clampNum(1 + opts.rate / 100, 0.1, 10);
  utter.volume = clampNum(1 + opts.volume / 100, 0, 1);
  utter.lang = opts.lang === 'en' ? 'en-US' : 'zh-CN';

  // 优先选中文语音
  const voices = window.speechSynthesis.getVoices();
  const preferred =
    voices.find((v) => v.lang.startsWith(utter.lang ?? 'zh')) ??
    voices.find((v) => /chinese|中文|zh/i.test(v.name));
  if (preferred) utter.voice = preferred;

  speaking = true;
  await new Promise<void>((resolve) => {
    utter.onend = () => {
      speaking = false;
      resolve();
    };
    utter.onerror = () => {
      speaking = false;
      resolve();
    };
    window.speechSynthesis.speak(utter);
    // 兜底：某些环境 onend 不触发
    setTimeout(() => {
      if (speaking) {
        speaking = false;
        resolve();
      }
    }, Math.max(3000, text.length * 220));
  });
}


/**
 * 按阈值决定是否朗读。
 *
 * 与 V1 一致：短回复念出来，长回复只显示气泡——
 * 长文本朗读既费时又吵。
 */
export function shouldSpeak(text: string, maxLength: number): boolean {
  return text.trim().length > 0 && text.trim().length <= maxLength;
}

function clampNum(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}
