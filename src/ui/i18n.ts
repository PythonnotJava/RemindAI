// 国际化的 React 绑定。
//
// 核心字典在 core/i18n.ts（纯函数，可测）。这里只负责把它接到 React：
// 语言切换时让所有用到 t() 的组件重新渲染。

import { useEffect } from 'react';
import { useApp } from '@/state/store';
import { setLocale, t, getLocale, type Locale } from '@/core/i18n';

/** 取当前语言：跟随设置，设置里是 'zh' / 'en' */
export function useLocale(): Locale {
  return useApp((s) => s.settings.locale);
}

/**
 * 在根组件调用一次，把设置里的语言同步到字典。
 */
export function useSyncLocale(): void {
  const locale = useLocale();
  useEffect(() => {
    setLocale(locale);
    // 顺便把 <html lang> 对上，便于样式与无障碍
    document.documentElement.lang = locale === 'en' ? 'en' : 'zh-CN';
  }, [locale]);
}

/**
 * 翻译函数 hook。
 *
 * 订阅 locale 是为了让语言切换时组件重渲染——
 * 只读模块级变量的 t() 本身不会触发更新。
 */
export function useT(): (key: string, params?: Record<string, string | number>) => string {
  // 订阅 locale：值变化 → 组件重渲染 → t() 读到新语言
  useLocale();
  return t;
}

/** 非组件环境使用 */
export { t, getLocale };
export type { Locale };

/**
 * 把预算续期的原因编码翻译成一句话。
 *
 * `extended` 这个码带一个 `dims` 参数（如 `turns/toolCalls`），
 * 需要把每个维度名也翻译出来再拼起来 —— 直接在逻辑层拼中文会漏掉语言切换。
 */
export function translateExtendReason(
  tr: (key: string, params?: Record<string, string | number>) => string,
  info: { reasonCode: string; reasonParams?: Record<string, string | number> },
): string {
  const params = { ...(info.reasonParams ?? {}) };

  if (info.reasonCode === 'extended' && typeof params.dims === 'string') {
    const translated = params.dims
      .split('/')
      .map((d) => tr(`loop.extend.dims.${d}`))
      .join(' / ');
    params.dims = translated;
  }

  return tr(`loop.extend.${info.reasonCode}`, params);
}
