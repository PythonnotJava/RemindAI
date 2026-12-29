/// <reference types="vite/client" />
import type { AppSettings } from '@/core/types';
import twilightCss from './twilight.css?inline';

export type ThemeMode = AppSettings['themeMode'];
type BaseTheme = 'system' | 'light' | 'dark';
type ThemePreferences = Pick<AppSettings, 'themeMode' | 'disabledBuiltinPlugins' | 'baseTheme'>;

export interface BuiltinTheme {
  readonly id: string;
  readonly kind: 'theme';
  readonly mode: Exclude<ThemeMode, BaseTheme>;
  readonly nameKey: string;
  readonly descriptionKey: string;
  readonly css: string;
}

// Only bundled modules contribute CSS. Disk plugins are restricted to the tool protocol.
export const builtinThemes: readonly BuiltinTheme[] = [
  {
    id: 'builtin.theme.twilight',
    kind: 'theme',
    mode: 'twilight',
    nameKey: 'settings.themeTwilight',
    descriptionKey: 'plugins.twilightDescription',
    css: twilightCss,
  },
];

export function enabledThemes(disabled: readonly string[] = []): BuiltinTheme[] {
  return builtinThemes.filter(theme => !disabled.includes(theme.id));
}

function isBase(mode: string | undefined): mode is BaseTheme {
  return mode === 'system' || mode === 'light' || mode === 'dark';
}

export function resolveTheme(settings: ThemePreferences): ThemeMode {
  if (isBase(settings.themeMode) || enabledThemes(settings.disabledBuiltinPlugins).some(t => t.mode === settings.themeMode)) {
    return settings.themeMode;
  }
  return isBase(settings.baseTheme) ? settings.baseTheme : 'system';
}

export function selectTheme(settings: ThemePreferences, mode: ThemeMode): Partial<AppSettings> {
  const previous = resolveTheme(settings);
  if (isBase(mode)) return { themeMode: mode, baseTheme: mode };
  if (!enabledThemes(settings.disabledBuiltinPlugins).some(t => t.mode === mode)) return {};
  return { themeMode: mode, baseTheme: isBase(previous) ? previous : settings.baseTheme ?? 'system' };
}

export function toggleTheme(settings: ThemePreferences, theme: BuiltinTheme, enabled: boolean): Partial<AppSettings> {
  const disabled = new Set(settings.disabledBuiltinPlugins ?? []);
  if (enabled) disabled.delete(theme.id);
  else disabled.add(theme.id);
  const disabledBuiltinPlugins = [...disabled];
  return {
    disabledBuiltinPlugins,
    themeMode: resolveTheme({ ...settings, themeMode: resolveTheme(settings), disabledBuiltinPlugins }),
  };
}
