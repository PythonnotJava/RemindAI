import { ask, open } from '@tauri-apps/plugin-dialog';
import { flushChatWrites, useApp } from '@/state/store';
import { call } from '@/ui/api';
import { listPlugins, setPluginEnabled } from '@/plugins/installed';
import type { SlashCommand } from './components/SlashMenu';

let selecting = false;
let switching = false;
export const versionSwitching = () => switching;

function idle() {
  if (Object.values(useApp.getState().runs).some(run => run?.running)) {
    throw new Error('还有对话任务在运行。请等任务完成后再切换版本。');
  }
}

/** Direct composer actions only. They never enter the prompt, shared registry or history. */
export async function runLocalAction(action: NonNullable<SlashCommand['localAction']>, input: string): Promise<boolean> {
  if (selecting || switching) return false;
  selecting = true;
  try {
    if (action === 'plugin-remove') {
      const list = await listPlugins();
      const plugin = list.find(p => p.id === input);
      if (!plugin) {
        throw new Error('请在 /plugin-remove 后填写插件 ID。已安装 ' + (list.map(p => p.id).join('、') || '（无）'));
      }
      if (!await ask('停用全局插件 ' + input + '？已开始的调用可以完成，后续调用将被阻止。', { title: '停用插件', kind: 'warning' })) return false;
      await setPluginEnabled(plugin, false);
      useApp.getState().toast('success', '已停用 ' + input);
      return true;
    }
    idle();
    const rollback = action === 'self-rollback';
    if (rollback && input) throw new Error('/self-rollback 不接受路径，将恢复上一次切换前的程序');
    const path = rollback ? null : (input.replace(/^"(.*)"$/, '$1') || await open({
      title: '选择可信的 RemindAI 候选程序', multiple: false, directory: false,
      filters: [{ name: 'RemindAI', extensions: ['exe'] }],
    }));
    if (!rollback && !path) return false;
    const pending = await call<{ token: string; path: string; target: string; size: number }>('version_prepare', { path });
    let consumed = false;
    try {
      const confirmed = await ask([
        rollback ? '准备恢复上一个程序版本。' : '只运行你信任的本地构建。兼容性检查不验证发布者身份。',
        '来源 ' + pending.path + ' (' + (pending.size / 1048576).toFixed(1) + ' MiB)',
        '目标 ' + pending.target,
        '确认后将退出并重启 RemindAI。启动失败会尝试自动恢复。仅替换 EXE，不回退数据库、资源和设置。',
      ].join('\n\n'), { title: rollback ? '确认回滚' : '确认本机更新', kind: 'warning' });
      if (!confirmed) return false;
      switching = true;
      await flushChatWrites();
      idle();
      consumed = true;
      const result = await call<boolean>('version_apply', { token: pending.token, confirmed: true });
      switching = result;
      return result;
    } catch (e) {
      switching = false;
      throw e;
    } finally {
      if (!consumed) await call('version_apply', { token: pending.token, confirmed: false }).catch(() => undefined);
    }
  } finally {
    selecting = false;
  }
}
