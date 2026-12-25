import { afterEach, expect, it, vi } from 'vitest';
import { notify } from './system';

afterEach(() => { vi.unstubAllGlobals(); });

function setup(focused: boolean, hidden = false) {
  const sent = vi.fn();
  class TestNotification {
    static permission = 'granted';
    constructor(title: string, opts: NotificationOptions) { sent(title, opts.body); }
  }
  vi.stubGlobal('Notification', TestNotification);
  vi.stubGlobal('window', { Notification: TestNotification });
  vi.stubGlobal('document', { hidden, hasFocus: () => focused });
  return sent;
}

const task = { title: 'RemindAI', body: '任务完成' };

it('窗口处于前台时不打扰', async () => {
  const sent = setup(true);
  await notify(task);
  expect(sent).not.toHaveBeenCalled();
});

it('失焦或最小化时只通知一次', async () => {
  const sent = setup(false);
  await notify(task);
  expect(sent).toHaveBeenCalledTimes(1);
  expect(sent).toHaveBeenCalledWith(task.title, task.body);
  const minimized = setup(true, true);
  await notify(task);
  expect(minimized).toHaveBeenCalledTimes(1);
});

it('通知权限确认后已返回前台时不再发送', async () => {
  const sent = setup(false);
  const pending = notify(task);
  vi.stubGlobal('document', { hidden: false, hasFocus: () => true });
  await pending;
  expect(sent).not.toHaveBeenCalled();
});
