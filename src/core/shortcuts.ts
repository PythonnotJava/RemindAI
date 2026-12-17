// 快捷键绑定。
//
// V1 用 shortcuts.json 持久化，默认「区域截图 = Ctrl+Shift+S」，可在设置里改绑并可重置。
// V2 存在 settings.shortcuts 里（跟着其他设置一起持久化，少一个文件），语义一致。
//
// 组合表达式格式：`Ctrl+Shift+S`、`Alt+F1`、`Ctrl+Alt+Z`。
// 解析与匹配都是纯函数，便于测试。

export interface Combo {
  ctrl: boolean;
  shift: boolean;
  alt: boolean;
  meta: boolean;
  /** 主键，统一小写；功能键保持 F1..F12 */
  key: string;
}

const MODIFIERS = new Set(['ctrl', 'control', 'shift', 'alt', 'option', 'meta', 'cmd', 'command']);

/** 把 "Ctrl+Shift+S" 解析成结构化组合。无法解析返回 null。 */
export function parseCombo(expr: string): Combo | null {
  if (!expr || typeof expr !== 'string') return null;

  const parts = expr
    .split('+')
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length === 0) return null;

  const combo: Combo = { ctrl: false, shift: false, alt: false, meta: false, key: '' };

  for (const raw of parts) {
    const p = raw.toLowerCase();
    if (MODIFIERS.has(p)) {
      if (p === 'ctrl' || p === 'control') combo.ctrl = true;
      else if (p === 'shift') combo.shift = true;
      else if (p === 'alt' || p === 'option') combo.alt = true;
      else combo.meta = true;
      continue;
    }
    // 只允许一个非修饰键
    if (combo.key) return null;
    combo.key = normalizeKey(raw);
  }

  if (!combo.key) return null;
  return combo;
}

function normalizeKey(raw: string): string {
  const k = raw.trim();
  if (/^f\d{1,2}$/i.test(k)) return k.toUpperCase();
  if (k.length === 1) return k.toLowerCase();
  // Space / Escape / Enter 等
  return k.toLowerCase();
}

/** 供 KeyboardEvent 使用的最小形状，便于在 node 环境测试 */
export interface KeyLike {
  key: string;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  metaKey: boolean;
}

/** 判断一次按键是否命中组合 */
export function matchesCombo(e: KeyLike, expr: string): boolean {
  const c = parseCombo(expr);
  if (!c) return false;

  if (e.ctrlKey !== c.ctrl) return false;
  if (e.shiftKey !== c.shift) return false;
  if (e.altKey !== c.alt) return false;
  if (e.metaKey !== c.meta) return false;

  return normalizeKey(e.key) === c.key;
}

/** 从一次按键事件生成组合表达式，用于「按下即改绑」 */
export function comboFromEvent(e: KeyLike): string | null {
  const k = normalizeKey(e.key);

  // 只按了修饰键本身，不构成组合
  if (['control', 'shift', 'alt', 'meta', 'os'].includes(k)) return null;

  const parts: string[] = [];
  if (e.ctrlKey) parts.push('Ctrl');
  if (e.shiftKey) parts.push('Shift');
  if (e.altKey) parts.push('Alt');
  if (e.metaKey) parts.push('Meta');

  parts.push(k.length === 1 ? k.toUpperCase() : k.charAt(0).toUpperCase() + k.slice(1));
  return parts.join('+');
}

/** 展示用：把表达式格式化成统一写法 */
export function formatCombo(expr: string): string {
  const c = parseCombo(expr);
  if (!c) return expr;
  const parts: string[] = [];
  if (c.ctrl) parts.push('Ctrl');
  if (c.shift) parts.push('Shift');
  if (c.alt) parts.push('Alt');
  if (c.meta) parts.push('Meta');
  parts.push(c.key.length === 1 ? c.key.toUpperCase() : c.key);
  return parts.join('+');
}

/** 默认绑定 */
export const DEFAULT_SHORTCUTS = {
  screenshot: 'Ctrl+Alt+S',
};
