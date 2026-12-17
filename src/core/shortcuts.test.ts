import { describe, expect, it } from 'vitest';
import {
  DEFAULT_SHORTCUTS,
  comboFromEvent,
  formatCombo,
  matchesCombo,
  parseCombo,
  type KeyLike,
} from './shortcuts';

const ev = (patch: Partial<KeyLike> & { key: string }): KeyLike => ({
  ctrlKey: false,
  shiftKey: false,
  altKey: false,
  metaKey: false,
  ...patch,
});

describe('parseCombo', () => {
  it('解析 Ctrl+Shift+S', () => {
    expect(parseCombo('Ctrl+Shift+S')).toEqual({
      ctrl: true,
      shift: true,
      alt: false,
      meta: false,
      key: 's',
    });
  });

  it('修饰键大小写不敏感', () => {
    expect(parseCombo('ctrl+shift+s')).toEqual(parseCombo('Ctrl+Shift+S'));
  });

  it('单个按键也合法', () => {
    expect(parseCombo('F5')).toEqual({
      ctrl: false,
      shift: false,
      alt: false,
      meta: false,
      key: 'F5',
    });
  });

  it('Meta / Cmd 视为同一修饰键', () => {
    expect(parseCombo('Cmd+K')?.meta).toBe(true);
    expect(parseCombo('Meta+K')?.meta).toBe(true);
  });

  it('只有修饰键时返回 null', () => {
    expect(parseCombo('Ctrl+Shift')).toBeNull();
  });

  it('两个主键时返回 null', () => {
    expect(parseCombo('Ctrl+A+B')).toBeNull();
  });

  it('空串返回 null', () => {
    expect(parseCombo('')).toBeNull();
    expect(parseCombo('   ')).toBeNull();
  });
});

describe('matchesCombo', () => {
  it('完全匹配才命中', () => {
    expect(
      matchesCombo(ev({ key: 'S', ctrlKey: true, shiftKey: true }), 'Ctrl+Shift+S'),
    ).toBe(true);
  });

  it('少按修饰键不命中', () => {
    expect(matchesCombo(ev({ key: 'S', ctrlKey: true }), 'Ctrl+Shift+S')).toBe(false);
  });

  it('多按修饰键不命中（避免误触）', () => {
    expect(
      matchesCombo(ev({ key: 'S', ctrlKey: true, shiftKey: true, altKey: true }), 'Ctrl+Shift+S'),
    ).toBe(false);
  });

  it('键不同不命中', () => {
    expect(
      matchesCombo(ev({ key: 'A', ctrlKey: true, shiftKey: true }), 'Ctrl+Shift+S'),
    ).toBe(false);
  });

  it('功能键匹配', () => {
    expect(matchesCombo(ev({ key: 'F1', altKey: true }), 'Alt+F1')).toBe(true);
  });

  it('非法表达式一律不命中', () => {
    expect(matchesCombo(ev({ key: 'S', ctrlKey: true }), 'Ctrl+Shift')).toBe(false);
  });
});

describe('comboFromEvent', () => {
  it('从按键生成表达式', () => {
    expect(
      comboFromEvent({ key: 'S', ctrlKey: true, shiftKey: true, altKey: false, metaKey: false }),
    ).toBe('Ctrl+Shift+S');
  });

  it('字母统一大写', () => {
    expect(
      comboFromEvent({ key: 'k', ctrlKey: true, shiftKey: false, altKey: false, metaKey: false }),
    ).toBe('Ctrl+K');
  });

  it('只按修饰键返回 null', () => {
    expect(
      comboFromEvent({ key: 'Control', ctrlKey: true, shiftKey: false, altKey: false, metaKey: false }),
    ).toBeNull();
    expect(
      comboFromEvent({ key: 'Shift', ctrlKey: false, shiftKey: true, altKey: false, metaKey: false }),
    ).toBeNull();
  });

  it('功能键保留原样', () => {
    expect(
      comboFromEvent({ key: 'F5', ctrlKey: false, shiftKey: false, altKey: false, metaKey: false }),
    ).toBe('F5');
  });

  it('生成的表达式能被 parseCombo 解析回来', () => {
    const expr = comboFromEvent({
      key: 'p',
      ctrlKey: true,
      shiftKey: true,
      altKey: true,
      metaKey: false,
    })!;
    expect(parseCombo(expr)).not.toBeNull();
  });
});

describe('formatCombo', () => {
  it('统一大写与顺序', () => {
    expect(formatCombo('shift+ctrl+s')).toBe('Ctrl+Shift+S');
  });

  it('无法解析时原样返回', () => {
    expect(formatCombo('Ctrl+Shift')).toBe('Ctrl+Shift');
  });
});

describe('默认绑定', () => {
  it('截图默认 Ctrl+Alt+S', () => {
    expect(DEFAULT_SHORTCUTS.screenshot).toBe('Ctrl+Alt+S');
  });

  it('默认值本身可解析', () => {
    expect(parseCombo(DEFAULT_SHORTCUTS.screenshot)).not.toBeNull();
  });
});
