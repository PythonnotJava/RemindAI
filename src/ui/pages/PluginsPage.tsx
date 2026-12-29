import { useCallback, useEffect, useRef, useState } from 'react';
import { ask } from '@tauri-apps/plugin-dialog';
import { Braces, Check, FileCode2, FolderOpen, Palette, Puzzle, RefreshCw, Trash2 } from 'lucide-react';
import { builtinThemes, enabledThemes, resolveTheme, selectTheme, toggleTheme } from '@/plugins/themes';
import {
  deletePlugin, listPlugins, pluginFolder, setPluginEnabled, watchPlugins, type InstalledPlugin,
} from '@/plugins/installed';
import { useApp } from '@/state/store';
import { api } from '@/ui/api';
import { useT } from '@/ui/i18n';
import './plugins.css';

function PluginSwitch({ label, enabled, busy, toggle }: {
  label: string;
  enabled: boolean;
  busy: boolean;
  toggle: () => void;
}) {
  const t = useT();
  return (
    <label className="plugin-switch">
      <span>{t(enabled ? 'plugins.enabled' : 'plugins.disabled')}</span>
      <button type="button" className={'switch' + (enabled ? ' on' : '')} role="switch"
        aria-checked={enabled} aria-label={label} disabled={busy} onClick={toggle} />
    </label>
  );
}

export function PluginsPage() {
  const t = useT();
  const settings = useApp(s => s.settings);
  const active = useApp(s => s.lastTab === 'plugins');
  const update = useApp(s => s.updateSettings);
  const toast = useApp(s => s.toast);
  const [plugins, setPlugins] = useState<InstalledPlugin[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const generation = useRef(0);
  const themes = enabledThemes(settings.disabledBuiltinPlugins);
  const selected = resolveTheme(settings);
  const refresh = useCallback(async () => {
    const seq = ++generation.current;
    setLoading(true);
    try {
      const list = await listPlugins();
      if (generation.current !== seq) return;
      setPlugins(list);
      setError('');
    } catch (e) {
      if (generation.current === seq) setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (generation.current === seq) setLoading(false);
    }
  }, []);
  useEffect(() => {
    if (!active) return;
    void refresh();
    const unsubscribe = watchPlugins(refresh);
    return () => {
      ++generation.current;
      unsubscribe();
    };
  }, [active, refresh]);

  const perform = async (id: string, action: () => Promise<unknown>) => {
    if (busy) return;
    setBusy(id);
    try {
      await action();
    } catch (e) {
      toast('error', e instanceof Error ? e.message : String(e));
      void refresh();
    } finally {
      setBusy(null);
    }
  };

  const remove = (plugin: InstalledPlugin) => perform(plugin.id, async () => {
    const confirmed = await ask(t('plugins.deletePrompt', { name: plugin.id }), {
      title: t('plugins.deleteTitle'), kind: 'warning',
    });
    if (!confirmed) return;
    await deletePlugin(plugin);
    toast('success', t('plugins.deleted', { name: plugin.id }));
  });

  return (
    <div className="page plugins-page">
      <div className="page-inner">
        <header className="plugins-heading">
          <div>
            <h1>{t('nav.plugins')}</h1>
            <div className="sub">{t('plugins.summary', {
              count: themes.length + plugins.filter(p => p.enabled).length,
              total: builtinThemes.length + plugins.length,
            })}</div>
          </div>
          <div className="plugins-actions">
            <button className="plugin-folder" disabled={!!busy}
              onClick={() => void perform('folder', async () => api.openPathExternal(await pluginFolder()))}>
              <FolderOpen size={15} />{t('plugins.openFolder')}
            </button>
            <button className="icon-btn" aria-label={t('common.refresh')} title={t('common.refresh')}
              disabled={loading} onClick={() => void refresh()}>
              <RefreshCw size={15} className={loading ? 'spin' : ''} />
            </button>
          </div>
        </header>
        <section className="section">
          <h3>{t('plugins.builtin')}</h3>
          {builtinThemes.map(theme => {
            const on = themes.includes(theme);
            const applied = selected === theme.mode;
            const name = t(theme.nameKey);
            return (
              <article className="plugin-card plugin-theme" aria-label={name} key={theme.id}>
                <div aria-hidden="true" className={'plugin-preview ' + theme.mode}>
                  <span className="plugin-horizon" />
                </div>
                <div className="plugin-theme-body">
                  <div className="plugin-title-row">
                    <div className="plugin-name"><Palette size={16} />{name}</div>
                    <PluginSwitch label={name} enabled={on} busy={!!busy}
                      toggle={() => void perform(theme.id, () => update(toggleTheme(settings, theme, !on)))} />
                  </div>
                  <p>{t(theme.descriptionKey)}</p>
                  <div className="plugin-bottom">
                    <span className="plugin-caption">{t('plugins.theme')}</span>
                    {applied ? (
                      <span className="plugin-current"><Check size={14} />{t('plugins.current')}</span>
                    ) : (
                      <button className="plugin-apply" disabled={!on || !!busy}
                        onClick={() => void perform(theme.id, () => update(selectTheme(settings, theme.mode)))}>
                        {t('plugins.apply')}
                      </button>
                    )}
                  </div>
                </div>
              </article>
            );
          })}
        </section>
        <section className="section" aria-busy={loading}>
          <h3>{t('plugins.thirdParty')} <span className="plugin-count">{plugins.length}</span></h3>
          {error && <p role="alert" className="plugin-error">{error}</p>}
          {!error && !plugins.length && (
            <div className="plugin-empty">
              <Puzzle size={25} strokeWidth={1.6} />
              <strong>{t(loading ? 'plugins.loading' : 'plugins.none')}</strong>
              {!loading && <div>{t('plugins.createBefore')} <code>/plugin-cti</code> {t('plugins.createAfter')}</div>}
            </div>
          )}
          <div className="plugin-grid">
            {plugins.map(plugin => {
              const Icon = plugin.runtime === 'python' ? FileCode2 : Braces;
              return (
                <article key={plugin.id} className="plugin-card plugin-tool" aria-label={plugin.id}>
                  <div className="plugin-title-row">
                    <div className="plugin-name">
                      <span className={'plugin-symbol ' + plugin.runtime}><Icon size={18} /></span>
                      <span className="plugin-id" title={plugin.id}>{plugin.id}</span>
                    </div>
                    <PluginSwitch label={plugin.id} enabled={plugin.enabled} busy={!!busy || loading || !!error}
                      toggle={() => void perform(plugin.id, () => setPluginEnabled(plugin, !plugin.enabled))} />
                  </div>
                  <p>{plugin.description}</p>
                  <code className="plugin-tool-name">plugin__{plugin.id}</code>
                  <div className="plugin-bottom">
                    <div className="plugin-caption">
                      {plugin.runtime === 'python' ? 'Python' : 'Node.js'}
                      <span> · </span>{t('plugins.passed', { n: plugin.passed })}
                    </div>
                    <button className="ghost plugin-trash" disabled={!!busy || loading || !!error}
                      aria-label={t('plugins.deleteLabel', { name: plugin.id })}
                      onClick={() => void remove(plugin)}>
                      <Trash2 size={14} />{t('common.delete')}
                    </button>
                  </div>
                </article>
              );
            })}
          </div>
          {!!plugins.length && <div className="plugin-footnote">{t('plugins.switchHint')}</div>}
        </section>
      </div>
    </div>
  );
}
