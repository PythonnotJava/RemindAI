// 卸载技能的「确认」与两条删除路径。
//
// 1. 界面上必须先确认再删（ChatPage 里不再用 window.confirm，改成应用内弹窗）——
//    那条在 ChatPage 里，这里测不到；这里钉的是 store 的两条路。
// 2. 删除路径：工作区技能 → 只删链接；用户导入的全局技能 → 删掉数据目录里那份拷贝。
//    以前全局技能也走 unlinkSkill（空操作），随即手拼的列表又漏了 userSkills
//    → 看着「删掉了」，下次 refreshSkills 又回来。

import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  calls: [] as string[],
  user: [] as Array<{ name: string }>,
  ws: [] as Array<{ name: string }>,
}));

vi.mock('@/ui/api', () => ({
  api: {
    storeRead: async () => '',
    storeWrite: async () => true,
    listSkills: async () => h.ws,
    listBuiltinSkills: async () => [],
    listUserSkills: async () => h.user,
    unlinkSkill: async (_ws: string, name: string) => {
      h.calls.push(`unlink:${name}`);
      h.ws = h.ws.filter((s) => s.name !== name);
      return true;
    },
    removeUserSkill: async (name: string) => {
      h.calls.push(`removeUser:${name}`);
      h.user = h.user.filter((s) => s.name !== name);
      return true;
    },
  },
}));

import { useApp } from './store';

beforeEach(() => {
  h.calls.length = 0;
  h.user = [{ name: 'globalA' }];
  h.ws = [{ name: 'wsA' }];
  useApp.setState({
    workspaces: [
      { id: 'ws1', name: 'WS', path: 'C:\\ws', createdAt: '', lastOpenedAt: '' },
    ],
    activeWorkspaceId: 'ws1',
    skills: [],
    builtinSkillNames: [],
    userSkillNames: ['globalA'],
    settings: { ...useApp.getState().settings, enabledUserSkills: ['globalA'] },
  });
});

describe('removeSkill 的两条路', () => {
  it('用户导入的全局技能 → 删数据目录（removeUserSkill），不走 unlink', async () => {
    await useApp.getState().removeSkill('globalA');
    expect(h.calls).toEqual(['removeUser:globalA']);
    // 列表重读过：全局技能真的没了，且没有残留的 userSkillNames
    expect(useApp.getState().userSkillNames).toEqual([]);
    expect(useApp.getState().skills.map((s) => s.name)).toEqual(['wsA']);
  });

  it('工作区技能 → 只 unlink 链接（技能原目录不动）', async () => {
    await useApp.getState().removeSkill('wsA');
    expect(h.calls).toEqual(['unlink:wsA']);
    expect(useApp.getState().skills.map((s) => s.name)).toEqual(['globalA']);
  });

  it('全局技能删掉后，enabledUserSkills 里的名字也一并清掉', async () => {
    await useApp.getState().removeSkill('globalA');
    expect(useApp.getState().settings.enabledUserSkills).toEqual([]);
  });
});
