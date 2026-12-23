// 日志时间：后端存 UTC，日志页显示本地时间（以前直接把 UTC 显示出来，
// 东八区看到「凌晨 2:30 的日志」，其实是上午 10:30 写的）。

import { describe, expect, it } from 'vitest';
import { fmtLocal, localDay } from './logTime';

const pad = (n: number) => String(n).padStart(2, '0');
/** 用 Date 自己的本地字段算期望值（不依赖跑测试的机器在哪个时区） */
const localStamp = (d: Date) =>
  `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ` +
  `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
const localDayOf = (d: Date) =>
  `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

describe('日志时间显示', () => {
  it('fmtLocal：UTC 的 02:30 显示成本地时间，且是同一个时刻', () => {
    const ts = '2026-12-21 02:30:00';
    const utc = new Date(Date.UTC(2026, 11, 21, 2, 30, 0));
    const shown = fmtLocal(ts);
    expect(shown).toBe(localStamp(utc));
    // 把显示出来的串当本地时间读回去 → 还是原来那一刻
    expect(new Date(shown.replace(' ', 'T')).getTime()).toBe(utc.getTime());
  });

  it('localDay：按本地日算（UTC 晚上在东八区已经是第二天）', () => {
    const ts = '2026-12-20 20:00:00';
    const utc = new Date(Date.UTC(2026, 11, 20, 20, 0, 0));
    expect(localDay(ts)).toBe(localDayOf(utc));
  });

  it('解析不了的串原样返回，不抛', () => {
    expect(fmtLocal('not a time')).toBe('not a time');
    expect(localDay('not a time')).toBe('not a time');
  });
});
