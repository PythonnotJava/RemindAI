// 内置 Qdrant 的状态与启停面板。
//
// Qdrant 二进制随安装包提供，用户不需要自己下载。
// 这里是让它「可见可控」：能看清有没有随包、有没有在跑、端口多少、存了多少向量。

import { useCallback, useEffect, useState, useRef } from 'react';
import { call } from '@/ui/api';
import { Check, Database, Loader2, Play, Square, FolderOpen } from 'lucide-react';
import { useT } from '@/ui/i18n';
import { useApp } from '@/state/store';

interface QdrantStatus {
  running: boolean;
  port: number;
  binary_found: boolean;
  binary_path: string;
  /** 后端找过的候选路径，缺失时用来排查 */
  searched?: string[];
  storage_path: string;
  version: string;
  collections: number;
  points: number;
}

export function QdrantSection() {
  const t = useT();
  const toast = useApp((s) => s.toast);
  const [status, setStatus] = useState<QdrantStatus | null>(null);
  /** 找到了二进制（以路径非空为准，避免布尔位与路径不一致） */
  const hasBin = !!status?.binary_path || !!status?.binary_found;
  const [busy, setBusy] = useState(false);
  const [port, setPort] = useState(16333);
  // 用户改过端口、还没启停之前，5 秒轮询不许把它覆盖掉
  const portDirty = useRef(false);

  const refresh = useCallback(async () => {
    try {
      const st = await call<QdrantStatus>('qdrant_status');
      setStatus(st);
      if (!portDirty.current) setPort(st.port);
    } catch {
      setStatus(null);
    }
  }, []);

  useEffect(() => {
    void refresh();
    // 运行中时每 5 秒刷一次点位数，能看到增长
    const timer = window.setInterval(() => void refresh(), 5000);
    return () => window.clearInterval(timer);
  }, [refresh]);

  const toggle = async () => {
    if (!status) return;
    setBusy(true);
    try {
      const cmd = status.running ? 'qdrant_stop' : 'qdrant_start';
      const st = await call<QdrantStatus>(cmd, status.running ? {} : { port });
      portDirty.current = false;
      setStatus(st);
      setPort(st.port);
      toast('success', status.running ? t('settings.qdrantStopped') : t('settings.qdrantStarted'));
    } catch (e) {
      toast('error', e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="section">
      <h3>{t('settings.qdrant')}</h3>
      <div className="sub" style={{ marginTop: -6, marginBottom: 14 }}>
        {t('settings.qdrantSub')}
      </div>

      {!status ? (
        <div className="empty-inline">{t('settings.qdrantUnknown')}</div>
      ) : (
        <>
          {/* 随包状态 */}
          <div className="field">
            <div>
              <div className="label">{t('settings.qdrantBundled')}</div>
              <div className="desc mono" style={{ fontSize: 11, wordBreak: 'break-all' }}>
                {hasBin ? status.binary_path : t('settings.qdrantMissing')}
              </div>
              {!hasBin && (status.searched?.length ?? 0) > 0 && (
                <div className="qd-searched">
                  <div style={{ marginBottom: 3 }}>{t('settings.qdrantSearched')}</div>
                  {status.searched?.map((p) => (
                    <div key={p} className="qd-searched-item mono">
                      {p}
                    </div>
                  ))}
                </div>
              )}
            </div>
            <div className="control">
              {hasBin ? (
                <span className="ok-tag">
                  <Check size={12} /> {t('settings.qdrantReady')}
                </span>
              ) : (
                <span className="bad-tag">{t('settings.qdrantNotReady')}</span>
              )}
            </div>
          </div>

          {/* 运行状态 */}
          <div className="field">
            <div>
              <div className="label">{t('settings.qdrantStatus')}</div>
              <div className="desc">
                {status.running
                  ? t('settings.qdrantRunningDesc', {
                      v: status.version || '?',
                      n: status.points,
                      c: status.collections,
                    })
                  : t('settings.qdrantIdleDesc')}
              </div>
            </div>
            <div className="control" style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <span className={`qd-dot${status.running ? ' on' : ''}`} />
              <button onClick={() => void toggle()} disabled={busy || !hasBin}>
                {busy ? (
                  <Loader2 size={13} className="spin" style={{ verticalAlign: -2, marginRight: 4 }} />
                ) : status.running ? (
                  <Square size={13} style={{ verticalAlign: -2, marginRight: 4 }} />
                ) : (
                  <Play size={13} style={{ verticalAlign: -2, marginRight: 4 }} />
                )}
                {status.running ? t('settings.qdrantStop') : t('settings.qdrantStart')}
              </button>
            </div>
          </div>

          {/* 端口 */}
          <div className="field">
            <div>
              <div className="label">{t('settings.qdrantPort')}</div>
              <div className="desc">{t('settings.qdrantPortHint')}</div>
            </div>
            <div className="control">
              <input
                type="number"
                value={port}
                min={1024}
                max={65535}
                disabled={status.running}
                onChange={(e) => {
                  portDirty.current = true;
                  setPort(Number(e.target.value));
                }}
                style={{ width: 110 }}
              />
            </div>
          </div>

          {/* 数据目录 */}
          <div className="field">
            <div>
              <div className="label">{t('settings.qdrantData')}</div>
              <div className="desc mono" style={{ fontSize: 11, wordBreak: 'break-all' }}>
                {status.storage_path}
              </div>
            </div>
            <div className="control">
              <button
                className="ghost"
                onClick={() =>
                  void call('reveal_path', { path: status.storage_path }).catch(() => undefined)
                }
                title={t('settings.openFolder')}
              >
                <FolderOpen size={13} />
              </button>
            </div>
          </div>

          <div className="section-hint" style={{ marginTop: 10 }}>
            <Database size={12} style={{ verticalAlign: -2, marginRight: 5 }} />
            {t('settings.qdrantNote')}
          </div>
        </>
      )}
    </section>
  );
}
