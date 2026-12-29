// 自测 / 调试工具：让自己写的桌面程序能被自己「看见」。
//
// 为什么需要这一组：
// Agent 帮用户写完一个桌面程序，能做到的只有「跑起来了没报错」——
// 它看不到窗口，也就判断不了白屏、报错页、布局崩掉这类**只有眼睛能发现**的问题。
// 于是只能靠用户截图回传，来回好几轮。
//
// 这组工具补的就是那条回路：
//   shell_exec_background 启动 → process_list 确认活着 →
//   wait_for_window 等窗口出现 → window_capture 抓图 → 看图判断对不对 →
//   log_tail / shell_job_output 读日志找原因 → 改代码 → 再来一遍
//
// 边界：只读。抓屏不写工作区以外的任何东西（图落在工作区里，走 outputPathIn 校验）。

import type { ToolPlugin } from '@/core/types';
import { api, call } from '@/ui/api';
import { outputPathIn } from '@/core/paths';
import { modelImageFromPath } from '@/core/model_image';

interface WindowInfo {
  id: number;
  pid: number;
  title: string;
  app_name: string;
  x: number;
  y: number;
  width: number;
  height: number;
  minimized: boolean;
  focused: boolean;
}

interface WindowShot {
  window: WindowInfo;
  matches: number;
  width: number;
  height: number;
  path: string;
  bytes: number;
  /** 抓到的是一张纯色图（全黑/全白）：通常说明内容没渲染出来 */
  flat: boolean;
}

interface ProcInfo {
  pid: number;
  name: string;
  mem_kb: number;
}

const ts = () => new Date();
/** 文件名里能用的时间戳：20261214-183501 */
const stamp = (): string => ts().toISOString().replace(/[-:T]/g, '').slice(0, 15).replace('.', '');

/** 窗口标题 → 能塞进文件名的片段 */
function safeFilePart(s: string): string {
  const base = s
    .replace(/[\\/:*?"<>|\n\r]/g, ' ')
    .trim()
    .slice(0, 32)
    .replace(/\s+/g, '-');
  return base || 'window';
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * 最近一次 window_capture 的图片尺寸（按窗口 pid 记）。
 *
 * 为什么要记：点击坐标是「截图上的像素」，高 DPI 下截图会被放大过，
 * 换算回客户区逻辑坐标要用到这个比例。模型不用知道这件事，我们内部补上。
 */
const lastShot = new Map<number, { w: number; h: number }>();

// ───────────────────────────── 工具 ─────────────────────────────

const windowList: ToolPlugin = {
  id: 'builtin.debug.window_list',
  requiresApproval: false,
  definition: {
    name: 'window_list',
    description:
      '列出当前桌面上的窗口（标题、进程名、PID、位置尺寸、是否最小化/激活）。' +
      '写完一个桌面程序想确认「它到底有没有开窗口」时用，拿到标题或 PID 再配 window_capture 抓图。',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', description: '只看标题/进程名包含这个子串的窗口（不区分大小写）' },
        include_minimized: { type: 'boolean', description: '是否包含最小化的窗口，默认 false' },
      },
    },
  },
  async execute(args) {
    const all = await call<WindowInfo[]>('debug_list_windows');
    const needle = String(args.title ?? '').trim().toLowerCase();
    const withMin = args.include_minimized === true;
    const list = all.filter((w) => {
      if (!withMin && w.minimized) return false;
      if (!needle) return true;
      return `${w.title} ${w.app_name}`.toLowerCase().includes(needle);
    });
    return {
      ok: true,
      content: JSON.stringify({
        count: list.length,
        windows: list.slice(0, 60).map((w) => ({
          pid: w.pid,
          title: w.title,
          app: w.app_name,
          bounds: `${w.x},${w.y} ${w.width}x${w.height}`,
          minimized: w.minimized,
          focused: w.focused,
        })),
        ...(list.length === 0
          ? { hint: '没有匹配的窗口。可能程序还没站起来、窗口标题不同，或用 include_minimized 看看。' }
          : {}),
      }),
    };
  },
};

const windowCapture: ToolPlugin = {
  id: 'builtin.debug.window_capture',
  requiresApproval: false,
  definition: {
    name: 'window_capture',
    description:
      '把某个窗口截成 PNG 存进工作区，返回图片路径。用 title（标题子串）或 pid 指定窗口。' +
      '这是判断「界面到底长什么样」的唯一硬证据：白屏、报错页、错位都能一眼看出来。' +
      '抓的是窗口自己的渲染内容（Windows 上走 PrintWindow），被别的窗口盖住也能抓到；' +
      '但最小化的窗口抓不到（会直接报错，先 window_restore）。' +
      '抓到的图会以卡片形式显示给用户，所以先抓图再下结论。',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', description: '窗口标题或进程名子串，如 "RemindAI"、"notepad"' },
        pid: { type: 'number', description: '进程 PID（比 title 更准，从 window_list 或 process_list 拿）' },
        path: {
          type: 'string',
          description: '保存位置（相对工作区，可选）。不填 = 工作区根目录，文件名自动生成',
        },
      },
    },
  },
  async execute(args, ctx) {
    const title = typeof args.title === 'string' ? args.title.trim() : '';
    const pid = typeof args.pid === 'number' ? args.pid : undefined;
    if (!title && pid === undefined) {
      return {
        ok: false,
        content: JSON.stringify({
          error: 'BAD_ARGS',
          message: 'title 和 pid 至少给一个；先用 window_list 看看有哪些窗口',
        }),
      };
    }
    try {
      const out = outputPathIn({
        workspacePath: ctx.workspacePath,
        requested: typeof args.path === 'string' ? args.path : undefined,
        baseName: `${stamp()}-win-${safeFilePart(title || `pid${pid}`)}`,
        ext: 'png',
      });
      const shot = await call<WindowShot>('debug_capture_window', {
        title: title || null,
        pid: pid ?? null,
        outPath: out,
      });
      lastShot.set(shot.window.pid, { w: shot.width, h: shot.height });
      const warnings: string[] = [];
      // 纯色图 = 这次抓取没有信息量，必须说清楚，别让模型当成"界面就是黑的"
      if (shot.flat) {
        warnings.push(
          '抓到的是一张纯色图（全黑/全白）：通常是窗口还没画出第一帧、硬件加速直绘、或全屏独占。' +
            '等一会儿再抓一次，或改用 screen_capture 看整屏；不要据此断言"界面是黑的"。',
        );
      }
      // 命中多个说明条件太宽
      if (shot.matches > 1) {
        warnings.push(`有 ${shot.matches} 个窗口匹配，抓的是其中最大的那个；要更准请用 pid`);
      }
      // 给模型看的缩略图（模型卡勾了「支持图片」时 loop 才会真的送进上下文）
      const view = await modelImageFromPath(shot.path);
      return {
        ok: true,
        content: JSON.stringify({
          saved: shot.path,
          size: `${shot.width}x${shot.height}`,
          bytes: shot.bytes,
          window: {
            pid: shot.window.pid,
            title: shot.window.title,
            app: shot.window.app_name,
            bounds: `${shot.window.x},${shot.window.y} ${shot.window.width}x${shot.window.height}`,
          },
          ...(warnings.length > 0 ? { warnings } : {}),
        }),
        ...(view ? { images: [view] } : {}),
      };
    } catch (e) {
      return {
        ok: false,
        content: JSON.stringify({
          error: 'WINDOW_CAPTURE_FAILED',
          message: e instanceof Error ? e.message : String(e),
          hint: '先用 window_list 确认标题/PID；报"最小化"就用 window_restore 还原后再抓',
        }),
      };
    }
  },
};

const windowRestore: ToolPlugin = {
  id: 'builtin.debug.window_restore',
  requiresApproval: false,
  definition: {
    name: 'window_restore',
    description:
      '还原一个最小化的窗口（并尽量拉到前台）。抓图报"窗口处于最小化状态"时先调它。' +
      '只改窗口显示状态，不注入任何键鼠操作。',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', description: '窗口标题或进程名子串' },
        pid: { type: 'number', description: '进程 PID（更准）' },
      },
    },
  },
  async execute(args) {
    const title = typeof args.title === 'string' ? args.title.trim() : '';
    const pid = typeof args.pid === 'number' ? args.pid : undefined;
    if (!title && pid === undefined) {
      return {
        ok: false,
        content: JSON.stringify({ error: 'BAD_ARGS', message: 'title 和 pid 至少给一个' }),
      };
    }
    try {
      const w = await call<WindowInfo>('debug_restore_window', {
        title: title || null,
        pid: pid ?? null,
      });
      return {
        ok: true,
        content: JSON.stringify({
          restored: true,
          window: { pid: w.pid, title: w.title, app: w.app_name, minimized: w.minimized },
        }),
      };
    } catch (e) {
      return {
        ok: false,
        content: JSON.stringify({
          error: 'WINDOW_RESTORE_FAILED',
          message: e instanceof Error ? e.message : String(e),
        }),
      };
    }
  },
};

/** 读窗口里的文字：报错弹窗的正文就在这里（模型不一定看得见图） */
const windowText: ToolPlugin = {
  id: 'builtin.debug.window_text',
  requiresApproval: false,
  definition: {
    name: 'window_text',
    description:
      '读一个窗口里的文字（窗口标题 + 各子控件的文本）。' +
      '专门对付报错弹窗：「应用程序错误 0xc000007b」这种关键信息在文字里，而 window_capture ' +
      '给的图模型不一定看得到。MessageBox 的正文和按钮都是子控件，能读出来；' +
      '自绘界面 / Chromium 内部的文本读不到（会返回空数组），那种只能看图或读日志。',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', description: '窗口标题或进程名子串' },
        pid: { type: 'number', description: '进程 PID（更准）' },
      },
    },
  },
  async execute(args) {
    const title = typeof args.title === 'string' ? args.title.trim() : '';
    const pid = typeof args.pid === 'number' ? args.pid : undefined;
    if (!title && pid === undefined) {
      return {
        ok: false,
        content: JSON.stringify({ error: 'BAD_ARGS', message: 'title 和 pid 至少给一个' }),
      };
    }
    try {
      const out = await call<{
        window: WindowInfo;
        matches: number;
        title: string;
        children: number;
        texts: string[];
      }>('debug_window_text', { title: title || null, pid: pid ?? null });
      return {
        ok: true,
        content: JSON.stringify({
          window: {
            pid: out.window.pid,
            title: out.window.title,
            app: out.window.app_name,
            bounds: `${out.window.x},${out.window.y} ${out.window.width}x${out.window.height}`,
          },
          matches: out.matches,
          children: out.children,
          texts: out.texts,
          ...(out.texts.length <= 1 && out.children > 0
            ? {
                note:
                  '子控件里没读到文字：这类界面多半是自绘或 Chromium 内部渲染 —— window_text 读不到，' +
                  '改用 window_capture 看图（模型支持图片时能看到）或读日志',
              }
            : {}),
        }),
      };
    } catch (e) {
      return {
        ok: false,
        content: JSON.stringify({
          error: 'WINDOW_TEXT_FAILED',
          message: e instanceof Error ? e.message : String(e),
        }),
      };
    }
  },
};

/** 关窗口：WM_CLOSE，不用抢焦点/坐标 —— 对报错弹窗最省事 */
const closeWindow: ToolPlugin = {
  id: 'builtin.debug.window_close',
  requiresApproval: false,
  definition: {
    name: 'close_window',
    description:
      '关掉一个窗口（发 WM_CLOSE，等于点右上角的 X —— 是请求关闭，不是杀进程）。' +
      '报错弹窗挡着时用它：不用抢焦点、不用管按钮坐标，比 key_press("alt+f4") 稳。' +
      '会确认窗口是否真的消失：没消失会说明原因（多半是它在等「确定/保存」，先 window_text 看它在问什么）。',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', description: '窗口标题或进程名子串' },
        pid: { type: 'number', description: '进程 PID（更准）' },
      },
    },
  },
  async execute(args) {
    const title = typeof args.title === 'string' ? args.title.trim() : '';
    const pid = typeof args.pid === 'number' ? args.pid : undefined;
    if (!title && pid === undefined) {
      return {
        ok: false,
        content: JSON.stringify({ error: 'BAD_ARGS', message: 'title 和 pid 至少给一个' }),
      };
    }
    try {
      const out = await call<{
        window: WindowInfo;
        matches: number;
        closed: boolean;
        waited_ms: number;
        hint: string | null;
      }>('debug_close_window', { title: title || null, pid: pid ?? null });
      return {
        ok: true,
        content: JSON.stringify({
          closed: out.closed,
          waited_ms: out.waited_ms,
          window: {
            pid: out.window.pid,
            title: out.window.title,
            app: out.window.app_name,
          },
          matches: out.matches,
          ...(out.hint ? { hint: out.hint } : {}),
        }),
      };
    } catch (e) {
      return {
        ok: false,
        content: JSON.stringify({
          error: 'WINDOW_CLOSE_FAILED',
          message: e instanceof Error ? e.message : String(e),
        }),
      };
    }
  },
};

const screenCapture: ToolPlugin = {
  id: 'builtin.debug.screen_capture',
  requiresApproval: false,
  definition: {
    name: 'screen_capture',
    description:
      '整屏截成 PNG 存进工作区（多显示器可指定 monitor 序号）。' +
      '窗口抓不到时（全屏独占、最小化、无边框悬浮层）用这个兜底，能连带看到桌面状态。',
    parameters: {
      type: 'object',
      properties: {
        monitor: { type: 'number', description: '显示器序号，从 0 开始；不填 = 主屏' },
        path: {
          type: 'string',
          description: '保存位置（相对工作区，可选）。不填 = 工作区根目录，文件名自动生成',
        },
      },
    },
  },
  async execute(args, ctx) {
    try {
      const out = outputPathIn({
        workspacePath: ctx.workspacePath,
        requested: typeof args.path === 'string' ? args.path : undefined,
        baseName: `${stamp()}-screen`,
        ext: 'png',
      });
      const shot = await call<WindowShot>('debug_capture_screen', {
        monitorIndex: typeof args.monitor === 'number' ? args.monitor : null,
        outPath: out,
      });
      const view = await modelImageFromPath(shot.path);
      return {
        ok: true,
        content: JSON.stringify({
          saved: shot.path,
          size: `${shot.width}x${shot.height}`,
          bytes: shot.bytes,
        }),
        ...(view ? { images: [view] } : {}),
      };
    } catch (e) {
      return {
        ok: false,
        content: JSON.stringify({
          error: 'SCREEN_CAPTURE_FAILED',
          message: e instanceof Error ? e.message : String(e),
        }),
      };
    }
  },
};

const processList: ToolPlugin = {
  id: 'builtin.debug.process_list',
  requiresApproval: false,
  definition: {
    name: 'process_list',
    description:
      '列出进程（进程名、PID、内存），可按名字过滤。' +
      '启动一个程序后先查它，能立刻区分「没起来」「起来就崩了」「起来了但没窗口」。',
    parameters: {
      type: 'object',
      properties: {
        filter: { type: 'string', description: '进程名子串，如 "python"、"myapp"' },
      },
    },
  },
  async execute(args) {
    const filter = String(args.filter ?? '').trim();
    const list = await call<ProcInfo[]>('debug_list_processes', { filter: filter || null });
    return {
      ok: true,
      content: JSON.stringify({
        count: list.length,
        processes: list.slice(0, 40).map((p) => ({
          pid: p.pid,
          name: p.name,
          mem_mb: Math.round((p.mem_kb / 1024) * 10) / 10,
        })),
        ...(list.length === 0 ? { hint: '没找到；换个进程名，或不带 filter 看全部' } : {}),
      }),
    };
  },
};

const waitForWindow: ToolPlugin = {
  id: 'builtin.debug.wait_for_window',
  requiresApproval: false,
  definition: {
    name: 'wait_for_window',
    description:
      '等某个窗口出现（默认最多 15 秒），等到了返回它的标题/PID/尺寸。' +
      '启动程序后别急着截图 —— 先等窗口，再抓图，否则抓到的是空桌面。',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', description: '窗口标题或进程名子串' },
        pid: { type: 'number', description: '进程 PID（更准）' },
        timeout_ms: { type: 'number', description: '最多等多久，默认 15000' },
      },
    },
  },
  async execute(args, ctx) {
    const title = typeof args.title === 'string' ? args.title.trim().toLowerCase() : '';
    const pid = typeof args.pid === 'number' ? args.pid : undefined;
    if (!title && pid === undefined) {
      return {
        ok: false,
        content: JSON.stringify({ error: 'BAD_ARGS', message: 'title 和 pid 至少给一个' }),
      };
    }
    const timeout = Math.min(120_000, Math.max(500, Number(args.timeout_ms ?? 15_000)));
    const started = Date.now();
    for (;;) {
      ctx.signal?.throwIfAborted();
      const all = await call<WindowInfo[]>('debug_list_windows');
      const hit = all.find((w) => {
        if (pid !== undefined && w.pid !== pid) return false;
        if (title && !`${w.title} ${w.app_name}`.toLowerCase().includes(title)) return false;
        return true;
      });
      if (hit) {
        return {
          ok: true,
          content: JSON.stringify({
            found: true,
            waited_ms: Date.now() - started,
            window: {
              pid: hit.pid,
              title: hit.title,
              app: hit.app_name,
              bounds: `${hit.x},${hit.y} ${hit.width}x${hit.height}`,
              minimized: hit.minimized,
            },
          }),
        };
      }
      if (Date.now() - started >= timeout) {
        // 超时不当作"工具失败"：程序可能起来了但没窗口（控制台程序/崩了）
        return {
          ok: false,
          content: JSON.stringify({
            error: 'WINDOW_TIMEOUT',
            message: `等了 ${timeout}ms 没等到窗口（title=${title || '-'} pid=${pid ?? '-'}）`,
            hint: '用 process_list 看进程还在不在；在的话用 shell_job_output / log_tail 看日志有没有报错',
          }),
        };
      }
      await sleep(400);
    }
  },
};

const logTail: ToolPlugin = {
  id: 'builtin.debug.log_tail',
  requiresApproval: false,
  definition: {
    name: 'log_tail',
    description:
      '读某个日志文件的尾部若干行，可按关键词过滤（大小写不敏感）。' +
      '比 fs_read 好用：不用先知道总行数，也不怕一次把几百 MB 拉进上下文。' +
      '后台命令的输出另有 shell_job_output，不用这个。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '日志文件路径（相对工作区或绝对路径）' },
        lines: { type: 'number', description: '看最后多少行，默认 80，上限 2000' },
        pattern: { type: 'string', description: '只保留包含这段文字的行走（如 "error"、"Traceback"）' },
      },
      required: ['path'],
    },
  },
  async execute(args, ctx) {
    const rel = String(args.path ?? '').trim();
    if (!rel) {
      return { ok: false, content: JSON.stringify({ error: 'BAD_ARGS', message: 'path 不能为空' }) };
    }
    const want = Math.min(2000, Math.max(1, Number(args.lines ?? 80)));
    // 先探总行数：要知道尾部从哪一行开始
    const head = await api.fsRead(ctx.workspacePath, rel, 1, 1);
    const total = head.total_lines ?? 0;
    const from = Math.max(1, total - want + 1);
    const body = await api.fsRead(ctx.workspacePath, rel, from, total);
    let text = body.content ?? '';
    const needle = String(args.pattern ?? '').trim().toLowerCase();
    if (needle) {
      text = text
        .split('\n')
        .filter((l) => l.toLowerCase().includes(needle))
        .join('\n');
    }
    const lines = text ? text.split('\n').length : 0;
    return {
      ok: true,
      content: JSON.stringify({
        path: rel,
        total_lines: total,
        returned_lines: lines,
        filtered: Boolean(needle),
        content: text,
      }),
    };
  },
};

// ───────────────────────────── 键鼠注入 ─────────────────────────────
//
// 约束（Rust 侧硬性保证，这里只是描述）：
// - 必须给 title 或 pid；不接受"往屏幕发一个点击"；
// - 注入前会把目标窗口激活并复核它真的在前台，激活不了就报错、一个事件都不发；
// - 坐标是**客户区坐标**，也就是 window_capture 截出来那张图上的像素位置。

const mouseClick: ToolPlugin = {
  id: 'builtin.debug.mouse_click',
  requiresApproval: true,
  definition: {
    name: 'mouse_click',
    description:
      '在指定窗口里点一下鼠标（用于自测：点按钮、点菜单、点输入框拿焦点）。' +
      'x/y 是**客户区坐标**，就是 window_capture 截出那张图上的像素位置（左上角 0,0）。' +
      '调用前会先把目标窗口激活到前台（激活不了会直接报错，不会盲点）。' +
      '点完请再 window_capture 一次看结果。手动模式下每次都要用户点允许。',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', description: '窗口标题或进程名子串' },
        pid: { type: 'number', description: '进程 PID（更准）' },
        x: { type: 'number', description: '客户区坐标 x（= 截图上的像素 x）' },
        y: { type: 'number', description: '客户区坐标 y（= 截图上的像素 y）' },
        button: { type: 'string', description: 'left（默认）/ right / middle' },
        double: { type: 'boolean', description: '是否双击（默认 false）' },
      },
      required: ['x', 'y'],
    },
  },
  async execute(args) {
    const title = typeof args.title === 'string' ? args.title.trim() : '';
    const pid = typeof args.pid === 'number' ? args.pid : undefined;
    if (!title && pid === undefined) {
      return {
        ok: false,
        content: JSON.stringify({
          error: 'BAD_ARGS',
          message: '必须指定目标窗口（title 或 pid）：不接受往全屏盲点',
        }),
      };
    }
    const x = Number(args.x);
    const y = Number(args.y);
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      return {
        ok: false,
        content: JSON.stringify({ error: 'BAD_ARGS', message: 'x / y 必须是数字' }),
      };
    }
    const shot = pid !== undefined ? lastShot.get(pid) : undefined;
    try {
      const res = await call<{
        window: WindowInfo;
        screen_x: number;
        screen_y: number;
        button: string;
        double: boolean;
      }>('debug_click', {
        title: title || null,
        pid: pid ?? null,
        x: Math.round(x),
        y: Math.round(y),
        button: typeof args.button === 'string' ? args.button : 'left',
        double: args.double === true,
        shotW: shot?.w ?? null,
      });
      return {
        ok: true,
        content: JSON.stringify({
          clicked: true,
          at: { x: Math.round(x), y: Math.round(y) },
          button: res.button,
          double: res.double,
          window: { pid: res.window.pid, title: res.window.title },
          next: '现在调 window_capture 看这次点击的效果',
        }),
      };
    } catch (e) {
      return {
        ok: false,
        content: JSON.stringify({
          error: 'CLICK_FAILED',
          message: e instanceof Error ? e.message : String(e),
        }),
      };
    }
  },
};

const keyPress: ToolPlugin = {
  id: 'builtin.debug.key_press',
  requiresApproval: true,
  definition: {
    name: 'key_press',
    description:
      '往指定窗口发一个组合键：如 "enter" / "tab" / "esc" / "f5" / "ctrl+s" / "ctrl+shift+t" / "pagedown"。' +
      '同样先激活目标窗口并复核前台。要输入一整段文字请用 key_type。',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', description: '窗口标题或进程名子串' },
        pid: { type: 'number', description: '进程 PID（更准）' },
        keys: { type: 'string', description: '组合键，例：ctrl+s / enter / f5' },
      },
      required: ['keys'],
    },
  },
  async execute(args) {
    const title = typeof args.title === 'string' ? args.title.trim() : '';
    const pid = typeof args.pid === 'number' ? args.pid : undefined;
    if (!title && pid === undefined) {
      return {
        ok: false,
        content: JSON.stringify({
          error: 'BAD_ARGS',
          message: '必须指定目标窗口（title 或 pid）',
        }),
      };
    }
    const keys = String(args.keys ?? '').trim();
    if (!keys) {
      return { ok: false, content: JSON.stringify({ error: 'BAD_ARGS', message: 'keys 不能为空' }) };
    }
    try {
      const w = await call<WindowInfo>('debug_key_press', {
        title: title || null,
        pid: pid ?? null,
        combo: keys,
      });
      return {
        ok: true,
        content: JSON.stringify({
          sent: keys,
          window: { pid: w.pid, title: w.title },
          next: '需要的话 window_capture 看结果',
        }),
      };
    } catch (e) {
      return {
        ok: false,
        content: JSON.stringify({
          error: 'KEY_FAILED',
          message: e instanceof Error ? e.message : String(e),
        }),
      };
    }
  },
};

const keyType: ToolPlugin = {
  id: 'builtin.debug.key_type',
  requiresApproval: true,
  definition: {
    name: 'key_type',
    description:
      '往指定窗口输入一段文本（走 Unicode，中文/emoji 都行，与键盘布局无关）。' +
      '输入框要先有焦点 —— 拿不准就先 mouse_click 点它一下。先激活目标窗口并复核前台。',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', description: '窗口标题或进程名子串' },
        pid: { type: 'number', description: '进程 PID（更准）' },
        text: { type: 'string', description: '要输入的文本' },
      },
      required: ['text'],
    },
  },
  async execute(args) {
    const title = typeof args.title === 'string' ? args.title.trim() : '';
    const pid = typeof args.pid === 'number' ? args.pid : undefined;
    if (!title && pid === undefined) {
      return {
        ok: false,
        content: JSON.stringify({
          error: 'BAD_ARGS',
          message: '必须指定目标窗口（title 或 pid）',
        }),
      };
    }
    const text = String(args.text ?? '');
    if (!text) {
      return { ok: false, content: JSON.stringify({ error: 'BAD_ARGS', message: 'text 不能为空' }) };
    }
    try {
      const units = await call<number>('debug_type_text', {
        title: title || null,
        pid: pid ?? null,
        text,
      });
      return {
        ok: true,
        content: JSON.stringify({
          typed_chars: text.length,
          utf16_units: units,
          next: '现在调 window_capture 看输入框里是不是这段文字',
        }),
      };
    } catch (e) {
      return {
        ok: false,
        content: JSON.stringify({
          error: 'TYPE_FAILED',
          message: e instanceof Error ? e.message : String(e),
        }),
      };
    }
  },
};

/** 自测工具组：注册进主 registry（只读工具不需要审批，键鼠注入需要） */
export function createDebugTools(): ToolPlugin[] {
  return [
    windowList,
    windowCapture,
    windowRestore,
    windowText,
    closeWindow,
    screenCapture,
    processList,
    waitForWindow,
    logTail,
    mouseClick,
    keyPress,
    keyType,
  ];
}
