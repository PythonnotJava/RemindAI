import { describe, expect, it } from 'vitest';
import { builtinThemes, enabledThemes, resolveTheme, selectTheme, toggleTheme } from './themes';

const theme = builtinThemes.find(t => t.mode === 'twilight')!;

describe('bundled themes', () => {
  it('retains existing Twilight users and only falls back when disabled', () => {
    const old = { themeMode: 'twilight' } as const;
    expect(resolveTheme(old)).toBe('twilight');
    expect(enabledThemes()).toContain(theme);
    expect(theme.css).toContain('twilight');
    const off = { ...old, ...toggleTheme(old, theme, false) };
    expect(resolveTheme(off)).toBe('system');
    expect(enabledThemes(off.disabledBuiltinPlugins)).not.toContain(theme);
    expect(selectTheme(off, 'twilight')).toEqual({});
  });

  it.each(['system', 'dark', 'light'] as const)('restores the previous %s theme', base => {
    const before = { themeMode: base };
    const active = { ...before, ...selectTheme(before, theme.mode) };
    const off = { ...active, ...toggleTheme(active, theme, false) };
    expect(resolveTheme(active)).toBe('twilight');
    expect(resolveTheme(off)).toBe(base);
    const on = { ...off, ...toggleTheme(off, theme, true) };
    expect(resolveTheme(on)).toBe(base);
    expect(enabledThemes(on.disabledBuiltinPlugins)).toContain(theme);
  });

  it('preserves other switches and normalizes inconsistent restored preferences', () => {
    const restored = { themeMode: 'twilight' as const, disabledBuiltinPlugins: ['other', theme.id], baseTheme: 'dark' as const };
    expect(resolveTheme(restored)).toBe('dark');
    expect(toggleTheme(restored, theme, true).disabledBuiltinPlugins).toEqual(['other']);
    expect(toggleTheme(restored, theme, true).themeMode).toBe('dark');
  });
});
