// /archify-draw 的展开文本。
//
// 踩过的坑：展开词写成「请使用内置的 archify 技能」→ 模型去调 skill_read('archify')
// → 「读不到技能「archify」：没有内置技能 archify」。archify 是随包带的 Node 脚本，
// 不在技能系统里，所以提示词必须说清「不是技能、别调 skill_read、用 fs_read 读文件」。

import { describe, expect, it } from 'vitest';
import { buildCommands } from './SlashMenu';

const DIR = 'C:\\app\\resources\\archify';

const archify = (dir = DIR) => {
  const c = buildCommands([], true, dir).find((x) => x.name === 'archify-draw');
  if (!c) throw new Error('没有 /archify-draw 命令');
  return c;
};

describe('/archify-draw', () => {
  it('注册了，且不写描述也能发（按当前对话上下文画）', () => {
    const cmd = archify();
    expect(cmd.requiresDescription).toBe(false);
    expect(cmd.disabled).toBe(false);
  });

  it('没写描述 → 让它按当前对话上下文提炼要画的东西', () => {
    const text = archify().expand!('');
    expect(text).toContain('当前对话上下文');
    expect(text).toContain(DIR);
    expect(text).toContain('archify.mjs');
  });

  it('写了描述 → 描述原样进提示，且不说「技能」、不让它调 skill_read', () => {
    const text = archify().expand!('画一下我们刚才聊的审批流程');
    expect(text).toContain('画一下我们刚才聊的审批流程');
    expect(text).not.toContain('使用内置的 archify 技能');
    expect(text).toContain('不是技能');
    expect(text).toContain('skill_read');
    // 该走的是文件工具 + 脚本，不是技能工具
    expect(text).toContain('fs_read');
    expect(text).toContain('fs_write');
    expect(text).toContain('shell_exec');
    expect(text).toContain('finalize');
  });

  it('archify 资源缺失时命令置灰，hint 指向 resources/archify', () => {
    const cmd = archify('');
    expect(cmd.disabled).toBe(true);
    expect(cmd.hintKey).toBe('slash.archifyMissing');
  });
});

describe('本地扩展和版本命令', () => {
  it.each(['mcp', 'plugin'])('%s 安装流程必须包含可执行的自测工具', (kind) => {
    const name = kind + '-cti';
    const c = buildCommands([], true).find(s => s.name === name)!;
    expect(c.expand!('demo')).toContain('demo');
    expect(c.expand!('demo')).toContain(kind + '_test_install');
    expect(c.expand!('demo')).toContain('无需用 skill_read 查找同名技能');
    expect(buildCommands([], false).find(s => s.name === name)?.disabled).toBe(true);
  });
  it('版本切换和停用插件不展开成给模型的提示', () => {
    for (const name of ['self-update', 'self-rollback', 'plugin-remove']) {
      const command = buildCommands([], false).find(s => s.name === name)!;
      expect(command.localAction).toBe(name);
      expect(command.expand).toBeUndefined();
    }
  });
});
