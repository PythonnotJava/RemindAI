import { describe, expect, it } from 'vitest';
import { orderTabs } from './App';

const ids = (list: Array<{ id: string }>) => list.map((x) => x.id);

describe('导航排序', () => {
  it('空顺序返回默认顺序', () => {
    const def = ids(orderTabs([]));
    expect(def[0]).toBe('chat');
    expect(def).toContain('settings');
  });

  it('按保存的顺序重排', () => {
    const out = ids(orderTabs(['settings', 'chat', 'models']));
    expect(out.slice(0, 3)).toEqual(['settings', 'chat', 'models']);
  });

  it('未列出的页面补在后面，不会被藏掉', () => {
    const out = ids(orderTabs(['settings']));
    expect(out[0]).toBe('settings');
    // 缺省项都还在
    expect(out).toContain('chat');
    expect(out).toContain('skills');
    expect(new Set(out).size).toBe(out.length);
  });

  it('顺序里的未知 id 被忽略', () => {
    const out = ids(orderTabs(['nope', 'chat', 'gone']));
    expect(out[0]).toBe('chat');
    expect(out).not.toContain('nope');
    expect(out).not.toContain('gone');
  });

  it('重复 id 不会产生重复项', () => {
    const out = ids(orderTabs(['chat', 'chat', 'chat']));
    expect(new Set(out).size).toBe(out.length);
    expect(out[0]).toBe('chat');
  });

  it('输出始终覆盖全部页面', () => {
    const out = ids(orderTabs(['logs', 'pet']));
    expect(out).toContain('plugins');
    expect(out.length).toBe(11);
  });
});
