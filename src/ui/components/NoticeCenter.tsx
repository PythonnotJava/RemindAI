// 通知收集栈。
//
// 只收「过程中产生的报错和提示」，不收系统级通知（那些走系统通知中心）。
// 刻意不持久化：每次启动清空 —— 上一次运行留下的报错对这次没有意义。

import { useEffect, useRef, useState } from 'react';
import { Bell, X, CircleAlert, Info } from 'lucide-react';
import { useApp } from '@/state/store';
import { useT } from '@/ui/i18n';

interface Notice {
  id: string;
  kind: string;
  text: string;
  at: number;
}

const MAX_NOTICES = 20;

function fmtTime(ts: number): string {
  const d = new Date(ts);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

export function NoticeCenter() {
  const t = useT();
  const toasts = useApp((s) => s.toasts);
  const [items, setItems] = useState<Notice[]>([]);
  const [open, setOpen] = useState(false);
  const seen = useRef(new Set<string>());

  // toast 是「一闪而过」的，这里把非成功类抄一份留存。
  // success 不收：完成类提示刷屏且没有回看价值。
  useEffect(() => {
    for (const toast of toasts) {
      if (seen.current.has(toast.id)) continue;
      seen.current.add(toast.id);
      if (toast.kind === 'success') continue;
      setItems((prev) =>
        [{ id: toast.id, kind: toast.kind, text: toast.text, at: Date.now() }, ...prev].slice(
          0,
          MAX_NOTICES,
        ),
      );
    }
  }, [toasts]);

  const unread = items.length;

  return (
    <div className="notice-center">
      <button
        className={`notice-bell${open ? ' active' : ''}`}
        onClick={() => setOpen((v) => !v)}
        title={t('notice.title')}
      >
        <Bell size={15} />
        {unread > 0 && <span className="notice-badge">{unread > 99 ? '99+' : unread}</span>}
      </button>

      {open && (
        <div className="notice-panel">
          <div className="notice-panel-head">
            <span>
              {t('notice.title')} · {t('notice.count', { n: unread })}
            </span>
            <button
              className="icon-btn"
              onClick={() => setItems([])}
              title={t('notice.clear')}
              disabled={unread === 0}
            >
              <X size={13} />
            </button>
          </div>

          {unread === 0 ? (
            <div className="notice-empty">{t('notice.empty')}</div>
          ) : (
            <div className="notice-list">
              {items.map((n) => (
                <div className={`notice-item ${n.kind}`} key={n.id}>
                  <span className="notice-icon">
                    {n.kind === 'error' ? <CircleAlert size={13} /> : <Info size={13} />}
                  </span>
                  <span className="notice-text">{n.text}</span>
                  <span className="notice-time">{fmtTime(n.at)}</span>
                </div>
              ))}
            </div>
          )}

          <div className="notice-panel-foot">{t('notice.hint', { n: MAX_NOTICES })}</div>
        </div>
      )}
    </div>
  );
}
