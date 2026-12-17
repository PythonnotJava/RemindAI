import { describe, expect, it } from 'vitest';
import { growWindow, pageTail } from './paging';

const range = (n: number) => Array.from({ length: n }, (_, i) => i);

describe('pageTail', () => {
  it('条目少于窗口时全部显示、没有隐藏', () => {
    const r = pageTail(range(5), 30);
    expect(r.visible.length).toBe(5);
    expect(r.hidden).toBe(0);
  });

  it('条目多于窗口时只显示末尾', () => {
    const r = pageTail(range(100), 30);
    expect(r.visible.length).toBe(30);
    expect(r.hidden).toBe(70);
    // 必须是最后 30 条，不是最前 30 条
    expect(r.visible[0]).toBe(70);
    expect(r.visible[29]).toBe(99);
  });

  it('边界相等时不裁剪', () => {
    const r = pageTail(range(30), 30);
    expect(r.visible.length).toBe(30);
    expect(r.hidden).toBe(0);
  });

  it('非法窗口大小被夹到至少 1', () => {
    expect(pageTail(range(10), 0).visible.length).toBe(1);
    expect(pageTail(range(10), -5).visible.length).toBe(1);
  });

  it('空列表不报错', () => {
    const r = pageTail([], 30);
    expect(r.visible).toEqual([]);
    expect(r.hidden).toBe(0);
  });
});

describe('growWindow', () => {
  it('每次加一页', () => {
    expect(growWindow(30, 30)).toBe(60);
    expect(growWindow(60, 30)).toBe(90);
  });

  it('非法输入被夹到至少 1', () => {
    expect(growWindow(0, 0)).toBe(2);
  });
});

