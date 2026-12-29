// ADB 工具 —— 手机（Android）版的「自测闭环」。
//
// 桌面那套：window_list / window_capture / window_text / mouse_click / key_press / log_tail。
// 手机版：adb_devices（设备）/ adb_screenshot（抓屏）/ adb_current（前台界面 + 亮锁屏）/
//         adb_ui（控件表：文字 + bounds + center，找按钮不用估像素）/ adb_shell /
//         adb_tap·adb_swipe·adb_key（输入）/ adb_install（装 apk）/ adb_logcat（日志）。
//
// 全部走 Rust 的 adb_* 命令（不过 shell）：adb 路径由 Rust 找（PATH → ANDROID_HOME），
// 参数按 argv 传（adb shell 的引号/坐标不用跟 PowerShell 的转义规则搏斗）。
// 截图落进工作区后走现有 images 管线 —— 模型卡勾了「支持图片」就能直接看手机屏。

import type { ToolPlugin } from '@/core/types';
import { api, call, callForeground } from '@/ui/api';
import { outputPathIn, stripExtendedPrefix } from '@/core/paths';
import { modelImageFromPath } from '@/core/model_image';

interface AdbDevice {
  serial: string;
  state: string;
  model?: string | null;
  product?: string | null;
  device?: string | null;
}

interface AdbExecOut {
  stdout: string;
  stderr: string;
  exit_code: number;
  timed_out: boolean;
  duration_ms: number;
}

interface AdbShot {
  path: string;
  width: number;
  height: number;
  bytes: number;
}

interface AdbUiState {
  package?: string | null;
  activity?: string | null;
  component?: string | null;
  focus?: string | null;
  width: number;
  height: number;
  density: number;
  wakefulness: string;
  asleep: boolean;
  keyguard: boolean;
}

interface UiNode {
  text: string;
  desc: string;
  id: string;
  class: string;
  clickable: boolean;
  bounds: [number, number, number, number];
  center: [number, number];
}

const stamp = (): string =>
  new Date().toISOString().replace(/[-:T]/g, '').slice(0, 15).replace('.', '');

const serialOf = (args: Record<string, unknown>): string | null => {
  const s = typeof args.serial === 'string' ? args.serial.trim() : '';
  return s || null;
};

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** 给结果用的界面摘要（不要塞整份 dumpsys） */
const uiSummary = (st: AdbUiState) => ({
  wakefulness: st.wakefulness,
  keyguard: st.keyguard,
  ...(st.component ? { foreground: st.component } : {}),
  ...(st.focus ? { focusWindow: st.focus.slice(0, 160) } : {}),
  size: `${st.width}x${st.height}`,
});

/**
 * 设置里保存的手机解锁 PIN（设置 → 手机（Android））。
 *
 * 为什么从设置读而不是让模型传：密码不该进模型上下文（会被写进历史、日志、缓存）。
 * 用户填一次，之后 adb_unlock 自己用。
 */
async function savedUnlockPin(): Promise<string> {
  try {
    const raw = await api.storeRead('settings');
    if (!raw) return '';
    const j = JSON.parse(raw) as { androidUnlockPin?: unknown };
    return typeof j.androidUnlockPin === 'string' ? j.androidUnlockPin.trim() : '';
  } catch {
    return '';
  }
}

/** `adb [-s serial] <argv…>` */
const adbRun = (signal: AbortSignal, serial: string | null, argv: string[], timeoutMs?: number) =>
  callForeground<AdbExecOut>('adb_run', { serial, argv, timeoutMs: timeoutMs ?? null }, signal);

function fail(error: string, message: string, hint?: string) {
  return {
    ok: false,
    content: JSON.stringify({ error, message, ...(hint ? { hint } : {}) }),
  };
}

const ADB_HINT =
  '先 adb_devices 看有没有设备；没有 adb 的话用 env_probe 看 adb 一项的路径（或设 ANDROID_HOME）';

const adbDevices: ToolPlugin = {
  id: 'builtin.adb.devices',
  requiresApproval: false,
  definition: {
    name: 'adb_devices',
    description:
      '列出连着的 Android 设备：serial / 状态（device、offline、unauthorized…）/ 型号。' +
      '装 APK、截屏、点屏之前先看这里；只有一台设备时其它 adb_* 工具的 serial 可以不填。',
    parameters: { type: 'object', properties: {} },
  },
  async execute() {
    try {
      const list = await call<AdbDevice[]>('adb_devices');
      const devices = (list ?? []).map((d) => ({
        serial: d.serial,
        state: d.state,
        model: d.model ?? '',
        product: d.product ?? '',
      }));
      return {
        ok: true,
        content: JSON.stringify({
          count: devices.length,
          devices,
          ...(devices.length === 0
            ? {
                hint:
                  '没有设备：USB 插上并在手机上打开「USB 调试」，或先起模拟器，' +
                  '无线调试用 adb_shell 跑不了 —— 用 shell_exec 执行 adb connect ip:port。' +
                  'unauthorized 表示手机上还没点「允许调试」。',
              }
            : {}),
        }),
      };
    } catch (e) {
      return fail('ADB_FAILED', errText(e), ADB_HINT);
    }
  },
};

const adbScreenshot: ToolPlugin = {
  id: 'builtin.adb.screenshot',
  requiresApproval: false,
  definition: {
    name: 'adb_screenshot',
    description:
      '抓手机屏（adb exec-out screencap -p）存成 PNG 放进工作区，返回图片路径和尺寸。' +
      '这是判断「手机上现在显示什么」的硬证据；截图上看到的像素坐标就是 adb_tap 的 x / y。',
    parameters: {
      type: 'object',
      properties: {
        serial: { type: 'string', description: '设备 serial（多台设备时必填）' },
        path: { type: 'string', description: '保存位置（相对工作区，可选）' },
      },
    },
  },
  async execute(args, ctx) {
    const serial = serialOf(args);
    try {
      // 先确保亮屏且已解锁（睡着时截出来是黑的/锁屏）—— 解锁失败也照截，只是带警告
      let gate: { ok: boolean; auto?: string[]; needsPin?: boolean; state?: AdbUiState } = { ok: true };
      try {
        gate = await ensureReady(ctx.signal, serial);
      } catch {
        gate = { ok: true };
      }
      const st = gate.state ?? null;
      const out = outputPathIn({
        workspacePath: ctx.workspacePath,
        requested: typeof args.path === 'string' ? args.path : undefined,
        baseName: `${stamp()}-adb`,
        ext: 'png',
      });
      const shot = await call<AdbShot>('adb_screenshot', {
        serial,
        outPath: out,
      });
      const view = await modelImageFromPath(shot.path);
      return {
        ok: true,
        content: JSON.stringify({
          saved: shot.path,
          size: `${shot.width}x${shot.height}`,
          bytes: shot.bytes,
          ...(st?.component ? { foreground: st.component } : {}),
          ...(st?.focus ? { focusWindow: st.focus.slice(0, 160) } : {}),
          ...(gate.auto ? { autoUnlock: gate.auto } : {}),
          ...(st?.asleep
            ? {
                warning:
                  `屏幕还在睡眠（mWakefulness=${st.wakefulness}）：这张截图很可能是黑的/锁屏。` +
                  lockedHint(gate),
              }
            : {}),
          hint: '坐标就是这张图的像素：点某个按钮用 adb_tap { x, y }',
        }),
        ...(view ? { images: [view] } : {}),
      };
    } catch (e) {
      return fail('ADB_SCREENSHOT_FAILED', errText(e), ADB_HINT);
    }
  },
};

const adbCurrent: ToolPlugin = {
  id: 'builtin.adb.current',
  requiresApproval: false,
  definition: {
    name: 'adb_current',
    description:
      '手机「现在在哪」：前台 App 包名 + Activity、当前焦点窗口、屏幕分辨率/密度、亮屏还是锁屏。' +
      '也能看出是不是弹窗挡着（focus 会停在 systemui / 输入法上）。' +
      '注意：adb_screenshot / adb_tap / adb_ui 发现息屏或锁屏时会自动唤醒+解锁（设过 PIN 才行），' +
      '所以一般不用先查这个；要看「到底在哪个界面」时再调。',
    parameters: { type: 'object', properties: { serial: { type: 'string' } } },
  },
  async execute(args) {
    try {
      const st = await call<AdbUiState>('adb_ui_state', { serial: serialOf(args) });
      return {
        ok: true,
        content: JSON.stringify({
          ...st,
          ...(st.asleep
            ? { hint: '屏幕在睡眠：先 adb_unlock（设过 PIN 会自动输），或 adb_key 224 唤醒' }
            : {}),
        }),
      };
    } catch (e) {
      return fail('ADB_FAILED', errText(e), ADB_HINT);
    }
  },
};

const PIN_OK = /^[0-9A-Za-z!@#$%^*()_+\-.=]+$/;

const readUiState = (serial: string | null) => call<AdbUiState>('adb_ui_state', { serial });

interface UnlockOutcome {
  unlocked: boolean;
  already: boolean;
  needsPin: boolean;
  steps: string[];
  state: AdbUiState;
}

/**
 * 唤醒 + 解锁的实际动作（adb_unlock 与「截图 / 点屏前的自动解锁」共用）。
 *
 * 顺序：息屏 → keyevent 224 → 还锁着 → 上滑 → 还是锁着 → 输 PIN（参数 > 设置）→ 确认 → 复查；
 * 最多两轮。PIN 永远不进返回值（steps 里只有动作名）。
 */
async function unlockNow(
  signal: AbortSignal,
  serial: string | null,
  pinArg?: string,
  st0?: AdbUiState,
): Promise<UnlockOutcome> {
  let st = st0 ?? (await readUiState(serial));
  const steps: string[] = [];
  if (!st.asleep && !st.keyguard) {
    return { unlocked: true, already: true, needsPin: false, steps, state: st };
  }

  // 1. 息屏 → 唤醒（keyevent 224 走完会停在锁屏，还得解锁）
  if (st.asleep) {
    await adbRun(signal, serial, ['shell', 'input keyevent 224'], 15_000);
    steps.push('唤醒 keyevent 224');
    await sleep(600);
    st = await readUiState(serial);
  }

  let pin = (pinArg ?? '').trim();
  if (!pin) pin = await savedUnlockPin();
  if (pin && !PIN_OK.test(pin)) {
    throw new Error('PIN 里有不支持的字符（只做数字/字母/常见符号，不带引号和空格）');
  }

  const w = st.width || 1260;
  const h = st.height || 2800;
  const swipeUp = [
    'shell',
    `input swipe ${Math.round(w / 2)} ${Math.round(h * 0.78)} ${Math.round(w / 2)} ${Math.round(h * 0.32)} 250`,
  ];

  // 2. 最多试两轮：上滑拉出 PIN 键盘 → 输 PIN → 确认
  for (let attempt = 0; attempt < 2 && st.keyguard; attempt++) {
    await adbRun(signal, serial, swipeUp, 15_000);
    steps.push(`上滑（第 ${attempt + 1} 次）`);
    await sleep(600);
    st = await readUiState(serial);
    if (!st.keyguard) break;

    if (!pin) {
      return { unlocked: false, already: false, needsPin: true, steps, state: st };
    }
    await adbRun(signal, serial, ['shell', `input text '${pin}'`], 15_000);
    steps.push('输入 PIN');
    await sleep(250);
    await adbRun(signal, serial, ['shell', 'input keyevent 66'], 15_000);
    steps.push('确认 keyevent 66');
    await sleep(800);
    st = await readUiState(serial);
  }

  return {
    unlocked: !st.asleep && !st.keyguard,
    already: false,
    needsPin: false,
    steps,
    state: st,
  };
}

/**
 * 「动手之前先确认亮屏且已解锁」—— 截图 / 点屏 / 滑动 / 按键共用。
 *
 * 为什么要自动做：跑 UI 测试时手机几秒就息屏，模型不可能每一步都先查一次状态；
 * 睡着的时候点一下等于点黑屏（或者点在锁屏上），白烧一轮还容易误判成「按钮没反应」。
 */
async function ensureReady(signal: AbortSignal, serial: string | null): Promise<{
  ok: boolean;
  auto?: string[];
  needsPin?: boolean;
  state?: AdbUiState;
}> {
  let st: AdbUiState;
  try {
    st = await readUiState(serial);
  } catch {
    return { ok: true }; // 状态都读不到就别拦着，让后面的命令自己报错
  }
  if (!st.asleep && !st.keyguard) return { ok: true, state: st };
  const u = await unlockNow(signal, serial, undefined, st);
  if (u.unlocked) return { ok: true, auto: u.steps, state: u.state };
  return { ok: false, auto: u.steps, needsPin: u.needsPin, state: u.state };
}

/** 自动解锁失败时的统一说法（截图 / 点屏遇到锁屏） */
function lockedHint(gate: { needsPin?: boolean }): string {
  return gate.needsPin
    ? '手机还在锁屏：在 设置 → 手机（Android）里填一次解锁 PIN（或调 adb_unlock 传 pin），' +
        '之后这些工具会自动唤醒+解锁；图案锁 / 复杂密码不支持'
    : '手机还在锁屏/息屏，自动解锁没成：先 adb_unlock 看看状态（PIN 对不对）';
}

const adbUnlock: ToolPlugin = {
  id: 'builtin.adb.unlock',
  requiresApproval: false,
  definition: {
    name: 'adb_unlock',
    description: [
      '把手机弄到「亮屏且已解锁」：息屏先唤醒（keyevent 224），锁屏就上滑 + 输 PIN。',
      'PIN 优先用参数 pin；不传就用 设置 → 手机（Android）里存的解锁 PIN（密码不会出现在结果里）。',
      '只支持 PIN / 纯数字密码，图案锁和复杂密码不行。',
      '注：adb_screenshot / adb_tap / adb_swipe / adb_key 发现息屏或锁屏时会**自动**做这件事，',
      '一般不用手动调；stay_on:true 顺带让屏幕常亮（svc power stayon true），跑 UI 测试时省得半路又黑屏。',
    ].join('\n'),
    parameters: {
      type: 'object',
      properties: {
        pin: { type: 'string', description: '解锁 PIN（不填 = 用设置里存的那个）' },
        stay_on: { type: 'boolean', description: '同时让屏幕常亮（跑测试推荐）' },
        serial: { type: 'string' },
      },
    },
  },
  async execute(args, ctx) {
    const serial = serialOf(args);
    try {
      const u = await unlockNow(ctx.signal, serial, typeof args.pin === 'string' ? args.pin : undefined);
      let steps = u.steps;
      if (args.stay_on === true) {
        await adbRun(ctx.signal, serial, ['shell', 'svc power stayon true'], 15_000);
        steps = [...steps, '屏幕常亮 svc power stayon true'];
      }
      return {
        ok: u.unlocked,
        content: JSON.stringify({
          unlocked: u.unlocked,
          ...(u.already ? { already: true } : {}),
          ...(u.needsPin ? { needsPin: true } : {}),
          ...(u.needsPin
            ? {
                hint:
                  '手机设了 PIN：在 设置 → 手机（Android）里填一次解锁 PIN，或这次直接传 pin 参数；' +
                  '图案锁 / 复杂密码暂不支持',
              }
            : u.unlocked
              ? {}
              : { hint: '还没解开：PIN 可能不对，或这是图案锁（不支持）；可再调一次 adb_unlock' }),
          steps,
          ...uiSummary(u.state),
        }),
      };
    } catch (e) {
      return fail('ADB_UNLOCK_FAILED', errText(e), ADB_HINT);
    }
  },
};

const adbUi: ToolPlugin = {
  id: 'builtin.adb.ui',
  requiresApproval: false,
  definition: {
    name: 'adb_ui',
    description: [
      '列当前界面的控件（uiautomator dump → XML）：每条给 text / content-desc / resource-id / class /',
      'bounds / center。**找按钮别靠估像素**：adb_ui { text: "开始" } 拿到 center 直接 adb_tap。',
      '只列有信息量的（有文字、有描述，或可点）；默认给全表（最多 120 条），可用 text / id / clickable 过滤。',
      '读不到（屏幕睡眠、动画停不下来）就退回 adb_screenshot 看图。',
    ].join('\n'),
    parameters: {
      type: 'object',
      properties: {
        text: { type: 'string', description: '按文字/描述筛（包含，不区分大小写），如 "开始"、"登录"' },
        id: { type: 'string', description: '按 resource-id 筛（包含），如 "btn_start"' },
        clickable: { type: 'boolean', description: '只要可点的控件' },
        limit: { type: 'number', description: '最多返回多少条，默认 120' },
        serial: { type: 'string' },
      },
    },
  },
  async execute(args, ctx) {
    const serial = serialOf(args);
    try {
      // 锁屏上 dump 出来的是锁屏的控件（会把模型带偏）→ 先确认亮屏已解锁
      const gate = await ensureReady(ctx.signal, serial);
      if (!gate.ok) {
        return fail('SCREEN_LOCKED', '手机还在锁屏/息屏，读不到 App 的控件', lockedHint(gate));
      }
      const nodes = await call<UiNode[]>('adb_ui_dump', { serial });
      const textQ = typeof args.text === 'string' ? args.text.trim().toLowerCase() : '';
      const idQ = typeof args.id === 'string' ? args.id.trim().toLowerCase() : '';
      const onlyClickable = args.clickable === true;
      const limit = Math.max(1, Math.min(300, Number(args.limit) || 120));
      const all = Array.isArray(nodes) ? nodes : [];
      const matched = all.filter((n) => {
        if (onlyClickable && !n.clickable) return false;
        if (textQ && !`${n.text} ${n.desc}`.toLowerCase().includes(textQ)) return false;
        if (idQ && !n.id.toLowerCase().includes(idQ)) return false;
        return true;
      });
      return {
        ok: true,
        content: JSON.stringify({
          total: all.length,
          matched: matched.length,
          ...(gate.auto ? { autoUnlock: gate.auto } : {}),
          nodes: matched.slice(0, limit).map((n) => ({
            text: n.text || undefined,
            desc: n.desc || undefined,
            id: n.id || undefined,
            class: n.class.split('.').pop() || undefined,
            clickable: n.clickable || undefined,
            center: n.center,
            bounds: n.bounds,
          })),
          ...(matched.length > limit ? { truncated: true } : {}),
          ...(matched.length === 0
            ? {
                hint: '没匹配到：先不带过滤调一次 adb_ui 看全表；确认在正确的界面（adb_current）',
              }
            : { hint: '点它：adb_tap { "x": center[0], "y": center[1] }（center 就是像素坐标）' }),
        }),
      };
    } catch (e) {
      return fail(
        'ADB_UI_FAILED',
        errText(e),
        '失败时先 adb_current 看是不是锁屏/睡眠；再退化成 adb_screenshot 看图',
      );
    }
  },
};

const adbShell: ToolPlugin = {
  id: 'builtin.adb.shell',
  requiresApproval: true,
  definition: {
    name: 'adb_shell',
    description:
      '在手机上跑一条 shell 命令（adb shell …）：getprop / dumpsys / pm list packages / ' +
      'am start -n pkg/.Activity / settings get …。装 APK 用 adb_install、截图用 adb_screenshot、' +
      '点屏用 adb_tap（它们有专门工具，结果更干净）。',
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string', description: '手机上的命令，如 "getprop ro.product.model"' },
        serial: { type: 'string', description: '设备 serial（多台设备时必填）' },
        timeout_ms: { type: 'number', description: '超时毫秒，默认 60000' },
      },
      required: ['command'],
    },
  },
  async execute(args, ctx) {
    const command = String(args.command ?? '').trim();
    if (!command) return fail('INVALID_ARGS', 'command 不能为空');
    try {
      const out = await adbRun(ctx.signal,
        serialOf(args),
        ['shell', command],
        typeof args.timeout_ms === 'number' ? args.timeout_ms : 60_000,
      );
      return {
        ok: out.exit_code === 0 && !out.timed_out,
        content: JSON.stringify({
          exit_code: out.exit_code,
          timed_out: out.timed_out,
          duration_ms: out.duration_ms,
          stdout: out.stdout,
          stderr: out.stderr,
        }),
      };
    } catch (e) {
      return fail('ADB_FAILED', errText(e), ADB_HINT);
    }
  },
};

const adbTap: ToolPlugin = {
  id: 'builtin.adb.tap',
  requiresApproval: true,
  definition: {
    name: 'adb_tap',
    description:
      '点手机屏幕上的一个点（adb shell input tap）。x / y 用 adb_screenshot 那张图的像素坐标' +
      '（注意：截图是手机的真实像素，不是 CSS/缩放后的）。点完再 adb_screenshot 确认结果。' +
      '息屏/锁屏时会自动唤醒+解锁（设过 PIN 才行）。',
    parameters: {
      type: 'object',
      properties: {
        x: { type: 'number', description: '横坐标（像素）' },
        y: { type: 'number', description: '纵坐标（像素）' },
        serial: { type: 'string', description: '设备 serial（多台设备时必填）' },
      },
      required: ['x', 'y'],
    },
  },
  async execute(args, ctx) {
    const x = Number(args.x);
    const y = Number(args.y);
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      return fail('INVALID_ARGS', 'x / y 必须是数字（坐标取自 adb_screenshot 的像素）');
    }
    const serial = serialOf(args);
    try {
      // 睡着/锁屏时点下去等于点黑屏 —— 先自动唤醒+解锁（设过 PIN 才解得开）
      const gate = await ensureReady(ctx.signal, serial);
      if (!gate.ok) return fail('SCREEN_LOCKED', '手机还在锁屏/息屏，没法点屏', lockedHint(gate));
      const out = await adbRun(ctx.signal,
        serial,
        ['shell', `input tap ${Math.round(x)} ${Math.round(y)}`],
        15_000,
      );
      return {
        ok: out.exit_code === 0 && !out.timed_out,
        content: JSON.stringify({
          tapped: [Math.round(x), Math.round(y)],
          ...(gate.auto ? { autoUnlock: gate.auto } : {}),
          exit_code: out.exit_code,
          stderr: out.stderr,
        }),
      };
    } catch (e) {
      return fail('ADB_FAILED', errText(e), ADB_HINT);
    }
  },
};

const adbSwipe: ToolPlugin = {
  id: 'builtin.adb.swipe',
  requiresApproval: true,
  definition: {
    name: 'adb_swipe',
    description: '在手机屏幕上滑动（adb shell input swipe）：从 (x1,y1) 滑到 (x2,y2)，ms 是滑动时长。',
    parameters: {
      type: 'object',
      properties: {
        x1: { type: 'number' },
        y1: { type: 'number' },
        x2: { type: 'number' },
        y2: { type: 'number' },
        ms: { type: 'number', description: '滑动时长毫秒，默认 300' },
        serial: { type: 'string' },
      },
      required: ['x1', 'y1', 'x2', 'y2'],
    },
  },
  async execute(args, ctx) {
    const n = (k: string) => Number(args[k]);
    if (!['x1', 'y1', 'x2', 'y2'].every((k) => Number.isFinite(n(k)))) {
      return fail('INVALID_ARGS', 'x1 / y1 / x2 / y2 必须是数字');
    }
    const ms = Number.isFinite(n('ms')) ? Math.max(1, Math.round(n('ms'))) : 300;
    const serial = serialOf(args);
    try {
      const gate = await ensureReady(ctx.signal, serial);
      if (!gate.ok) return fail('SCREEN_LOCKED', '手机还在锁屏/息屏，没法滑动', lockedHint(gate));
      const out = await adbRun(ctx.signal,
        serial,
        [
          'shell',
          `input swipe ${Math.round(n('x1'))} ${Math.round(n('y1'))} ${Math.round(n('x2'))} ${Math.round(n('y2'))} ${ms}`,
        ],
        20_000,
      );
      return {
        ok: out.exit_code === 0 && !out.timed_out,
        content: JSON.stringify({
          swiped: true,
          ms,
          ...(gate.auto ? { autoUnlock: gate.auto } : {}),
          exit_code: out.exit_code,
          stderr: out.stderr,
        }),
      };
    } catch (e) {
      return fail('ADB_FAILED', errText(e), ADB_HINT);
    }
  },
};

const adbKey: ToolPlugin = {
  id: 'builtin.adb.key',
  requiresApproval: true,
  definition: {
    name: 'adb_key',
    description:
      '按一个按键（adb shell input keyevent）：HOME=3 / BACK=4 / ENTER=66 / POWER=26，' +
      '也可以直接写 KEYCODE_HOME 这类名字。',
    parameters: {
      type: 'object',
      properties: {
        key: { type: 'string', description: '数字 keycode 或 KEYCODE_XXX 名字' },
        serial: { type: 'string' },
      },
      required: ['key'],
    },
  },
  async execute(args, ctx) {
    const key = String(args.key ?? '').trim();
    if (!/^(\d{1,4}|KEYCODE_[A-Z0-9_]+)$/i.test(key)) {
      return fail('INVALID_ARGS', 'key 是数字 keycode（如 4）或 KEYCODE_HOME 这样的名字');
    }
    const serial = serialOf(args);
    try {
      // 注意：224（WAKEUP）/ 82 这类唤醒键本来就是关屏时用的 —— 不对它们做自动解锁
      const isWakeKey = /^(224|KEYCODE_WAKEUP|26|KEYCODE_POWER|82|KEYCODE_MENU)$/i.test(key);
      const gate: { ok: boolean; auto?: string[]; needsPin?: boolean } = isWakeKey
        ? { ok: true }
        : await ensureReady(ctx.signal, serial);
      if (!gate.ok) return fail('SCREEN_LOCKED', '手机还在锁屏/息屏，按键前需要先解开', lockedHint(gate));
      const out = await adbRun(ctx.signal, serial, ['shell', `input keyevent ${key}`], 15_000);
      return {
        ok: out.exit_code === 0 && !out.timed_out,
        content: JSON.stringify({
          key,
          ...(gate.auto ? { autoUnlock: gate.auto } : {}),
          exit_code: out.exit_code,
          stderr: out.stderr,
        }),
      };
    } catch (e) {
      return fail('ADB_FAILED', errText(e), ADB_HINT);
    }
  },
};

/** 绝对路径原样（去 `\\?\`），相对路径按工作区根拼；统一反斜杠（adb 只认 Windows 风格更保险） */
function absPath(raw: string, workspacePath: string): string {
  const isAbs = /^[A-Za-z]:[\\/]/.test(raw) || raw.startsWith('\\\\') || raw.startsWith('/');
  return (isAbs
    ? stripExtendedPrefix(raw)
    : `${stripExtendedPrefix(workspacePath).replace(/[\\/]+$/, '')}\\${raw.replace(/^[\\/]+/, '')}`
  ).replace(/\//g, '\\');
}

interface FoundApk {
  path: string;
  size: number;
  modified: number;
}

interface ApkBadging {
  package: string;
  version_name?: string | null;
  launchable?: string | null;
}

/** 安装失败码 → 人话（这几条是 Android 上真会撞到的） */
function installHint(text: string): string {
  if (/INSTALL_FAILED_UPDATE_INCOMPATIBLE/i.test(text)) {
    return '签名不一致（旧包不是同一把签名）：加 reinstall:true 先卸载再装（会清掉应用数据），或手动 adb_shell "pm uninstall <包名>"';
  }
  if (/INSTALL_FAILED_VERSION_DOWNGRADE/i.test(text)) {
    return '手机上装的版本更高：先卸载旧包，或把 versionCode 调大重新构建';
  }
  if (/INSTALL_FAILED_INSUFFICIENT_STORAGE/i.test(text)) {
    return '手机存储不够了：清一点再装';
  }
  if (/INSTALL_FAILED_USER_RESTRICTED|INSTALL_FAILED_ABORTED|INSTALL_CANCELED_BY_USER/i.test(text)) {
    return '手机拦下了安装：小米/vivo 等要在开发者选项里打开「USB 安装 / 允许通过 USB 安装应用」，装的时候看手机屏幕有没有确认框';
  }
  if (/INSTALL_PARSE_FAILED|INSTALL_FAILED_INVALID_APK/i.test(text)) {
    return 'APK 不完整或没签名：重新构建一次（shell_exec 跑 gradlew assembleDebug）';
  }
  if (/device offline|unauthorized|no devices/i.test(text)) {
    return '设备不在线/未授权：先 adb_devices 看状态，unauthorized 要在手机上点「允许 USB 调试」';
  }
  return '';
}

/** 从安装失败文案里抠包名（`Existing package com.foo signatures…`） */
function packageFromFailure(text: string): string {
  const m = /Existing package ([\w.]+)/i.exec(text) ?? /Package ([\w.]+)/.exec(text);
  return m?.[1] ?? '';
}

const adbInstall: ToolPlugin = {
  id: 'builtin.adb.install',
  requiresApproval: true,
  definition: {
    name: 'adb_install',
    description: [
      '把 APK 装到手机上（adb install -r），装完可以顺手启动。',
      'apk 可以不填、或填一个目录 —— 会自动在工作区里找**最新**的 .apk（gradle 输出路径别去猜；',
      '同一批产出的多个 split apk 会自动用 install-multiple 一起装）。',
      'reinstall:true = 签名不一致（INSTALL_FAILED_UPDATE_INCOMPATIBLE）时先卸载同包名再装（会清数据）；',
      'launch:true = 装完立刻启动主界面（用 aapt 读 launchable-activity），随后 adb_screenshot 就能看界面。',
      '返回里有 Success 才算真的装上了。',
    ].join('\n'),
    parameters: {
      type: 'object',
      properties: {
        apk: {
          type: 'string',
          description: 'APK 路径（相对工作区 / 绝对）或目录；不填 = 在整个工作区里找最新的 apk',
        },
        package: { type: 'string', description: '包名（重装 / 启动用；不填会用 aapt 从 apk 里读）' },
        reinstall: { type: 'boolean', description: '签名冲突时先卸载再装（会清掉应用数据）' },
        launch: { type: 'boolean', description: '装完立刻启动 app 主界面' },
        serial: { type: 'string', description: '设备 serial（多台设备时必填）' },
        timeout_ms: { type: 'number', description: '超时毫秒，默认 180000' },
      },
    },
  },
  async execute(args, ctx) {
    const raw = String(args.apk ?? '').trim();
    const serial = serialOf(args);
    const timeout = typeof args.timeout_ms === 'number' ? args.timeout_ms : 180_000;

    try {
      // ── 1. 定 apk：显式文件 / 目录里找 / 全工作区找最新的 ──
      let apks: string[];
      if (raw && /\.apk$/i.test(raw)) {
        apks = [absPath(raw, ctx.workspacePath)];
      } else {
        const root = raw ? absPath(raw, ctx.workspacePath) : stripExtendedPrefix(ctx.workspacePath);
        const found = await call<FoundApk[]>('adb_find_apks', { root, maxDepth: 6 });
        if (!found || found.length === 0) {
          return fail(
            'NO_APK',
            `在 ${root} 下没找到任何 .apk`,
            '先构建：shell_exec 跑 gradlew assembleDebug（或 assembleRelease），再回来装',
          );
        }
        const newest = found[0]!;
        // 同一目录、同一批产出（修改时间相差 ≤5 秒）的 apk 当作 split → install-multiple
        const dirOf = (p: string) => p.replace(/[\\/][^\\/]+$/, '').toLowerCase();
        const siblings = found.filter(
          (f) =>
            dirOf(f.path) === dirOf(newest.path) &&
            Math.abs(f.modified - newest.modified) <= 5,
        );
        apks = (siblings.length > 1 ? siblings : [newest]).map((f) => f.path);
      }

      // ── 2. 装 ──
      const argv = apks.length > 1 ? ['install-multiple', '-r', ...apks] : ['install', '-r', apks[0]!];
      let out = await adbRun(ctx.signal, serial, argv, timeout);
      const textOf = (o: AdbExecOut) => `${o.stdout}\n${o.stderr}`;
      let reinstalled = false;
      let hint = '';

      if (!/Success/i.test(textOf(out)) && /INSTALL_FAILED_UPDATE_INCOMPATIBLE/i.test(textOf(out))) {
        // 包名：参数 > 失败文案 > aapt 读 apk
        let pkg = typeof args.package === 'string' ? args.package.trim() : '';
        if (!pkg) pkg = packageFromFailure(textOf(out));
        if (!pkg) {
          try {
            const info = await call<ApkBadging | null>('apk_badging', { path: apks[0]! });
            pkg = info?.package ?? '';
          } catch {
            /* 读不到就算了 */
          }
        }
        if (args.reinstall === true && pkg) {
          await adbRun(ctx.signal, serial, ['uninstall', pkg], 60_000);
          out = await adbRun(ctx.signal, serial, argv, timeout);
          reinstalled = true;
        } else if (!args.reinstall && pkg) {
          hint = `签名冲突（包名 ${pkg}）：加 reinstall:true 会先卸载再装（清数据），或先 adb_shell "pm uninstall ${pkg}"`;
        }
      }

      const text = textOf(out);
      const success = /Success/i.test(text);
      if (!success && !hint) hint = installHint(text);

      // ── 3. 包名 / 版本 / 启动 Activity ──
      let info: ApkBadging | null = null;
      try {
        info = await call<ApkBadging | null>('apk_badging', { path: apks[0]! });
      } catch {
        info = null;
      }
      const pkg = (typeof args.package === 'string' ? args.package.trim() : '') || info?.package || '';

      // ── 4. 可选：装完直接启动主界面 ──
      let launch: string | undefined;
      if (success && args.launch === true && pkg) {
        const act = info?.launchable;
        const startArgv = act
          ? ['shell', `am start -n ${pkg}/${act}`]
          : ['shell', `monkey -p ${pkg} -c android.intent.category.LAUNCHER 1`];
        const l = await adbRun(ctx.signal, serial, startArgv, 30_000);
        launch = `${l.stdout}${l.stderr}`.trim().slice(0, 400);
      } else if (success && args.launch === true && !pkg) {
        launch = '（装好了，但没拿到包名 —— 不知道启动哪个；填 package 或看 aapt 有没有装）';
      }

      return {
        ok: success,
        content: JSON.stringify({
          apk: apks[0],
          apks: apks.length,
          multiple: apks.length > 1,
          success,
          reinstalled: reinstalled || undefined,
          exit_code: out.exit_code,
          timed_out: out.timed_out,
          package: pkg || undefined,
          version: info?.version_name ?? undefined,
          activity: info?.launchable ?? undefined,
          launched: launch ? true : undefined,
          launch,
          stdout: out.stdout,
          stderr: out.stderr,
          ...(hint ? { hint } : {}),
          ...(success
            ? { next: 'adb_screenshot 看界面；要操作就 adb_tap / adb_key' }
            : {}),
        }),
      };
    } catch (e) {
      return fail('ADB_FAILED', errText(e), ADB_HINT);
    }
  },
};

const adbLogcat: ToolPlugin = {
  id: 'builtin.adb.logcat',
  requiresApproval: false,
  definition: {
    name: 'adb_logcat',
    description:
      '看手机日志尾部（adb logcat -d -t N）。崩溃现场、自测判断都靠它 —— 比 adb_shell "logcat" 干净，' +
      '而且可以只要含某个词的行走（filter，比如包名或 FATAL）。',
    parameters: {
      type: 'object',
      properties: {
        lines: { type: 'number', description: '取最后多少行，默认 200，上限 2000' },
        filter: { type: 'string', description: '只保留包含这个子串的行（不区分大小写）' },
        serial: { type: 'string' },
      },
    },
  },
  async execute(args, ctx) {
    const lines = Math.max(1, Math.min(2000, Number(args.lines) || 200));
    const filter = typeof args.filter === 'string' ? args.filter.trim().toLowerCase() : '';
    try {
      const out = await adbRun(ctx.signal, serialOf(args), ['logcat', '-d', '-t', String(lines)], 30_000);
      let text = out.stdout ?? '';
      if (filter) {
        text = text
          .split('\n')
          .filter((l) => l.toLowerCase().includes(filter))
          .join('\n');
      }
      // 别把上下文撑爆：截到最后 20000 字
      if (text.length > 20_000) text = text.slice(text.length - 20_000);
      return {
        ok: out.exit_code === 0 || text.trim().length > 0,
        content: JSON.stringify({
          lines: text.split('\n').filter((l) => l.trim()).length,
          text,
        }),
      };
    } catch (e) {
      return fail('ADB_FAILED', errText(e), ADB_HINT);
    }
  },
};

export function createAdbTools(): ToolPlugin[] {
  return [
    adbDevices,
    adbScreenshot,
    adbCurrent,
    adbUnlock,
    adbUi,
    adbShell,
    adbTap,
    adbSwipe,
    adbKey,
    adbInstall,
    adbLogcat,
  ];
}
