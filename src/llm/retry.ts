import { ContextOverflowError, isRetryableStatus } from './types';

const gateways = new Map<string, Set<() => void>>();

export function wait(ms: number, signal: AbortSignal) {
  signal.throwIfAborted();
  return new Promise<void>((resolve, reject) => {
    const stop = () => { clearTimeout(timer); reject(signal.reason); };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', stop);
      resolve();
    }, ms);
    signal.addEventListener('abort', stop, { once: true });
  });
}

// 每个网关最多两条重连同时等待首帧，普通请求不占配额。
export async function acquire(url: string, signal: AbortSignal) {
  let key = url;
  try { key = new URL(url).origin; } catch { /* 本地测试端点 */ }
  const slots = gateways.get(key) ?? new Set<() => void>();
  gateways.set(key, slots);
  while (slots.size >= 2) await wait(200, signal);
  signal.throwIfAborted();
  const release = () => {
    slots.delete(release);
    signal.removeEventListener('abort', release);
  };
  slots.add(release);
  signal.addEventListener('abort', release, { once: true });
  return release;
}

export function transient(e: Error) {
  const status = (e as Error & { status?: number }).status ?? Number(/^HTTP (\d{3})/.exec(e.message)?.[1]);
  if (status) return isRetryableStatus(status);
  if (e instanceof ContextOverflowError) return false;
  if (/certificate|invalid peer|unknown issuer|证书|invalid api key|unauthorized/i.test(e.message)) return false;
  return /close_notify|unexpected (?:end of file|eof)|timed? ?out|connection (?:failed|reset|closed|refused|aborted)|econnreset|econnrefused|enotfound|socket hang up|network error|broken pipe|os error 100\d\d|连接超时|读取响应失败|工具参数不完整/i.test(e.message);
}
