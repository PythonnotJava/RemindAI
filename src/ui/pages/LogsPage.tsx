// 日志页。
//
// 参照 V1 的做法：**按天分标签**，切换日期看那一天的记录。
// V1 是每天一个文件、手动刷新；这里存 SQLite，多做了两件事：
//   1. 后端每写一条就 emit `log:new`，页面实时追加，不用手动刷新
//   2. 可按级别和关键词过滤
//
// 行内按倒序排（最新的在最上面），和 V1 的「新日志在前」一致。

import { useCallback, useEffect, useRef, useState } from 'react';
import { useApp } from '@/state/store';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { RefreshCw, Trash2, ScrollText, Radio } from 'lucide-react';

import { useT } from '@/ui/i18n';
import { fmtLocal, localDay } from '@/ui/logTime';

import { t as i18nT } from '@/core/i18n';
interface Env<T> {
  ok: boolean;
  data: T | null;
  error: string | null;
}

export interface LogRow {
  id: number;
  level: string;
  scope: string;
  message: string;
  created_at: string;
}

interface LogDay {
  day: string;
  count: number;
}

async function call<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  const res = await invoke<Env<T>>(cmd, args);
  if (!res.ok) throw new Error(res.error ?? i18nT('app.cmdFailed', { cmd }));
  return res.data as T;
}

const LEVELS = ['all', 'info', 'warn', 'error'] as const;
const MAX_ROWS = 2000;

export function LogsPage() {
  const toast = useApp((s) => s.toast);
  const t = useT();
  const [rows, setRows] = useState<LogRow[]>([]);
  const [days, setDays] = useState<LogDay[]>([]);
  const [level, setLevel] = useState<(typeof LEVELS)[number]>('all');
  const [keyword, setKeyword] = useState('');
  const [day, setDay] = useState<string>('all');
  const [loading, setLoading] = useState(false);
  const [live, setLive] = useState(true);

  // 实时追加时要用到「当前筛选条件」，但事件回调闭包会拿到旧值，
  // 所以用 ref 镜像一份最新的。
  const filterRef = useRef({ level, keyword, day });
  filterRef.current = { level, keyword, day };

  const load = useCallback(
    async (opts?: { silent?: boolean }) => {
      if (!opts?.silent) setLoading(true);
      try {
        const [list, ds] = await Promise.all([
          call<LogRow[]>('log_list', {
            level: level === 'all' ? null : level,
            keyword: keyword.trim() || null,
            day: day === 'all' ? null : day,
            limit: MAX_ROWS,
          }),
          call<LogDay[]>('log_days'),
        ]);
        setRows(list);
        setDays(ds);
      } catch (e) {
        if (!opts?.silent) toast('error', e instanceof Error ? e.message : String(e));
      } finally {
        if (!opts?.silent) setLoading(false);
      }
    },
    [level, keyword, day, toast],
  );

  useEffect(() => {
    void load();
  }, [load]);

  // 实时跟进：后端每写一条就推过来，符合当前筛选的直接插到最上面
  useEffect(() => {
    const unlisten = listen<{
      level: string;
      scope: string;
      message: string;
      created_at: string;
    }>('log:new', (ev) => {
      if (!live) return;
      const p = ev.payload;
      const f = filterRef.current;
      if (f.level !== 'all' && p.level !== f.level) return;
      if (f.keyword && !p.message.toLowerCase().includes(f.keyword.toLowerCase())) return;
      if (f.day !== 'all' && localDay(p.created_at) !== f.day) return;

      setRows((prev) => {
        const next: LogRow = {
          id: -Date.now(), // 临时 id：真实 id 由数据库给，这里只用于 key
          level: p.level,
          scope: p.scope,
          message: p.message,
          created_at: p.created_at,
        };
        const merged = [next, ...prev];
        return merged.length > MAX_ROWS ? merged.slice(0, MAX_ROWS) : merged;
      });

      // 日期统计跟着涨，避免切到「全部」时数字对不上
      setDays((prev) => {
        const d = localDay(p.created_at);
        const hit = prev.find((x) => x.day === d);
        if (!hit) return [{ day: d, count: 1 }, ...prev];
        return prev.map((x) => (x.day === d ? { ...x, count: x.count + 1 } : x));
      });
    });

    return () => {
      void unlisten.then((fn) => fn());
    };
  }, [live]);

  const clear = async () => {
    try {
      await call<boolean>('log_clear');
      setRows([]);
      setDays([]);
      toast('success', t('logs.clearedOk'));
    } catch (e) {
      toast('error', e instanceof Error ? e.message : String(e));
    }
  };

  const totalCount = days.reduce((n, d) => n + d.count, 0);

  return (
    <div className="page">
      <div className="page-inner">
        <h1>{t('logs.title')}</h1>
        <div className="sub">{t('logs.sub')}</div>

        {/* 日期标签：全部 + 每天一个 */}
        <div className="log-days">
          <button
            className={`log-day${day === 'all' ? ' active' : ''}`}
            onClick={() => setDay('all')}
          >
            {t('logs.allDays')}
            <span className="log-day-n">{totalCount}</span>
          </button>
          {days.map((d) => (
            <button
              key={d.day}
              className={`log-day${day === d.day ? ' active' : ''}`}
              onClick={() => setDay(d.day)}
            >
              {d.day}
              <span className="log-day-n">{d.count}</span>
            </button>
          ))}
        </div>

        <div style={{ display: 'flex', gap: 8, marginBottom: 16, alignItems: 'center', flexWrap: 'wrap' }}>
          <select
            value={level}
            onChange={(e) => setLevel(e.target.value as (typeof LEVELS)[number])}
            style={{ width: 120 }}
          >
            {LEVELS.map((l) => (
              <option key={l} value={l}>
                {l === 'all' ? t('logs.allLevels') : l}
              </option>
            ))}
          </select>
          <input
            value={keyword}
            onChange={(e) => setKeyword(e.target.value)}
            placeholder={t('logs.filter')}
            style={{ flex: 1, minWidth: 160 }}
          />
          <button
            className={`ghost${live ? ' active' : ''}`}
            onClick={() => setLive((v) => !v)}
            title={t('logs.liveHint')}
          >
            <Radio size={13} style={{ verticalAlign: -2, marginRight: 4 }} />
            {live ? t('logs.liveOn') : t('logs.liveOff')}
          </button>
          <button className="ghost" onClick={() => void load()}>
            <RefreshCw
              size={13}
              className={loading ? 'spin' : ''}
              style={{ verticalAlign: -2, marginRight: 4 }}
            />
            {t('common.refresh')}
          </button>
          <button className="danger" onClick={() => void clear()} disabled={rows.length === 0}>
            <Trash2 size={13} style={{ verticalAlign: -2, marginRight: 4 }} />
            {t('logs.clear')}
          </button>
        </div>

        {rows.length === 0 && !loading && (
          <div className="empty" style={{ minHeight: 180 }}>
            <div>
              <ScrollText size={28} style={{ opacity: 0.35, marginBottom: 12 }} />
              <div>{t('logs.empty')}</div>
            </div>
          </div>
        )}

        {rows.map((r) => (
          <div
            className="list-card"
            key={r.id}
            style={{ fontFamily: 'JetBrains Mono, ui-monospace, monospace', fontSize: 12 }}
          >
            <span
              className="badge"
              style={{
                minWidth: 52,
                textAlign: 'center',
                color:
                  r.level === 'error'
                    ? 'var(--err)'
                    : r.level === 'warn'
                      ? 'var(--warn)'
                      : 'var(--text-faint)',
              }}
            >
              {r.level}
            </span>
            <div className="grow">
              <div style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>{r.message}</div>
              <div style={{ color: 'var(--text-faint)', marginTop: 2 }}>
                {fmtLocal(r.created_at)}
                {r.scope ? ` · ${r.scope}` : ''}
              </div>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
