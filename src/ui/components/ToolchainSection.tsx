// 工具链检测：本机装了哪些命令行工具，Agent 能不能直接用。
//
// 19 项内容较多，所以做成「固定高度 + 内部滚动」的列表：
// 已安装的排前面（带版本和路径），没装的排后面并给出安装提示。
// 检测结果存进 store，对话侧拼系统提示词和 env_probe 工具共用同一份数据。

import { useCallback, useMemo, useState } from 'react';
import { RefreshCw, Check, X, Wrench, WifiOff } from 'lucide-react';
import { useApp } from '@/state/store';
import { useT } from '@/ui/i18n';

export function ToolchainSection() {
  const t = useT();
  const probes = useApp((s) => s.toolchain);
  const refresh = useApp((s) => s.refreshToolchain);
  const at = useApp((s) => s.toolchainAt);

  const [busy, setBusy] = useState(false);

  const run = useCallback(
    async (force: boolean) => {
      setBusy(true);
      try {
        await refresh(force);
      } finally {
        setBusy(false);
      }
    },
    [refresh],
  );

  // 进页面不自动探测：19 个进程起一遍不便宜，等用户点「一键检测」。
  // （上次的结果已经从存储槽读进 store 了，所以有快照就能直接看。）

  const found = useMemo(() => probes.filter((p) => p.found), [probes]);
  const missing = useMemo(() => probes.filter((p) => !p.found), [probes]);

  const row = (p: (typeof probes)[number]) => (
    <div className={`tool-row${p.found ? '' : ' missing'}`} key={p.id}>
      <span className={`probe-dot ${p.found ? 'ok' : 'missing'}`}>
        {p.found ? <Check size={10} /> : <X size={10} />}
      </span>
      <div className="tool-row-main">
        <div className="tool-row-title">
          <strong>{p.name}</strong>
          {p.version && <span className="tool-ver mono">{p.version}</span>}
          <span className="tool-cat">{p.category}</span>
        </div>
        <div
          className="tool-path mono"
          title={p.found ? p.path : `${p.command} — ${t('tools.notInPath')}`}
        >
          {p.found ? p.path : `${p.command} · ${t('tools.notInPath')}`}
        </div>
      </div>
      <div className="tool-row-purpose">{p.purpose}</div>
    </div>
  );

  return (
    <section className="section">
      <h3>
        <Wrench size={13} style={{ verticalAlign: -2, marginRight: 5 }} />
        {t('tools.title')}
      </h3>
      <div className="sub" style={{ marginTop: -6, marginBottom: 12 }}>
        {t('tools.sub')}
      </div>

      <div className="tool-summary">
        <span className="tool-chip ok">
          <Check size={11} /> {t('tools.installedCount', { n: found.length })}
        </span>
        <span className="tool-chip miss">
          <X size={11} /> {t('tools.missingCount', { n: missing.length })}
        </span>
        {at > 0 && (
          <span className="tool-when">
            {new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
          </span>
        )}
        <span className="grow" />
        <button className="ghost" onClick={() => void run(true)} disabled={busy}>
          <RefreshCw
            size={13}
            className={busy ? 'spin' : undefined}
            style={{ verticalAlign: -2, marginRight: 4 }}
          />
          {busy ? t('tools.probing') : t('tools.probe')}
        </button>
      </div>

      <div className="tool-list">
        {busy && <div className="tool-empty">{t('tools.probing')}</div>}

        {!busy && probes.length === 0 && (
          <div className="tool-empty">
            {t('tools.emptyHint')}
          </div>
        )}

        {!busy && found.length > 0 && (
          <div className="tool-group">{t('tools.groupFound', { n: found.length })}</div>
        )}
        {found.map(row)}

        {!busy && missing.length > 0 && (
          <>
            <div className="tool-group">
              <WifiOff size={11} style={{ verticalAlign: -2, marginRight: 4 }} />
              {t('tools.groupMissing', { n: missing.length })}
            </div>
            {missing.map(row)}
          </>
        )}
      </div>

      <div className="section-hint" style={{ marginTop: 10 }}>
        {t('tools.agentHint')}
      </div>
    </section>
  );
}
