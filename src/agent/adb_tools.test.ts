// ADB 工具（手机自测闭环）：只测 TS 侧的参数拼装 / 审批标记 / 路径与结果处理。
// 真 adb 调用在 Rust：src-tauri/src/adb.rs 的单测覆盖解析与 PNG 头。

import { describe, expect, it, vi } from 'vitest';
import type { PluginContext } from '@/core/types';

const calls: Array<{ cmd: string; args: Record<string, unknown> }> = [];
const handlers: Record<string, (args: Record<string, unknown>) => unknown> = {};
/** settings 槽（adb_unlock 的 PIN 从这里读） */
const storeHook = vi.hoisted(() => ({ settings: '' }));

vi.mock('@/ui/api', () => ({
  callForeground: async (cmd: string, args: Record<string, unknown>, signal?: AbortSignal) => {
    signal?.throwIfAborted();
    calls.push({ cmd, args });
    return handlers[cmd]!(args);
  },
  call: async (cmd: string, args: Record<string, unknown> = {}) => {
    calls.push({ cmd, args });
    const h = handlers[cmd];
    if (!h) throw new Error(`未预期的命令：${cmd}`);
    return h(args);
  },
  api: {
    storeRead: async (key: string) => (key === 'settings' ? storeHook.settings : ''),
  },
}));

const { createBuiltinRegistry } = await import('./tools');
const { createAdbTools } = await import('./adb_tools');

const WS = '\\\\?\\C:\\Users\\me\\JustJump';
const ctx: PluginContext = {
  workspacePath: WS,
  sessionId: 's1',
  signal: new AbortController().signal,
};

const tool = (name: string) => {
  const t = createAdbTools().find((x) => x.definition.name === name);
  if (!t) throw new Error(`没有工具 ${name}`);
  return t;
};

const ADB = [
  'adb_devices',
  'adb_screenshot',
  'adb_current',
  'adb_unlock',
  'adb_ui',
  'adb_shell',
  'adb_tap',
  'adb_swipe',
  'adb_key',
  'adb_install',
  'adb_logcat',
];

describe('注册与审批', () => {
  it('11 个 adb 工具都注册进了内置 registry', () => {
    const r = createBuiltinRegistry();
    for (const n of ADB) expect(r.has(n), n).toBe(true);
  });

  it('只有改手机状态的需要确认；看设备/截图/看日志不用', () => {
    const need = new Set(['adb_shell', 'adb_tap', 'adb_swipe', 'adb_key', 'adb_install']);
    for (const t of createAdbTools()) {
      expect(t.requiresApproval, t.definition.name).toBe(need.has(t.definition.name));
    }
  });
});

describe('adb_devices', () => {
  it('列出设备；一台都没有时给可行动的提示', async () => {
    handlers.adb_devices = () => [
      { serial: 'emulator-5554', state: 'device', model: 'sdk_gphone64_x86_64' },
      { serial: 'R58M', state: 'unauthorized', model: null },
    ];
    const r = await tool('adb_devices').execute({}, ctx);
    const j = JSON.parse(r.content);
    expect(j.count).toBe(2);
    expect(j.devices[0].serial).toBe('emulator-5554');
    expect(j.devices[1].state).toBe('unauthorized');

    handlers.adb_devices = () => [];
    const empty = JSON.parse((await tool('adb_devices').execute({}, ctx)).content);
    expect(empty.count).toBe(0);
    expect(empty.hint).toContain('USB');
  });
});

describe('输入类：argv 拼得对（不过 shell，所以坐标/命令原样传）', () => {
  it('adb_tap 取整后拼 input tap', async () => {
    calls.length = 0;
    handlers.adb_run = () => ({ exit_code: 0, stdout: '', stderr: '', timed_out: false, duration_ms: 5 });
    const r = await tool('adb_tap').execute({ x: 108.4, y: 2000, serial: ' emulator-5554 ' }, ctx);
    expect(r.ok).toBe(true);
    const c = calls.find((x) => x.cmd === 'adb_run')!;
    expect(c.args.serial).toBe('emulator-5554');
    expect(c.args.argv).toEqual(['shell', 'input tap 108 2000']);
  });

  it('adb_swipe 带默认 300ms 时长', async () => {
    calls.length = 0;
    handlers.adb_run = () => ({ exit_code: 0, stdout: '', stderr: '', timed_out: false, duration_ms: 5 });
    await tool('adb_swipe').execute({ x1: 500, y1: 1500, x2: 500, y2: 800 }, ctx);
    const c = calls.find((x) => x.cmd === 'adb_run')!;
    expect(c.args.argv).toEqual(['shell', 'input swipe 500 1500 500 800 300']);
    expect(c.args.serial).toBeNull();
  });

  it('adb_key 只接受数字 keycode 或 KEYCODE_ 名字（防止拼进奇怪的字符串）', async () => {
    calls.length = 0;
    handlers.adb_run = () => ({ exit_code: 0, stdout: '', stderr: '', timed_out: false, duration_ms: 5 });
    const bad = await tool('adb_key').execute({ key: '4; rm -rf /' }, ctx);
    expect(bad.ok).toBe(false);
    expect(calls.length).toBe(0);

    await tool('adb_key').execute({ key: 'KEYCODE_HOME' }, ctx);
    const c = calls.find((x) => x.cmd === 'adb_run')!;
    expect(c.args.argv).toEqual(['shell', 'input keyevent KEYCODE_HOME']);
  });

  it('adb_shell 把命令原样交给手机 shell', async () => {
    calls.length = 0;
    handlers.adb_run = () => ({
      exit_code: 0,
      stdout: 'sdk_gphone64_x86_64\n',
      stderr: '',
      timed_out: false,
      duration_ms: 30,
    });
    const r = await tool('adb_shell').execute({ command: 'getprop ro.product.model' }, ctx);
    expect(r.ok).toBe(true);
    const c = calls.find((x) => x.cmd === 'adb_run')!;
    expect(c.args.argv).toEqual(['shell', 'getprop ro.product.model']);
  });
});

describe('adb_screenshot', () => {
  it('落盘路径在工作区里、是 png，并把尺寸报出来', async () => {
    calls.length = 0;
    handlers.adb_screenshot = (args) => ({
      path: args.outPath,
      width: 1080,
      height: 2400,
      bytes: 12345,
    });
    handlers.read_image_b64 = () => 'data:image/png;base64,AAAA';
    const r = await tool('adb_screenshot').execute({ path: 'shots' }, ctx);
    expect(r.ok).toBe(true);
    const j = JSON.parse(r.content);
    expect(j.size).toBe('1080x2400');
    expect(String(j.saved)).toContain('shots');
    expect(String(j.saved).toLowerCase().endsWith('.png')).toBe(true);
    expect(String(j.saved)).toContain('JustJump');
    expect(j.hint).toContain('adb_tap');
  });
});

describe('adb_install', () => {
  it('相对路径按工作区拼（去掉 \\\\?\\ 前缀），输出 Success 才算成功', async () => {
    calls.length = 0;
    handlers.adb_run = () => ({
      exit_code: 0,
      stdout: 'Performing Streamed Install\r\nSuccess\r\n',
      stderr: '',
      timed_out: false,
      duration_ms: 2000,
    });
    const r = await tool('adb_install').execute(
      { apk: 'app/build/outputs/apk/debug/app-debug.apk' },
      ctx,
    );
    expect(r.ok).toBe(true);
    const c = calls.find((x) => x.cmd === 'adb_run')!;
    expect(c.args.argv).toEqual([
      'install',
      '-r',
      'C:\\Users\\me\\JustJump\\app\\build\\outputs\\apk\\debug\\app-debug.apk',
    ]);

    handlers.adb_run = () => ({
      exit_code: 1,
      stdout: 'Failure [INSTALL_FAILED_UPDATE_INCOMPATIBLE]',
      stderr: '',
      timed_out: false,
      duration_ms: 900,
    });
    const bad = await tool('adb_install').execute({ apk: 'a.apk' }, ctx);
    expect(bad.ok).toBe(false);
    expect(JSON.parse(bad.content).hint).toContain('卸载');
  });

  it('不给 apk：自动找最新构建的 apk；同一批的 split 走 install-multiple', async () => {
    calls.length = 0;
    handlers.adb_find_apks = () => [
      { path: 'C:\\ws\\app\\build\\outputs\\apk\\debug\\app-x86_64.apk', size: 10, modified: 1000 },
      { path: 'C:\\ws\\app\\build\\outputs\\apk\\debug\\app-arm64-v8a.apk', size: 10, modified: 999 },
      { path: 'C:\\ws\\app\\build\\outputs\\apk\\debug\\old.apk', size: 10, modified: 10 },
    ];
    handlers.adb_run = () => ({
      exit_code: 0,
      stdout: 'Performing Streamed Install\nSuccess\n',
      stderr: '',
      timed_out: false,
      duration_ms: 100,
    });
    const r = await tool('adb_install').execute({}, ctx);
    expect(r.ok).toBe(true);
    const c = calls.find((x) => x.cmd === 'adb_run')!;
    expect(c.args.argv).toEqual([
      'install-multiple',
      '-r',
      'C:\\ws\\app\\build\\outputs\\apk\\debug\\app-x86_64.apk',
      'C:\\ws\\app\\build\\outputs\\apk\\debug\\app-arm64-v8a.apk',
    ]);
    const j = JSON.parse(r.content);
    expect(j.multiple).toBe(true);
    expect(j.apks).toBe(2);
    expect(j.next).toContain('adb_screenshot');
  });

  it('找不到 apk 时说清楚下一步是去构建', async () => {
    handlers.adb_find_apks = () => [];
    const r = await tool('adb_install').execute({}, ctx);
    expect(r.ok).toBe(false);
    const j = JSON.parse(r.content);
    expect(j.error).toBe('NO_APK');
    expect(j.hint).toContain('gradlew');
  });

  it('签名冲突 + reinstall:true：读包名 → 卸载 → 再装 → 成功', async () => {
    calls.length = 0;
    handlers.apk_badging = () => ({ package: 'com.justjump.app', version_name: '1.0' });
    let installs = 0;
    handlers.adb_run = (args) => {
      const argv = args.argv as string[];
      if (argv[0] === 'install' && installs++ === 0) {
        return {
          exit_code: 1,
          stdout: 'Failure [INSTALL_FAILED_UPDATE_INCOMPATIBLE: Existing package com.justjump.app signatures do not match newer version]',
          stderr: '',
          timed_out: false,
          duration_ms: 100,
        };
      }
      if (argv[0] === 'uninstall') {
        return { exit_code: 0, stdout: 'Success', stderr: '', timed_out: false, duration_ms: 50 };
      }
      return { exit_code: 0, stdout: 'Success', stderr: '', timed_out: false, duration_ms: 50 };
    };
    const r = await tool('adb_install').execute({ apk: 'a.apk', reinstall: true }, ctx);
    expect(r.ok).toBe(true);
    const seen = calls.filter((x) => x.cmd === 'adb_run').map((x) => (x.args.argv as string[])[0]);
    expect(seen).toEqual(['install', 'uninstall', 'install']);
    expect(JSON.parse(r.content).reinstalled).toBe(true);
  });

  it('launch:true → 用 aapt 读到的 launchable-activity 直接 am start', async () => {
    calls.length = 0;
    handlers.apk_badging = () => ({
      package: 'com.justjump.app',
      version_name: '1.3',
      launchable: 'com.justjump.app.MainActivity',
    });
    handlers.adb_run = () => ({
      exit_code: 0,
      stdout: 'Success',
      stderr: '',
      timed_out: false,
      duration_ms: 80,
    });
    const r = await tool('adb_install').execute({ apk: 'a.apk', launch: true }, ctx);
    const runs = calls.filter((x) => x.cmd === 'adb_run').map((x) => x.args.argv as string[]);
    expect(runs).toContainEqual(['shell', 'am start -n com.justjump.app/com.justjump.app.MainActivity']);
    const j = JSON.parse(r.content);
    expect(j.package).toBe('com.justjump.app');
    expect(j.version).toBe('1.3');
    expect(j.launched).toBe(true);
  });

  it('被系统拦下（USER_RESTRICTED）时给出「去开 USB 安装」的提示', async () => {
    handlers.adb_badging = () => null;
    handlers.adb_run = () => ({
      exit_code: 1,
      stdout: 'Failure [INSTALL_FAILED_USER_RESTRICTED]',
      stderr: '',
      timed_out: false,
      duration_ms: 80,
    });
    const r = await tool('adb_install').execute({ apk: 'a.apk' }, ctx);
    expect(r.ok).toBe(false);
    expect(JSON.parse(r.content).hint).toContain('USB 安装');
  });
});

describe('adb_logcat', () => {
  it('filter 只留命中行，行数有上限', async () => {
    calls.length = 0;
    handlers.adb_run = () => ({
      exit_code: 0,
      stdout: [
        'I/ActivityManager: Start proc com.justjump',
        'E/AndroidRuntime: FATAL EXCEPTION: main',
        'D/JustJump: score=42',
      ].join('\n'),
      stderr: '',
      timed_out: false,
      duration_ms: 10,
    });
    const r = await tool('adb_logcat').execute({ lines: 50, filter: 'fatal' }, ctx);
    const j = JSON.parse(r.content);
    expect(j.lines).toBe(1);
    expect(j.text).toContain('FATAL EXCEPTION');

    const c = calls.find((x) => x.cmd === 'adb_run')!;
    expect(c.args.argv).toEqual(['logcat', '-d', '-t', '50']);
  });
});

describe('adb_current：感知当前屏幕', () => {
  it('前台 App/Activity、分辨率密度、亮/锁屏；睡着时给唤醒提示', async () => {
    handlers.adb_ui_state = () => ({
      package: 'com.justjump.app',
      activity: '.MainActivity',
      component: 'com.justjump.app/.MainActivity',
      focus: 'Window{com.android.systemui:3d6d079 u0 NotificationShade type=2040}',
      width: 1260,
      height: 2800,
      density: 560,
      wakefulness: 'Asleep',
      asleep: true,
    });
    const r = await tool('adb_current').execute({}, ctx);
    expect(r.ok).toBe(true);
    const j = JSON.parse(r.content);
    expect(j.component).toBe('com.justjump.app/.MainActivity');
    expect(j.width).toBe(1260);
    expect(j.density).toBe(560);
    expect(j.hint).toContain('224');
  });

  it('adb_screenshot：睡眠/锁屏先自动尝试解锁，解不开就带警告；并带上前台界面', async () => {
    vi.useFakeTimers();
    calls.length = 0;
    storeHook.settings = '';
    handlers.adb_screenshot = (args) => ({ path: args.outPath, width: 1260, height: 2800, bytes: 9 });
    handlers.adb_run = () => ({
      exit_code: 0,
      stdout: '',
      stderr: '',
      timed_out: false,
      duration_ms: 20,
    });
    handlers.adb_ui_state = () => ({
      package: 'com.justjump.app',
      activity: '.MainActivity',
      component: 'com.justjump.app/.MainActivity',
      focus: 'Window{x}',
      width: 1260,
      height: 2800,
      density: 560,
      wakefulness: 'Asleep',
      asleep: true,
      keyguard: true,
    });
    const p = tool('adb_screenshot').execute({}, ctx);
    await vi.advanceTimersByTimeAsync(10_000);
    const j = JSON.parse((await p).content);
    expect(j.foreground).toBe('com.justjump.app/.MainActivity');
    expect(j.autoUnlock.join(' ')).toContain('唤醒');
    expect(j.warning).toContain('睡眠');
    vi.useRealTimers();
  });
});

describe('adb_ui：找控件位置（不用估像素）', () => {
  const nodes = [
    {
      text: '开始游戏',
      desc: '',
      id: 'com.justjump.app:id/btn_start',
      class: 'android.widget.Button',
      clickable: true,
      bounds: [330, 1900, 930, 2040],
      center: [630, 1970],
    },
    {
      text: '',
      desc: '当前分数',
      id: 'com.justjump.app:id/score',
      class: 'android.widget.TextView',
      clickable: false,
      bounds: [560, 300, 700, 380],
      center: [630, 340],
    },
    {
      text: '设置',
      desc: '',
      id: 'com.justjump.app:id/btn_setting',
      class: 'android.widget.Button',
      clickable: true,
      bounds: [100, 1900, 300, 2040],
      center: [200, 1970],
    },
  ];

  it('按文字筛到按钮 → center 直接喂 adb_tap', async () => {
    delete handlers.adb_ui_state; // adb_ui 会先查状态；这里让查询抛错走「不拦着」的分支
    handlers.adb_ui_dump = () => nodes;
    const r = await tool('adb_ui').execute({ text: '开始' }, ctx);
    expect(r.ok).toBe(true);
    const j = JSON.parse(r.content);
    expect(j.total).toBe(3);
    expect(j.matched).toBe(1);
    expect(j.nodes[0].center).toEqual([630, 1970]);
    expect(j.nodes[0].class).toBe('Button');
    expect(j.hint).toContain('adb_tap');
  });

  it('只点可点的 + 按 id 筛；没匹配时提示看全表', async () => {
    delete handlers.adb_ui_state;
    handlers.adb_ui_dump = () => nodes;
    const clickable = JSON.parse((await tool('adb_ui').execute({ clickable: true }, ctx)).content);
    expect(clickable.matched).toBe(2);
    const byId = JSON.parse((await tool('adb_ui').execute({ id: 'btn_setting' }, ctx)).content);
    expect(byId.matched).toBe(1);
    expect(byId.nodes[0].text).toBe('设置');
    const none = JSON.parse((await tool('adb_ui').execute({ text: '不存在的按钮' }, ctx)).content);
    expect(none.matched).toBe(0);
    expect(none.hint).toContain('没匹配到');
  });
});

describe('adb_unlock：息屏 / 锁屏自动唤醒解锁', () => {
  const awakeUnlocked = {
    package: 'com.justjump.app',
    activity: '.MainActivity',
    component: 'com.justjump.app/.MainActivity',
    focus: 'Window{app}',
    width: 1260,
    height: 2800,
    density: 560,
    wakefulness: 'Awake',
    asleep: false,
    keyguard: false,
  };
  const asleepLocked = { ...awakeUnlocked, wakefulness: 'Asleep', asleep: true, keyguard: true };
  const awakeLocked = { ...awakeUnlocked, keyguard: true };

  /** 按调用顺序返回状态（用完后一直返回最后一个） */
  const seq = (states: unknown[]) => {
    let i = 0;
    handlers.adb_ui_state = () => states[Math.min(i++, states.length - 1)];
  };
  const runUnlock = async (args: Record<string, unknown>) => {
    const p = tool('adb_unlock').execute(args, ctx);
    await vi.advanceTimersByTimeAsync(10_000);
    return p;
  };
  const shellCalls = () =>
    calls
      .filter((x) => x.cmd === 'adb_run')
      .map((x) => String((x.args.argv as string[])[1] ?? ''));

  it('已经亮着且没锁：什么都不做', async () => {
    vi.useFakeTimers();
    calls.length = 0;
    seq([awakeUnlocked]);
    const r = await runUnlock({});
    const j = JSON.parse(r.content);
    expect(j.unlocked).toBe(true);
    expect(j.already).toBe(true);
    expect(calls.filter((x) => x.cmd === 'adb_run')).toHaveLength(0);
    vi.useRealTimers();
  });

  it('息屏+锁屏 + 给 PIN：唤醒 → 上滑 → 输 PIN → 确认 → 解开', async () => {
    vi.useFakeTimers();
    calls.length = 0;
    storeHook.settings = '';
    handlers.adb_run = () => ({
      exit_code: 0,
      stdout: '',
      stderr: '',
      timed_out: false,
      duration_ms: 20,
    });
    seq([asleepLocked, awakeLocked, awakeLocked, awakeUnlocked]);
    const r = await runUnlock({ pin: '1234', stay_on: true });
    const j = JSON.parse(r.content);
    expect(j.unlocked).toBe(true);
    const shells = shellCalls();
    expect(shells[0]).toBe('input keyevent 224'); // 唤醒
    expect(shells[1]).toContain('input swipe'); // 上滑
    expect(shells.some((s) => s === "input text '1234'")).toBe(true); // 输 PIN（单引号包住，防 sh 元字符）
    expect(shells.some((s) => s === 'input keyevent 66')).toBe(true); // 确认
    expect(shells.some((s) => s === 'svc power stayon true')).toBe(true);
    expect(j.keyguard).toBe(false);
    vi.useRealTimers();
  });

  it('没 PIN：回报 needsPin，不去瞎试输入', async () => {
    vi.useFakeTimers();
    calls.length = 0;
    storeHook.settings = '';
    handlers.adb_run = () => ({
      exit_code: 0,
      stdout: '',
      stderr: '',
      timed_out: false,
      duration_ms: 20,
    });
    seq([awakeLocked, awakeLocked]);
    const r = await runUnlock({});
    const j = JSON.parse(r.content);
    expect(r.ok).toBe(false);
    expect(j.needsPin).toBe(true);
    expect(j.hint).toContain('设置');
    expect(shellCalls().some((s) => s.startsWith('input text'))).toBe(false);
    vi.useRealTimers();
  });

  it('PIN 从设置里读（不用模型知道密码）', async () => {
    vi.useFakeTimers();
    calls.length = 0;
    storeHook.settings = JSON.stringify({ androidUnlockPin: '2468' });
    handlers.adb_run = () => ({
      exit_code: 0,
      stdout: '',
      stderr: '',
      timed_out: false,
      duration_ms: 20,
    });
    seq([asleepLocked, awakeLocked, awakeLocked, awakeUnlocked]);
    const r = await runUnlock({});
    expect(JSON.parse(r.content).unlocked).toBe(true);
    expect(shellCalls().some((s) => s === "input text '2468'")).toBe(true);
    // 结果里绝不能出现密码
    expect(r.content).not.toContain('2468');
    storeHook.settings = '';
    vi.useRealTimers();
  });

  it('adb_tap：息屏时先自动唤醒+解锁（用存好的 PIN），再点', async () => {
    vi.useFakeTimers();
    calls.length = 0;
    storeHook.settings = JSON.stringify({ androidUnlockPin: '2468' });
    handlers.adb_run = () => ({
      exit_code: 0,
      stdout: '',
      stderr: '',
      timed_out: false,
      duration_ms: 20,
    });
    seq([asleepLocked, awakeLocked, awakeLocked, awakeUnlocked]);
    const p = tool('adb_tap').execute({ x: 630, y: 1970 }, ctx);
    await vi.advanceTimersByTimeAsync(10_000);
    const r = await p;
    expect(r.ok).toBe(true);
    const j = JSON.parse(r.content);
    expect(j.autoUnlock.join(' ')).toContain('输入 PIN');
    const shells = shellCalls();
    expect(shells[shells.length - 1]).toBe('input tap 630 1970');
    storeHook.settings = '';
    vi.useRealTimers();
  });

  it('adb_tap：没有 PIN 解不开 → SCREEN_LOCKED，不去点黑屏', async () => {
    vi.useFakeTimers();
    calls.length = 0;
    storeHook.settings = '';
    handlers.adb_run = () => ({
      exit_code: 0,
      stdout: '',
      stderr: '',
      timed_out: false,
      duration_ms: 20,
    });
    seq([awakeLocked, awakeLocked]);
    const p = tool('adb_tap').execute({ x: 630, y: 1970 }, ctx);
    await vi.advanceTimersByTimeAsync(10_000);
    const r = await p;
    expect(r.ok).toBe(false);
    const j = JSON.parse(r.content);
    expect(j.error).toBe('SCREEN_LOCKED');
    expect(j.hint).toContain('设置');
    expect(shellCalls().some((s) => s.startsWith('input tap'))).toBe(false);
    vi.useRealTimers();
  });
});
