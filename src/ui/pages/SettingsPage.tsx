import { ensureNotifyPermission } from '@/core/system';
import { useCallback, useEffect, useState } from 'react';
import { api, call, type SkillLink } from '@/ui/api';
import { listen } from '@tauri-apps/api/event';
import { openUrl } from '@tauri-apps/plugin-opener';
import { useApp } from '@/state/store';
import { open } from '@tauri-apps/plugin-dialog';
import type { PermissionMode } from '@/core/types';
import { embeddingCard, embeddingCandidates } from '@/memory/embedding_card';
import { testSearch } from '@/search/service';
import { checkUpdate } from '@/core/export';
import { FolderOpen, Loader2, Sparkles } from 'lucide-react';

import { useT } from '@/ui/i18n';
import { LICENSES, homepageOf } from '@/core/licenses';
import { QdrantSection } from '@/ui/components/QdrantSection';
import { FontSection } from '@/ui/components/FontSection';
import { ToolchainSection } from '@/ui/components/ToolchainSection';
import {
  DEFAULT_SHORTCUTS,
  comboFromEvent,
  formatCombo,
  parseCombo,
} from '@/core/shortcuts';

/** 五档强调色。V1 是紫/绿/蓝/青/最后黄昏。 */
export const ACCENT_COLORS = [
  { id: 'violet', hex: '#8b7cf6', labelKey: 'settings.accentViolet' },
  { id: 'green', hex: '#3fb950', labelKey: 'settings.accentGreen' },
  { id: 'blue', hex: '#4c8dff', labelKey: 'settings.accentBlue' },
  { id: 'cyan', hex: '#2ec4b6', labelKey: 'settings.accentCyan' },
  { id: 'dusk', hex: '#ff8c42', labelKey: 'settings.accentDusk' },
];

const APP_VERSION = '2.0.1';

export function SettingsPage() {
  const settings = useApp((s) => s.settings);
  const modelCards = useApp((s) => s.modelCards);
  // 记忆/知识库用哪张卡做向量化，在这里只做展示
  const embCard = embeddingCard(modelCards, settings.embedding.embeddingCardId);
  const embCandidates = embeddingCandidates(modelCards);
  const update = useApp((s) => s.updateSettings);
  const t = useT();
  /** 确认切换语言：落盘后整页重载，避免新旧文案混在一起 */
  const applyLocale = async (next: 'zh' | 'en') => {
    setPendingLocale(null);
    await update({ locale: next });
    // 等设置写盘一帧，再刷新
    window.setTimeout(() => window.location.reload(), 80);
  };
  const [recording, setRecording] = useState(false);

  // 待确认的语言切换（null = 没有在问）
  const [pendingLocale, setPendingLocale] = useState<'zh' | 'en' | null>(null);

  // 记忆用量：条数 + 占用字节
  const [memUsage, setMemUsage] = useState<{ count: number; bytes: number } | null>(null);
  useEffect(() => {
    let alive = true;
    void (async () => {
      try {
        const [n, b] = await call<[number, number]>('memory_usage', {});
        if (alive) setMemUsage({ count: n, bytes: b });
      } catch {
        /* 读不到就不显示 */
      }
    })();
    return () => {
      alive = false;
    };
  }, [settings.embedding.memoryStore, settings.embedding.memoryQuotaMB]);

  // 内置技能：随软件分发，开关在设置里，开了对所有工作区生效
  const [builtinSkills, setBuiltinSkills] = useState<SkillLink[]>([]);
  const enabledBuiltin = useApp((s) => s.settings.enabledBuiltinSkills) ?? [];
  const updateSettings = useApp((s) => s.updateSettings);
  const refreshSkills = useApp((s) => s.refreshSkills);

  useEffect(() => {
    void api
      .listBuiltinSkills()
      .then(setBuiltinSkills)
      .catch(() => setBuiltinSkills([]));
  }, []);

  const toggleBuiltin = async (name: string) => {
    const next = enabledBuiltin.includes(name)
      ? enabledBuiltin.filter((x) => x !== name)
      : [...enabledBuiltin, name];
    await updateSettings({ enabledBuiltinSkills: next });
    await refreshSkills();
  };

  const toast = useApp((s) => s.toast);


  // 录制快捷键：按下什么就绑什么
  useEffect(() => {
    if (!recording) return;
    const onKey = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopPropagation();
      if (e.key === 'Escape') {
        setRecording(false);
        return;
      }
      const combo = comboFromEvent(e);
      if (!combo) return; // 只按了修饰键，继续等
      if (!parseCombo(combo)) return;
      update({ shortcuts: { ...settings.shortcuts, screenshot: combo } });
      setRecording(false);
    };
    window.addEventListener('keydown', onKey, true);

  return () => window.removeEventListener('keydown', onKey, true);
  }, [recording, settings.shortcuts, update]);

    // ── 数据目录 ──
  const [dataInfo, setDataInfo] = useState<{
    current: string;
    isCustom: boolean;
    sizeBytes: number;
  } | null>(null);
  const [migrating, setMigrating] = useState(false);
  const [migrateProgress, setMigrateProgress] = useState<{
    done: number;
    total: number;
    current: string;
  } | null>(null);

  // ── 关于 / 更新 / 许可 ──
  const [updateDlg, setUpdateDlg] = useState<
    | { state: 'loading' }
    | { state: 'latest'; version: string }
    | { state: 'has'; info: { current: string; latest: string; has_update: boolean; changelog?: string } }
    | { state: 'error'; message: string }
    | null
  >(null);
  const [licOpen, setLicOpen] = useState(false);

  const loadDataInfo = useCallback(async () => {
    try {
      setDataInfo(await call('data_root_info'));
    } catch {
      setDataInfo(null);
    }
  }, []);

  useEffect(() => {
    void loadDataInfo();
  }, [loadDataInfo]);

  /**
   * 跑一次迁移并显示进度条。
   *
   * 迁移是 async 命令（复制在后台线程），进度靠 data://migrate 事件推过来；
   * 完成后**整页刷新**——Rust 侧已经切了 root 和数据库连接，
   * 但前端内存里的设置、工作区列表还是从旧目录读的，刷新一次最干净，
   * 也省得用户再去重启应用。
   */
  const runMigration = async (label: string, invoke: () => Promise<unknown>) => {
    setMigrating(true);
    setMigrateProgress({ done: 0, total: dataInfo?.sizeBytes ?? 0, current: label });
    const unlisten = await listen<{ done: number; total: number; current: string }>(
      'data://migrate',
      (ev) => setMigrateProgress(ev.payload),
    );
    try {
      const res = (await invoke()) as
        | { root?: string; oldKept?: boolean; oldRemoved?: boolean }
        | undefined;
      // 让进度条走完，避免"刚 90% 就消失"
      setMigrateProgress({
        done: 1,
        total: 1,
        current: t('settings.dataMigrating'),
      });
      await loadDataInfo();
      toast('success', t('settings.dataMigrated'));
      // 旧目录里混着别的文件时不会删，明确告诉用户
      if (res?.oldKept) {
        toast('info', t('settings.dataOldKept'));
      }
      // 稍等一帧让 toast 显示出来，再刷新
      window.setTimeout(() => window.location.reload(), 700);
    } catch (e) {
      toast('error', e instanceof Error ? e.message : String(e));
      unlisten();
      setMigrating(false);
      setMigrateProgress(null);
      return;
    }
    unlisten();
  };

  const pickDataDir = async () => {
    const picked = await open({ directory: true, multiple: false });
    if (typeof picked !== 'string' || !dataInfo) return;
    if (picked === dataInfo.current) return;
    await runMigration(picked, () => call('data_migrate', { to: picked }));
  };

  /** 恢复默认：同样是一次迁移（把数据搬回默认目录），也走进度条 */
  const resetDataDir = async () => {
    await runMigration(t('settings.dataDefault'), () => call('data_root_reset'));
  };

  return (
    <div className="page">
      <div className="page-inner">
        <h1>{t('settings.title')}</h1>
        <div className="sub">{t('settings.sub')}</div>

        <section className="section">
          <h3>{t('settings.permission')}</h3>
          <div className="field">
            <div>
              <div className="label">{t('settings.mode')}</div>
              <div className="desc">
                {t('settings.modeHint')}
              </div>
            </div>
            <div className="control">
              <select
                value={settings.permissionMode}
                onChange={(e) =>
                  void update({ permissionMode: e.target.value as PermissionMode })
                }
              >
                <option value="full">{t('settings.modeFull')}</option>
                <option value="manual">{t('settings.modeManual')}</option>
              </select>
            </div>
          </div>
          <div className="field">
            <div>
              <div className="label">{t('settings.headlessAutoApprove')}</div>
              <div className="desc">{t('settings.headlessAutoApproveHint')}</div>
            </div>
            <div className="control">
              <input
                type="checkbox"
                checked={settings.headlessAutoApprove === true}
                onChange={(e) =>
                  void update({ headlessAutoApprove: e.target.checked })
                }
              />
            </div>
          </div>
          <div className="field">
            <div>
              <div className="label">{t('settings.unattended')}</div>
              <div className="desc">{t('settings.unattendedHint')}</div>
            </div>
            <div className="control">
              <input
                type="checkbox"
                checked={settings.unattendedMode !== false}
                onChange={(e) => void update({ unattendedMode: e.target.checked })}
              />
            </div>
          </div>
        </section>

        {/* 手机（Android）：存一次解锁 PIN，adb_unlock 就能自己唤醒+解锁 */}
        <section className="section">
          <h3>{t('settings.androidTitle')}</h3>
          <div className="field">
            <div>
              <div className="label">{t('settings.androidPin')}</div>
              <div className="desc">{t('settings.androidPinHint')}</div>
            </div>
            <div className="control">
              <input
                type="password"
                autoComplete="off"
                value={settings.androidUnlockPin ?? ''}
                placeholder={t('settings.androidPinPlaceholder')}
                onChange={(e) =>
                  void update({ androidUnlockPin: e.target.value.replace(/\s+/g, '') })
                }
              />
            </div>
          </div>
        </section>

        <section className="section">
          <h3>{t('settings.appearance')}</h3>
          {/* 强调色五档 */}
          <div className="field">
            <div>
              <div className="label">{t('settings.accent')}</div>
              <div className="desc">{t('settings.accentHint')}</div>
            </div>
            <div className="control">
              <div className="accent-row">
                {ACCENT_COLORS.map((c) => (
                  <button
                    key={c.id}
                    className={`accent-dot${settings.accentColor === c.id ? ' active' : ''}`}
                    style={{ background: c.hex }}
                    onClick={() => update({ accentColor: c.id })}
                    title={t(c.labelKey)}
                  />
                ))}
              </div>
            </div>
          </div>

          <div className="field">
            <div className="label">{t('settings.theme')}</div>
            <div className="control">
              <select
                value={settings.themeMode}
                onChange={(e) =>
                  void update({
                    themeMode: e.target.value as 'system' | 'light' | 'dark' | 'twilight',
                  })
                }
              >
                <option value="system">{t('settings.themeSystem')}</option>
                <option value="twilight">{t('settings.themeTwilight')}</option>
                <option value="dark">{t('settings.themeDark')}</option>
                <option value="light">{t('settings.themeLight')}</option>
              </select>
            </div>
          </div>
          <div className="field">
            <div className="label">{t('settings.language')}</div>
            <div className="control">
              <select
                value={settings.locale}
                onChange={(e) => {
                  const next = e.target.value as 'zh' | 'en';
                  if (next === settings.locale) return;
                  // 语言不即时生效：文案分散在常驻组件里，切了要刷新才干净。
                  // 所以这里先问一句，确认后才改并重载页面。
                  setPendingLocale(next);
                }}
              >
                <option value="zh">中文</option>
                <option value="en">English</option>
              </select>
            </div>
          </div>
          <div className="field">
            <div className="label">{t('settings.enterAction')}</div>
            <div className="control">
              <select
                value={settings.enterAction}
                onChange={(e) =>
                  void update({ enterAction: e.target.value as 'send' | 'newline' })
                }
              >
                <option value="send">{t('settings.enterSend')}</option>
                <option value="newline">{t('settings.enterNewline')}</option>
              </select>
            </div>
          </div>
          <div className="field">
            <div>
              <div className="label">{t('settings.notifyBlur')}</div>
              <div className="desc">{t('settings.notifyBlurHint')}</div>
            </div>
            <div className="control">
              <button
                className={`switch ${settings.notifyOnBlur ? 'on' : ''}`}
                role="switch"
                aria-label={t('settings.notifyBlur')}
                aria-checked={settings.notifyOnBlur}
                onClick={() => {
                  const enabled = !settings.notifyOnBlur;
                  void update({ notifyOnBlur: enabled });
                  if (enabled) void ensureNotifyPermission().then(granted => {
                    if (!granted && useApp.getState().settings.notifyOnBlur) {
                      toast('info', t('settings.notifyDenied'));
                    }
                  });
                }}
              />
            </div>
          </div>
        </section>

        <section className="section">
          <h3>{t('settings.compaction')}</h3>
          <div className="field">
            <div>
              <div className="label">{t('settings.fidelity')}</div>
              <div className="desc">{t('settings.fidelityHint')}</div>
            </div>
            <div className="control">
              <select
                value={settings.compactionFidelity}
                onChange={(e) =>
                  void update({
                    compactionFidelity: e.target.value as 'compact' | 'balanced' | 'faithful',
                  })
                }
              >
                <option value="compact">{t('settings.fidelityCompact')}</option>
                <option value="balanced">{t('settings.fidelityBalanced')}</option>
                <option value="faithful">{t('settings.fidelityFaithful')}</option>
              </select>
            </div>
          </div>
        </section>

        <QdrantSection />

        <section className="section">
          <h3>{t('settings.memorySection')}</h3>
          <div className="sub" style={{ marginTop: -6, marginBottom: 10 }}>
            {t('settings.memoryNote')}
          </div>

          <div className="emb-card-active">
            <span className="emb-dot" />
            <div className="grow">
              <div className="emb-model">
                {embCard ? embCard.name || embCard.modelId : t('settings.noEmbedCard')}
              </div>
              <div className="emb-url mono">
                {embCard ? `${embCard.modelId} · ${embCard.baseUrl}` : t('settings.noEmbedCardHint')}
              </div>
            </div>
            {!embCard && <span className="badge warn">{t('settings.notConfigured')}</span>}
          </div>

          {/* 多张嵌入卡时自己挑一张：维度不同、账单不同，不能永远取第一张 */}
          <div className="field">
            <div>
              <div className="label">{t('settings.embeddingPick')}</div>
              <div className="desc">{t('settings.embeddingPickHint')}</div>
            </div>
            <div className="control">
              <select
                value={settings.embedding.embeddingCardId ?? ''}
                onChange={(e) =>
                  void update({
                    embedding: {
                      ...settings.embedding,
                      embeddingCardId: e.target.value,
                    },
                  })
                }
                disabled={embCandidates.length === 0}
                style={{ minWidth: 200 }}
              >
                <option value="">{t('settings.embeddingAuto')}</option>
                {embCandidates.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name || c.modelId} · {c.modelId}
                  </option>
                ))}
              </select>
            </div>
          </div>
          {embCandidates.length === 0 && (
            <div className="section-hint">{t('settings.embeddingNoCandidates')}</div>
          )}

          <div className="field">
            <div>
              <div className="label">{t('settings.memoryStore')}</div>
              <div className="desc">{t('settings.memoryStoreHint')}</div>
            </div>
            <div className="control">
              <button
                className={`switch ${settings.embedding.memoryStore ? 'on' : ''}`}
                onClick={() =>
                  void update({
                    embedding: {
                      ...settings.embedding,
                      memoryStore: !settings.embedding.memoryStore,
                    },
                  })
                }
              />
            </div>
          </div>
          <div className="field">
            <div>
              <div className="label">{t('settings.memoryRecall')}</div>
              <div className="desc">{t('settings.memoryRecallHint')}</div>
            </div>
            <div className="control">
              <button
                className={`switch ${settings.embedding.memoryRecall ? 'on' : ''}`}
                onClick={() =>
                  void update({
                    embedding: {
                      ...settings.embedding,
                      memoryRecall: !settings.embedding.memoryRecall,
                    },
                  })
                }
              />
            </div>
          </div>

          <div className="field">
            <div>
              <div className="label">{t('settings.memoryQuota')}</div>
              <div className="desc">
                {t('settings.memoryQuotaHint')}
              </div>
            </div>
            <div className="control">
              <select
                value={settings.embedding.memoryQuotaMB ?? 2048}
                onChange={(e) =>
                  void update({
                    embedding: {
                      ...settings.embedding,
                      memoryQuotaMB: Number(e.target.value),
                    },
                  })
                }
              >
                <option value={1024}>1 GB</option>
                <option value={2048}>{t('settings.quotaDefault')}</option>
                <option value={5120}>5 GB</option>
                <option value={10240}>10 GB</option>
                <option value={0}>{t('settings.quotaUnlimited')}</option>
              </select>
            </div>
          </div>

          {memUsage && (
            <div className="section-hint">
              {(() => {
                const q = settings.embedding.memoryQuotaMB ?? 2048;
                const used =
                  memUsage.bytes < 1024 * 1024
                    ? `${(memUsage.bytes / 1024).toFixed(1)} KB`
                    : `${(memUsage.bytes / 1024 / 1024).toFixed(1)} MB`;
                const limit =
                  q <= 0 ? t('settings.quotaNoneTag') : q >= 1024 ? `${Math.round(q / 1024)} GB` : `${q} MB`;
                const pct =
                  q <= 0 ? '-' : `${Math.min(100, (memUsage.bytes / (q * 1024 * 1024)) * 100).toFixed(1)}%`;
                return t('settings.memoryUsage', {
                  n: memUsage.count,
                  used,
                  limit,
                  pct,
                });
              })()}
            </div>
          )}
        </section>

        <section className="section">
          <h3>{t('settings.search')}</h3>
          <div className="field">
            <div>
              <div className="label">{t('settings.searchProvider')}</div>
              <div className="desc">{t('settings.searchHint')}</div>
            </div>
            <div className="control">
              <select
                value={settings.search.provider}
                onChange={(e) =>
                  void update({
                    search: {
                      ...settings.search,
                      provider: e.target.value as 'none' | 'tavily' | 'brave' | 'baidu',
                    },
                  })
                }
              >
                <option value="none">{t('settings.searchOff')}</option>
                <option value="tavily">Tavily</option>
                <option value="brave">Brave</option>
                <option value="baidu">{t('settings.searchBaidu')}</option>
              </select>
            </div>
          </div>

          <div className="field">
            <div>
              <div className="label">{t('settings.searchCount')}</div>
              <div className="desc">{t('settings.searchCountHint')}</div>
            </div>
            <div className="control">
              <input
                type="number"
                min={1}
                max={10}
                value={settings.searchCount ?? 5}
                style={{ width: 90 }}
                onChange={(e) => {
                  const v = Number(e.target.value);
                  const n = Number.isFinite(v) ? v : 5;
                  void update({ searchCount: Math.max(1, Math.min(10, n)) });
                }}
              />
            </div>
          </div>

          {settings.search.provider === 'tavily' && (
            <div className="field">
              <div className="label">Tavily API Key</div>
              <div className="control">
                <input
                  type="password"
                  value={settings.search.tavilyKey}
                  onChange={(e) =>
                    void update({ search: { ...settings.search, tavilyKey: e.target.value } })
                  }
                />
              </div>
            </div>
          )}
          {settings.search.provider === 'brave' && (
            <div className="field">
              <div className="label">Brave API Key</div>
              <div className="control">
                <input
                  type="password"
                  value={settings.search.braveKey}
                  onChange={(e) =>
                    void update({ search: { ...settings.search, braveKey: e.target.value } })
                  }
                />
              </div>
            </div>
          )}
          {settings.search.provider === 'baidu' && (
            <div className="field">
              <div className="label">{t('settings.searchBaiduKey')}</div>
              <div className="control">
                <input
                  type="password"
                  value={settings.search.baiduKey}
                  onChange={(e) =>
                    void update({ search: { ...settings.search, baiduKey: e.target.value } })
                  }
                />
              </div>
            </div>
          )}

          {settings.search.provider !== 'none' && (
            <div className="field">
              <div className="label" />
              <div className="control">
                <button
                  onClick={async () => {
                    try {
                      const msg = await testSearch(settings.search);
                      toast('success', msg);
                    } catch (e) {
                      toast('error', e instanceof Error ? e.message : String(e));
                    }
                  }}
                >
                  {t('settings.testSearch')}
                </button>
              </div>
            </div>
          )}
        </section>

        <section className="section">
          <h3>{t('settings.builtinSkills')}</h3>

          <div className="sub" style={{ margin: '10px 0 12px' }}>
            {t('settings.builtinSkillsHint')}
          </div>

          {builtinSkills.length === 0 && (
            <div style={{ color: 'var(--text-faint)', fontSize: 13, padding: '10px 0' }}>
              {t('settings.builtinSkillsMissing')}
            </div>
          )}

          {builtinSkills.map((s) => {
            const on = enabledBuiltin.includes(s.name);
            return (
              <div className="list-card" key={s.name}>
                <Sparkles size={14} style={{ opacity: 0.6, flexShrink: 0 }} />
                <div className="grow" style={{ minWidth: 0 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    <strong>{s.name}</strong>
                    <span className="skill-badge">{t('settings.builtinBadge')}</span>
                    {!on && <span className="skill-badge muted">{t('settings.disabledBadge')}</span>}
                  </div>
                  <div
                    title={s.description || s.target_path}
                    style={{
                      fontSize: 12,
                      color: 'var(--text-dim)',
                      marginTop: 2,
                      lineHeight: 1.5,
                      overflow: 'hidden',
                      display: '-webkit-box',
                      WebkitLineClamp: 2,
                      WebkitBoxOrient: 'vertical',
                    }}
                  >
                    {s.description || s.target_path}
                  </div>
                </div>
                <button
                  className={`switch${on ? ' on' : ''}`}
                  onClick={() => void toggleBuiltin(s.name)}
                  title={on ? t('settings.skillToggleOff') : t('settings.skillToggleOn')}
                  aria-pressed={on}
                >
                </button>
              </div>
            );
          })}
        </section>

        {/* ───── 调试 ───── */}
        <section className="section">
          <h3>{t('settings.debug')}</h3>
          <div className="field">
            <div>
              <div className="label">{t('settings.debugMode')}</div>
              <div className="desc">{t('settings.debugHint')}</div>
            </div>
            <div className="control">
              <button
                className={`switch ${settings.debugMode ? 'on' : ''}`}
                aria-pressed={settings.debugMode}
                onClick={() => void update({ debugMode: !settings.debugMode })}
              />
            </div>
          </div>
        </section>

        {/* ───── 快捷键 ───── */}
        <section className="section">
          <h3>{t('settings.shortcuts')}</h3>
          <div className="sub" style={{ marginTop: -6, marginBottom: 12 }}>
            {t('settings.shortcutsHint')}
          </div>

          <div className="field">
            <div>
              <div className="label">{t('settings.scAddScreenshot')}</div>
              <div className="desc">{t('settings.scAddScreenshotHint')}</div>
            </div>
            <div className="control" style={{ display: 'flex', gap: 6 }}>
              <button
                className={recording ? 'primary' : ''}
                onClick={() => setRecording((v) => !v)}
                style={{ minWidth: 150 }}
              >
                {recording ? t('settings.scRecording') : formatCombo(settings.shortcuts.screenshot)}
              </button>
              <button
                className="ghost"
                onClick={() =>
                  update({
                    shortcuts: { ...settings.shortcuts, screenshot: DEFAULT_SHORTCUTS.screenshot },
                  })
                }
                title={t('settings.scReset')}
              >
                {t('settings.scReset')}
              </button>
            </div>
          </div>
        </section>

        {/* ───── 关闭行为 ───── */}
        <section className="section">
          <h3>{t('settings.closeBehavior')}</h3>
          <div className="field">
            <div>
              <div className="label">{t('settings.closeWhenClickX')}</div>
              <div className="desc">{t('settings.closeWhenClickXHint')}</div>
            </div>
            <div className="control">
              <select
                value={settings.closeAction}
                onChange={(e) =>
                  update({ closeAction: e.target.value as 'ask' | 'tray' | 'exit' })
                }
                style={{ width: 200 }}
              >
                <option value="ask">{t('settings.closeAsk')}</option>
                <option value="tray">{t('settings.closeTray')}</option>
                <option value="exit">{t('settings.closeExit')}</option>
              </select>
            </div>
          </div>
        </section>

        <FontSection />


        <ToolchainSection />

        <section className="section">
          <h3>{t('settings.about')}</h3>
          <div className="about-head">
            <img src="/logo.png" alt="RemindAI" width={44} height={44} style={{ borderRadius: 10 }} />
            <div>
              <div className="about-name">RemindAI</div>
              <div className="about-ver mono">v{APP_VERSION}</div>
            </div>
          </div>
          <div className="field">
            <div>
              <div className="label">{t('settings.version')}</div>
              <div className="desc">RemindAI V{APP_VERSION}</div>
            </div>
            <div className="control">
              <button
                onClick={() => {
                  setUpdateDlg({ state: 'loading' });
                  void (async () => {
                    try {
                      const info = await checkUpdate(APP_VERSION);
                      setUpdateDlg(
                        info.has_update
                          ? { state: 'has', info }
                          : { state: 'latest', version: info.current },
                      );
                    } catch (e) {
                      setUpdateDlg({
                        state: 'error',
                        message: e instanceof Error ? e.message : String(e),
                      });
                    }
                  })();
                }}
              >
                {t('settings.checkUpdate')}
              </button>
            </div>
          </div>
          <div className="field">
            <div className="label">{t('settings.homepage')}</div>
            <div className="control">
              <button
                className="ghost"
                onClick={() =>
                  void import('@tauri-apps/plugin-opener').then((m) =>
                    m.openUrl('https://github.com/PythonnotJava/RemindAI'),
                  )
                }
              >
                GitHub
              </button>
              <button className="ghost" onClick={() => setLicOpen(true)}>
                {t('settings.licenses')}
              </button>
            </div>
          </div>
        </section>

        <section className="section">
          <h3>{t('settings.dataSection')}</h3>
          <div className="field">
            <div>
              <div className="label">{t('settings.dataDir')}</div>
              <div className="desc mono" style={{ fontSize: 11, wordBreak: 'break-all' }}>
                {dataInfo?.current ?? t('settings.defaultPath')}
              </div>
              <div className="desc">
                {t('settings.dataUsage', { size: fmtSize(dataInfo?.sizeBytes ?? 0) })}
                {dataInfo?.isCustom ? ` · ${t('settings.dataCustom')}` : ` · ${t('settings.dataDefault')}`}
              </div>
            </div>
            <div className="control" style={{ display: 'flex', gap: 6 }}>
              <button
                className="ghost"
                onClick={() =>
                  dataInfo &&
                  void call('reveal_path', { path: dataInfo.current }).catch(() => undefined)
                }
                title={t('settings.openFolder')}
              >
                <FolderOpen size={13} />
              </button>
              <button onClick={() => void pickDataDir()} disabled={migrating}>
                {t('settings.changeDataDir')}
              </button>
              {dataInfo?.isCustom && (
                <button
                  className="ghost"
                  onClick={() => void resetDataDir()}
                  disabled={migrating}
                  title={t('settings.dataResetHint')}
                >
                  {t('settings.dataReset')}
                </button>
              )}
            </div>
          </div>
          {dataInfo?.isCustom && (
            <div className="section-hint">{t('settings.dataRestartHint')}</div>
          )}

        </section>
      </div>
      {/* 迁移进度：不可关闭，避免搬到一半被打断 */}
      {migrateProgress && (
        <div className="modal-mask">
          <div className="modal">
            <h3>{t('settings.dataMigrating')}</h3>
            <div className="modal-desc">{t('settings.dataMigratingHint')}</div>
            <div className="kb-progress-track" style={{ marginTop: 12 }}>
              <div
                className="kb-progress-fill"
                style={{
                  width: `${
                    migrateProgress.total
                      ? Math.min(100, Math.round((migrateProgress.done / migrateProgress.total) * 100))
                      : 0
                  }%`,
                }}
              />
            </div>
            <div className="mono" style={{ fontSize: 11, marginTop: 8, color: 'var(--text-faint)' }}>
              {fmtSize(migrateProgress.done)} / {fmtSize(migrateProgress.total)}
            </div>
          </div>
        </div>
      )}

      {/* 检查更新：三态 */}
      {updateDlg && (
        <div className="modal-mask" onClick={() => updateDlg.state !== 'loading' && setUpdateDlg(null)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            {updateDlg.state === 'loading' && (
              <>
                <h3>{t('settings.checkingUpdate')}</h3>
                <div className="modal-desc">
                  <Loader2 size={14} className="spin" style={{ verticalAlign: -2, marginRight: 6 }} />
                  {t('settings.checkingHint')}
                </div>
              </>
            )}

            {updateDlg.state === 'latest' && (
              <>
                <h3 style={{ color: 'var(--ok)' }}>{t('settings.upToDateTitle')}</h3>
                <div className="modal-desc">{t('settings.upToDate', { v: updateDlg.version })}</div>
              </>
            )}

            {updateDlg.state === 'has' && (
              <>
                <h3>{t('settings.hasUpdateTitle')}</h3>
                <div className="modal-desc">
                  {t('settings.hasUpdate', {
                    current: updateDlg.info.current,
                    latest: updateDlg.info.latest,
                  })}
                </div>
                {updateDlg.info.changelog && (
                  <pre className="update-changelog">{updateDlg.info.changelog}</pre>
                )}
              </>
            )}

            {updateDlg.state === 'error' && (
              <>
                <h3 style={{ color: 'var(--err)' }}>{t('settings.updateFailed')}</h3>
                <div className="modal-desc mono" style={{ fontSize: 12 }}>
                  {updateDlg.message}
                </div>
              </>
            )}

            <div className="modal-actions">
              <button onClick={() => setUpdateDlg(null)} disabled={updateDlg.state === 'loading'}>
                {t('common.close')}
              </button>
              {updateDlg.state === 'has' && (
                <button
                  className="primary"
                  onClick={() =>
                    void openUrl('https://github.com/PythonnotJava/RemindAI/releases').catch(
                      () => undefined,
                    )
                  }
                >
                  {t('settings.goDownload')}
                </button>
              )}
              {updateDlg.state === 'error' && (
                <button
                  className="primary"
                  onClick={() => {
                    setUpdateDlg({ state: 'loading' });
                    void (async () => {
                      try {
                        const info = await checkUpdate(APP_VERSION);
                        setUpdateDlg(
                          info.has_update
                            ? { state: 'has', info }
                            : { state: 'latest', version: info.current },
                        );
                      } catch (e) {
                        setUpdateDlg({
                          state: 'error',
                          message: e instanceof Error ? e.message : String(e),
                        });
                      }
                    })();
                  }}
                >
                  {t('settings.retryUpdate')}
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      {/* 开源许可 */}
      {licOpen && (
        <div className="modal-mask" onClick={() => setLicOpen(false)}>
          <div className="modal wide" onClick={(e) => e.stopPropagation()}>
            <h3>{t('settings.licenses')}</h3>
            <div className="modal-desc">{t('settings.licensesHint')}</div>
            <div className="lic-list">
              {LICENSES.map((e) => (
                <div key={`${e.kind}:${e.name}`} className="lic-row">
                  <span className={`lic-kind ${e.kind}`}>{e.kind}</span>
                  <button
                    className="linkish grow"
                    onClick={() => void openUrl(homepageOf(e)).catch(() => undefined)}
                  >
                    {e.name}
                  </button>
                  <span className="mono lic-ver">{e.version}</span>
                </div>
              ))}
            </div>
            <div className="modal-actions">
              <button onClick={() => setLicOpen(false)}>{t('common.close')}</button>
            </div>
          </div>
        </div>
      )}

      {/* 语言切换确认：切了要刷新，先说清楚 */}
      {pendingLocale && (
        <div className="modal-mask" onClick={() => setPendingLocale(null)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <h3>{t('settings.languageSwitchTitle')}</h3>
            <div className="modal-desc">{t('settings.languageSwitchBody')}</div>
            <div className="modal-actions">
              <button onClick={() => setPendingLocale(null)}>{t('common.cancel')}</button>
              <button className="primary" onClick={() => void applyLocale(pendingLocale)}>
                {t('settings.languageSwitchConfirm')}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

/** 人类可读的字节数 */
function fmtSize(bytes: number): string {
  if (!bytes) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
}
