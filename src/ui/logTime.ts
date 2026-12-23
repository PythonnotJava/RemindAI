// 日志时间的本地化。
//
// 后端（commands_log.rs 的 now_iso）写进 logs.created_at 的是 **UTC** 的
// "YYYY-MM-DD HH:MM:SS"。日志页以前直接把它显示出来 —— 东八区看到的时间比
// 实际早 8 小时（「凌晨 2:30 的日志」其实是上午 10:30 写的，那会儿人在睡觉）。
// 日期标签的按天聚合也是按 UTC 切的，凌晨的日志会算到前一天头上。
//
// 这里统一转本地：显示用 fmtLocal，按天聚合 / 筛选用 localDay。

/** 把 UTC 的 "YYYY-MM-DD HH:MM:SS" 解析成时刻；解析不了返回 null */
function parseUtc(ts: string): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/.exec(String(ts ?? '').trim());
  if (!m) return null;
  return new Date(
    Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6])),
  );
}

const pad = (n: number) => String(n).padStart(2, '0');

/** UTC 的 "YYYY-MM-DD HH:MM:SS" → 本地 "YYYY-MM-DD HH:MM:SS" */
export function fmtLocal(ts: string): string {
  const d = parseUtc(ts);
  if (!d) return ts;
  return (
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ` +
    `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
  );
}

/** UTC 时间戳落在本地哪一天（日期标签 / 当天筛选 / 实时追加都用它） */
export function localDay(ts: string): string {
  const d = parseUtc(ts);
  if (!d) return String(ts ?? '').slice(0, 10);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}
