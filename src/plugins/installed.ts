import { call } from '@/ui/api';

export interface InstalledPlugin {
  id: string;
  revision: string;
  description: string;
  parameters: Record<string, unknown>;
  runtime: 'python' | 'node';
  enabled: boolean;
  passed: number;
}

const changed = 'remindai:plugins-changed';

export function pluginsChanged() {
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(changed));
}

export function watchPlugins(refresh: () => void) {
  window.addEventListener(changed, refresh);
  return () => window.removeEventListener(changed, refresh);
}

export const listPlugins = () => call<InstalledPlugin[]>('plugin_list');
export const pluginFolder = () => call<string>('plugin_folder');

export async function setPluginEnabled(plugin: InstalledPlugin, enabled: boolean) {
  await call<boolean>('plugin_set_enabled', { id: plugin.id, revision: plugin.revision, enabled });
  pluginsChanged();
}

export async function deletePlugin(plugin: InstalledPlugin) {
  await call<boolean>('plugin_delete', { id: plugin.id, revision: plugin.revision });
  pluginsChanged();
}
