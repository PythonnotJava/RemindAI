import { describe, expect, it } from 'vitest';
import { autoExpandFor, expand, isOpen, toggle } from './workspaceFold';

describe('工作区树的折叠', () => {
  it('没手动设过时：当前工作区默认展开，其它默认折叠', () => {
    expect(isOpen({}, 'wsA', 'wsA')).toBe(true);
    expect(isOpen({}, 'wsB', 'wsA')).toBe(false);
    expect(isOpen({}, 'wsA', null)).toBe(false);
  });

  it('点一下能折叠当前工作区（就是那个"折叠不了"的 bug）', () => {
    const active = 'wsA';
    const m1 = toggle({}, active, active);
    expect(isOpen(m1, active, active)).toBe(false); // 第一次点击 = 折叠
    const m2 = toggle(m1, active, active);
    expect(isOpen(m2, active, active)).toBe(true); // 再点 = 展开
  });

  it('折叠状态不会被"当前工作区"这个默认值盖回去', () => {
    const m = toggle({}, 'wsA', 'wsA');
    // 用户折叠了，之后即便 activeId 还是 wsA，也必须是折叠
    expect(isOpen(m, 'wsA', 'wsA')).toBe(false);
    expect(isOpen(m, 'wsA', null)).toBe(false);
  });

  it('非当前工作区折叠/展开互不影响', () => {
    let m = toggle({}, 'wsB', 'wsA'); // wsB 默认折叠 → 点开
    expect(isOpen(m, 'wsB', 'wsA')).toBe(true);
    expect(isOpen(m, 'wsA', 'wsA')).toBe(true); // wsA 不受影响
    m = expand(m, 'wsB');
    expect(isOpen(m, 'wsB', 'wsA')).toBe(true);
  });

  it('切换工作区只在新目标上自动展开', () => {
    expect(autoExpandFor(null, 'wsA')).toBe('wsA');
    expect(autoExpandFor('wsA', 'wsB')).toBe('wsB');
    // 关键：同一个工作区被再次 select（selectWorkspace 会清 activeSessionId）
    // 不能触发自动展开，否则刚折叠的又被弹开
    expect(autoExpandFor('wsA', 'wsA')).toBeNull();
    expect(autoExpandFor('wsA', null)).toBeNull();
    expect(autoExpandFor(null, null)).toBeNull();
  });

  it('折叠后再切走切回，仍按用户最后一次的意图', () => {
    let m = toggle({}, 'wsA', 'wsA'); // 折叠 A
    // 切到 B：只展开 B
    const toExpand = autoExpandFor('wsA', 'wsB');
    expect(toExpand).toBe('wsB');
    m = expand(m, toExpand!);
    expect(isOpen(m, 'wsB', 'wsB')).toBe(true);
    // 切回 A：A 仍是折叠
    expect(autoExpandFor('wsB', 'wsA')).toBe('wsA');
    expect(isOpen(m, 'wsA', 'wsA')).toBe(false);
  });
});
