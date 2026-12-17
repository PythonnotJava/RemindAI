// 字体设置。
//
// 三件事：
//   1. 界面字体 —— 从**系统已安装字体**里挑（V1 就是这样），也支持导入 ttf/otf
//   2. 字号 —— 之前写 documentElement.fontSize 没反应，因为整套 CSS 用的是 px，
//      rem 才跟着根字号走。现在改成缩放 #ui-scale 容器（zoom），真的会变大变小
//   3. 等宽字体 —— 代码块和路径用它

import { useCallback, useEffect, useMemo, useState } from 'react';
import { open } from '@tauri-apps/plugin-dialog';
import { convertFileSrc } from '@tauri-apps/api/core';
import { Trash2, Plus, Type, Search } from 'lucide-react';
import { useApp } from '@/state/store';
import { useT } from '@/ui/i18n';
import { api, call } from '@/ui/api';
import { scaleOf } from '@/core/ui_scale';

interface FontFile {
  name: string;
  path: string;
  size: number;
}

/** 由文件名推出一个稳定的 font-family 名 */
function familyOf(name: string): string {
  return `remindai-${name.replace(/\.[^.]+$/, '').replace(/[^a-zA-Z0-9_-]/g, '_')}`;
}

/**
 * 字号档位 → 缩放比（14px = 100%）。
 *
 * 不能按 size/14 线性放大：22px 会变成 157%，整个界面糊成一片。
 * 每档 4% 更接近「调字号」的手感，22px ≈ 132%。
 */


const MONO_HINT = /(mono|consol|courier|code|fix|menlo|term)/i;

export function FontSection() {
  const t = useT();
  const toast = useApp((s) => s.toast);
  const updateSettings = useApp((s) => s.updateSettings);
  const fontFamily = useApp((s) => s.settings.customFontFamily ?? '');
  const fontSize = useApp((s) => s.settings.customFontSize ?? 14);
  const monoFamily = useApp((s) => s.settings.monoFontFamily ?? '');

  const [fonts, setFonts] = useState<FontFile[]>([]);
  const [systemFonts, setSystemFonts] = useState<string[]>([]);
  const [loading, setLoading] = useState(false);
  const [confirming, setConfirming] = useState<FontFile | null>(null);

  /** 两个字体选择器的搜索词 */
  const [uiQuery, setUiQuery] = useState('');
  const [monoQuery, setMonoQuery] = useState('');
  const [uiOpen, setUiOpen] = useState(false);
  const [monoOpen, setMonoOpen] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [imported, sys] = await Promise.all([
        api.listFonts().catch(() => [] as FontFile[]),
        api.listSystemFonts().catch(() => [] as string[]),
      ]);
      setFonts(imported);
      setSystemFonts(sys);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  // 注入导入字体的 @font-face
  useEffect(() => {
    const id = 'remindai-fonts';
    document.getElementById(id)?.remove();
    if (fonts.length === 0) return;

    const css = fonts
      .map((f) => {
        const url = convertFileSrc(f.path);
        return `@font-face { font-family: '${familyOf(f.name)}'; src: url('${url}'); font-display: swap; }`;
      })
      .join('\n');

    const style = document.createElement('style');
    style.id = id;
    style.textContent = css;
    document.head.appendChild(style);
    return () => style.remove();
  }, [fonts]);

  // 界面字体：作用到 body，整套界面都跟着换
  useEffect(() => {
    document.body.style.fontFamily = fontFamily
      ? `'${fontFamily}', 'Microsoft YaHei UI', 'Segoe UI', system-ui, sans-serif`
      : '';
  }, [fontFamily]);

  /**
   * 字号：缩放 #ui-scale。
   *
   * 用 zoom 而不是 font-size —— 界面里全是 px，改根字号不会有任何变化，
   * 这就是「字号设置没效果」的原因。zoom 对桌宠之外的所有界面元素生效，
   * 桌宠在容器外，坐标不受影响。
   */
  useEffect(() => {
    const target = document.getElementById('ui-scale');
    if (!target) return;
    const scale = scaleOf(fontSize);
    // 交给 WebView2 做真正的页面缩放：弹层坐标、滚动、布局都跟着走，
    // 用 CSS zoom 只缩绘制，fixed/absolute 元素会错位、横向行会被挤扁。
    void call<boolean>('set_webview_zoom', { scale }).catch(() => undefined);
    return () => {
      target.style.zoom = '';
    };
  }, [fontSize]);

  // 等宽字体：走 CSS 变量
  useEffect(() => {
    const stack = monoFamily
      ? `'${monoFamily}', ui-monospace, SFMono-Regular, Menlo, Consolas, monospace`
      : 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
    document.documentElement.style.setProperty('--mono-font', stack);
  }, [monoFamily]);

  const importFont = async () => {
    try {
      const picked = await open({
        multiple: true,
        title: t('settings.importFont'),
        filters: [{ name: 'Fonts', extensions: ['ttf', 'otf'] }],
      });
      if (!picked) return;
      const list = Array.isArray(picked) ? picked : [picked];
      for (const p of list) await api.importFont(p);
      await load();
      toast('success', t('settings.fontImported', { n: list.length }));
    } catch (e) {
      toast('error', e instanceof Error ? e.message : String(e));
    }
  };

  const remove = async () => {
    if (!confirming) return;
    try {
      await api.deleteFont(confirming.name);
      if (fontFamily === familyOf(confirming.name)) updateSettings({ customFontFamily: '' });
      setConfirming(null);
      await load();
    } catch (e) {
      toast('error', e instanceof Error ? e.message : String(e));
    }
  };

  /** 候选：系统字体 + 已导入字体，按搜索词过滤 */
  const uiCandidates = useMemo(() => {
    const q = uiQuery.trim().toLowerCase();
    const sys = systemFonts.filter((f) => !q || f.toLowerCase().includes(q));
    const own = fonts
      .map((f) => f.name.replace(/\.[^.]+$/, ''))
      .filter((f) => !q || f.toLowerCase().includes(q));
    // 不截断：系统字体 200+ 个，按字典序中文（微软雅黑等）排在很后面，
    // 之前 slice(0,80) 直接把它们切掉了 —— 搜得到、列表里却没有。
    return [...new Set([...own, ...sys])];
  }, [fonts, systemFonts, uiQuery]);

  const monoCandidates = useMemo(() => {
    const q = monoQuery.trim().toLowerCase();
    const own = fonts.map((f) => f.name.replace(/\.[^.]+$/, ''));
    const sys = systemFonts.filter((f) => MONO_HINT.test(f));
    return [...new Set([...own, ...sys].filter((f) => !q || f.toLowerCase().includes(q)))];
  }, [fonts, systemFonts, monoQuery]);

  return (
    <section className="section">
      <h3>
        <Type size={13} style={{ verticalAlign: -2, marginRight: 5 }} />
        {t('settings.fonts')}
      </h3>
      <div className="sub" style={{ marginTop: -6, marginBottom: 12 }}>
        {t('settings.fontsHint')}
      </div>

      <div className="font-grid">
        {/* ── 界面字体 ── */}
        <div className="font-card">
          <div className="font-card-head">
            <span className="label">{t('settings.uiFont')}</span>
            {fontFamily && (
              <button className="ghost tiny" onClick={() => updateSettings({ customFontFamily: '' })}>
                {t('settings.fontSystem')}
              </button>
            )}
          </div>

          <div className="font-picker">
            <div className="font-picker-input">
              <Search size={12} />
              <input
                value={uiOpen ? uiQuery : fontFamily || uiQuery}
                placeholder={fontFamily || t('settings.fontSearch')}
                onFocus={() => {
                  setUiOpen(true);
                  setUiQuery('');
                }}
                onChange={(e) => setUiQuery(e.target.value)}
                onBlur={() => window.setTimeout(() => setUiOpen(false), 150)}
              />
            </div>
            {uiOpen && (
              <div className="font-picker-list">
                {uiCandidates.length === 0 ? (
                  <div className="font-picker-empty">{t('settings.fontNoMatch')}</div>
                ) : (
                  uiCandidates.map((f) => (
                    <button
                      key={f}
                      className={`font-picker-item${fontFamily === f ? ' active' : ''}`}
                      style={{ fontFamily: `'${f}', sans-serif` }}
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => {
                        updateSettings({ customFontFamily: f });
                        setUiOpen(false);
                      }}
                    >
                      {f}
                    </button>
                  ))
                )}
              </div>
            )}
          </div>

          <div
            className="font-preview"
            style={{ fontFamily: fontFamily ? `'${fontFamily}', sans-serif` : undefined }}
          >
            {t('settings.fontPreview')}
          </div>
        </div>

        {/* ── 字号 ── */}
        <div className="font-card">
          <div className="font-card-head">
            <span className="label">{t('settings.fontSize')}</span>
            <span className="mono font-size-badge">{fontSize}px</span>
          </div>

          <input
            type="range"
            min={12}
            max={22}
            step={1}
            value={fontSize}
            onChange={(e) => updateSettings({ customFontSize: Number(e.target.value) })}
            className="font-range"
          />

          <div className="font-scale-ticks">
            <span>{t('settings.fontSmall')}</span>
            <span>{Math.round(scaleOf(fontSize) * 100)}%</span>
            <span>{t('settings.fontLarge')}</span>
          </div>

          <div className="font-preview" style={{ fontSize: `${Math.round(fontSize * 0.92)}px` }}>
            {t('settings.fontSizePreview')}
          </div>

          {fontSize !== 14 && (
            <button className="ghost tiny" onClick={() => updateSettings({ customFontSize: 14 })}>
              {t('settings.fontSizeReset')}
            </button>
          )}
        </div>

        {/* ── 等宽字体 ── */}
        <div className="font-card">
          <div className="font-card-head">
            <span className="label">{t('settings.monoFont')}</span>
            {monoFamily && (
              <button className="ghost tiny" onClick={() => updateSettings({ monoFontFamily: '' })}>
                {t('settings.fontSystem')}
              </button>
            )}
          </div>

          <div className="font-picker">
            <div className="font-picker-input">
              <Search size={12} />
              <input
                value={monoOpen ? monoQuery : monoFamily || monoQuery}
                placeholder={monoFamily || t('settings.fontSearch')}
                onFocus={() => {
                  setMonoOpen(true);
                  setMonoQuery('');
                }}
                onChange={(e) => setMonoQuery(e.target.value)}
                onBlur={() => window.setTimeout(() => setMonoOpen(false), 150)}
              />
            </div>
            {monoOpen && (
              <div className="font-picker-list">
                {monoCandidates.length === 0 ? (
                  <div className="font-picker-empty">{t('settings.fontNoMatch')}</div>
                ) : (
                  monoCandidates.map((f) => (
                    <button
                      key={f}
                      className={`font-picker-item${monoFamily === f ? ' active' : ''}`}
                      style={{ fontFamily: `'${f}', monospace` }}
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => {
                        updateSettings({ monoFontFamily: f });
                        setMonoOpen(false);
                      }}
                    >
                      {f}
                    </button>
                  ))
                )}
              </div>
            )}
          </div>

          <div className="font-preview mono">{t('settings.monoPreview')}</div>
        </div>
      </div>

      {/* ── 已导入字体 ── */}
      <div className="row-actions" style={{ marginTop: 14 }}>
        <button className="primary" onClick={() => void importFont()}>
          <Plus size={13} style={{ verticalAlign: -2, marginRight: 4 }} />
          {t('settings.importFont')}
        </button>
        {loading && <span className="section-hint">{t('common.loading')}</span>}
        {!loading && (
          <span className="section-hint">
            {systemFonts.length > 0 ? t('settings.systemFontCount', { n: systemFonts.length }) : ''}
            {fonts.length > 0 ? t('settings.importedFontCount', { n: fonts.length }) : ''}
          </span>
        )}
      </div>

      {fonts.length > 0 && (
        <div className="font-chips">
          {fonts.map((f) => {
            const fam = familyOf(f.name);
            const active = fontFamily === fam;
            return (
              <span key={f.name} className={`font-chip${active ? ' active' : ''}`}>
                <button
                  className="font-chip-main"
                  style={{ fontFamily: `'${fam}', sans-serif` }}
                  onClick={() => updateSettings({ customFontFamily: active ? '' : fam })}
                  title={f.path}
                >
                  {f.name.replace(/\.[^.]+$/, '')}
                </button>
                <button className="font-chip-del" onClick={() => setConfirming(f)} title={t('common.delete')}>
                  <Trash2 size={11} />
                </button>
              </span>
            );
          })}
        </div>
      )}

      {confirming && (
        <div className="modal-mask" onClick={() => setConfirming(null)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <h3>{t('settings.confirmDeleteFont')}</h3>
            <div className="modal-desc">
              {t('settings.confirmDeleteFontBody', { name: confirming.name })}
            </div>
            <div className="modal-actions">
              <button onClick={() => setConfirming(null)}>{t('common.cancel')}</button>
              <button className="danger" onClick={() => void remove()}>
                {t('common.delete')}
              </button>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
