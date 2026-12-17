import { describe, it, expect, beforeEach } from 'vitest';
import { allKeys, getLocale, isComplete, setLocale, t } from './i18n';

describe('字典完整性', () => {
  it('两种语言下每条文案都非空', () => {
    const incomplete = allKeys().filter((k) => !isComplete(k));
    expect(incomplete).toEqual([]);
  });

  it('键名符合 区域.用途 的命名约定', () => {
    // 允许 a.b.c 的多级键，末段允许下划线（如 no_progress）
    const bad = allKeys().filter(
      (k) => !/^[a-z][a-zA-Z]*(\.[a-zA-Z][a-zA-Z0-9]*)*\.[a-z][a-zA-Z0-9_]*$/.test(k),
    );
    expect(bad).toEqual([]);
  });

  it('键数量足够覆盖主要界面', () => {
    expect(allKeys().length).toBeGreaterThan(150);
  });

  it('没有重复键（Object.keys 天然去重，这里防守性检查）', () => {
    const keys = allKeys();
    expect(new Set(keys).size).toBe(keys.length);
  });
});

describe('t()', () => {
  beforeEach(() => setLocale('zh'));

  it('默认是中文', () => {
    expect(getLocale()).toBe('zh');
    expect(t('nav.chat')).toBe('对话');
  });

  it('切到英文后返回英文', () => {
    setLocale('en');
    expect(t('nav.chat')).toBe('Chat');
  });

  it('未知键返回键名本身（让错误可见而不是空白）', () => {
    expect(t('does.not.exist')).toBe('does.not.exist');
  });

  it('替换占位符', () => {
    expect(t('chat.skillsCount', { n: 3 })).toBe('3 个技能');
  });

  it('英文下也替换占位符', () => {
    setLocale('en');
    expect(t('chat.skillsCount', { n: 3 })).toBe('3 skills');
  });

  it('多个占位符都替换', () => {
    setLocale('en');
    expect(t('settings.hasUpdate', { latest: '2.1.0', current: '2.0.0' })).toBe(
      'New version 2.1.0 (current 2.0.0)',
    );
  });

  it('缺参数时保留原样占位符', () => {
    expect(t('chat.skillsCount')).toContain('{n}');
  });
});

describe('locale 状态', () => {
  it('setLocale 后 getLocale 反映新值', () => {
    setLocale('en');
    expect(getLocale()).toBe('en');
    setLocale('zh');
    expect(getLocale()).toBe('zh');
  });
});
