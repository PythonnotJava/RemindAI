// 自测工具：能看见自己写的程序（窗口/截屏/进程/日志）。
// 这里不碰真实桌面 —— Rust 那层由 commands_capture 的单测覆盖，
// 本文件负责「参数校验、路径落点、日志尾部切片」这些 TS 侧逻辑。

import { describe, expect, it, vi } from 'vitest';
import type { PluginContext } from '@/core/types';

const calls: Array<{ cmd: string; args: Record<string, unknown> }> = [];
const handlers: Record<string, (args: Record<string, unknown>) => unknown> = {};

vi.mock('@/ui/api', () => ({
  call: async (cmd: string, args: Record<string, unknown> = {}) => {
    calls.push({ cmd, args });
    const h = handlers[cmd];
    if (!h) throw new Error(`未预期的命令：${cmd}`);
    return h(args);
  },
  api: {
    fsRead: async (workspace: string, path: string, startLine?: number, endLine?: number) => {
      calls.push({ cmd: 'fs_read', args: { workspace, path, startLine, endLine } });
      const h = handlers['fs_read'];
      if (!h) throw new Error('未预期的 fs_read');
      return h({ workspace, path, startLine, endLine });
    },
  },
}));

const { createBuiltinRegistry } = await import('./tools');
const { createDebugTools } = await import('./debug_tools');

const WS = '\\\\?\\C:\\Users\\me\\LogoD';
const ctx: PluginContext = { workspacePath: WS, sessionId: 's1', signal: new AbortController().signal };

const tool = (name: string) => {
  const t = createDebugTools().find((x) => x.definition.name === name);
  if (!t) throw new Error(`没有工具 ${name}`);
  return t;
};

describe('自测工具注册', () => {
  it('六个工具都注册进了内置 registry', () => {
    const r = createBuiltinRegistry();
    for (const n of [
      'window_list',
      'window_capture',
      'window_restore',
      'window_text',
      'close_window',
      'screen_capture',
      'process_list',
      'wait_for_window',
      'log_tail',
      'mouse_click',
      'key_press',
      'key_type',
    ]) {
      expect(r.has(n), n).toBe(true);
    }
  });

  it('只有键鼠注入需要人工确认，看/读类工具不需要', () => {
    const needApproval = new Set(['mouse_click', 'key_press', 'key_type']);
    for (const t of createDebugTools()) {
      const name = t.definition.name;
      expect(t.requiresApproval, name).toBe(needApproval.has(name));
    }
  });

  // 并发与否不再看工具名白名单，而是看「资源冲突」：
  // 只读的看/列/抓屏可以并行，键鼠注入是写窗口状态 → 和它们冲突（见 tool_conflict.test.ts）
});

describe('window_capture', () => {
  it('title/pid 都不给时直接报错，不去调 Rust', async () => {
    calls.length = 0;
    const res = await tool('window_capture').execute({}, ctx);
    expect(res.ok).toBe(false);
    expect(res.content).toContain('BAD_ARGS');
    expect(calls).toHaveLength(0);
  });

  it('落点是工作区里的 PNG（无 \\\\?\\ 前缀、无反斜杠混用）', async () => {
    calls.length = 0;
    handlers['debug_capture_window'] = (args) => ({
      window: {
        id: 1,
        pid: 4242,
        title: 'RemindAI',
        app_name: 'remindai-v2.exe',
        x: 10,
        y: 20,
        width: 800,
        height: 600,
        minimized: false,
        focused: true,
      },
      matches: 1,
      width: 800,
      height: 600,
      path: args.outPath,
      bytes: 12345,
    });

    const res = await tool('window_capture').execute({ title: 'RemindAI' }, ctx);
    expect(res.ok).toBe(true);
    const sent = calls[0]!.args;
    expect(sent.title).toBe('RemindAI');
    expect(sent.pid).toBeNull();
    const out = String(sent.outPath);
    expect(out.startsWith('C:\\Users\\me\\LogoD\\')).toBe(true);
    expect(out.endsWith('.png')).toBe(true);
    expect(out).not.toContain('?');
    expect(out).not.toContain('/');
    // 返回里带窗口信息，模型能确认自己抓对了
    expect(res.content).toContain('"title":"RemindAI"');
  });

  it('命中多个窗口时提示条件太宽', async () => {
    calls.length = 0;
    handlers['debug_capture_window'] = (args) => ({
      window: { id: 1, pid: 1, title: 'a', app_name: 'a', x: 0, y: 0, width: 10, height: 10, minimized: false, focused: false },
      matches: 3,
      width: 10,
      height: 10,
      path: args.outPath,
      bytes: 1,
      flat: false,
    });
    const res = await tool('window_capture').execute({ pid: 1 }, ctx);
    expect(res.content).toContain('3 个窗口匹配');
  });

  it('抓到纯色图时给出警告，而不是让模型当成"界面全黑"', async () => {
    calls.length = 0;
    handlers['debug_capture_window'] = (args) => ({
      window: { id: 1, pid: 1, title: 'a', app_name: 'a', x: 0, y: 0, width: 10, height: 10, minimized: false, focused: false },
      matches: 1,
      width: 10,
      height: 10,
      path: args.outPath,
      bytes: 1,
      flat: true,
    });
    const res = await tool('window_capture').execute({ pid: 1 }, ctx);
    expect(res.ok).toBe(true);
    expect(res.content).toContain('纯色图');
    expect(res.content).toContain('screen_capture');
  });

  it('窗口最小化的报错原样透传（并给出 window_restore 的指引）', async () => {
    handlers['debug_capture_window'] = () => {
      throw new Error('窗口「我的程序」(pid 777) 处于最小化状态，抓不到内容。先还原它（window_restore）');
    };
    const res = await tool('window_capture').execute({ pid: 777 }, ctx);
    expect(res.ok).toBe(false);
    expect(res.content).toContain('最小化');
    expect(res.content).toContain('window_restore');
  });

  it('window_restore 把条件透传给 Rust', async () => {
    calls.length = 0;
    handlers['debug_restore_window'] = (args) => {
      expect(args.title).toBe('我的程序');
      expect(args.pid).toBeNull();
      return {
        id: 5,
        pid: 777,
        title: '我的程序',
        app_name: 'myapp.exe',
        x: 0,
        y: 0,
        width: 100,
        height: 80,
        minimized: false,
        focused: true,
      };
    };
    const res = await tool('window_restore').execute({ title: '我的程序' }, ctx);
    expect(res.ok).toBe(true);
    expect(res.content).toContain('"restored":true');
  });
});

describe('wait_for_window', () => {
  it('第一次没等到、第二次等到 → 返回 found', async () => {
    calls.length = 0;
    let n = 0;
    handlers['debug_list_windows'] = () => {
      n += 1;
      return n < 2
        ? []
        : [
            {
              id: 9,
              pid: 777,
              title: '我的程序',
              app_name: 'myapp.exe',
              x: 0,
              y: 0,
              width: 1024,
              height: 768,
              minimized: false,
              focused: true,
            },
          ];
    };
    const res = await tool('wait_for_window').execute({ title: '我的程序', timeout_ms: 5000 }, ctx);
    expect(res.ok).toBe(true);
    expect(res.content).toContain('"found":true');
    expect(res.content).toContain('"pid":777');
  });

  it('超时不当成崩溃：给出下一步排查建议', async () => {
    handlers['debug_list_windows'] = () => [];
    const res = await tool('wait_for_window').execute({ title: '不存在', timeout_ms: 500 }, ctx);
    expect(res.ok).toBe(false);
    expect(res.content).toContain('WINDOW_TIMEOUT');
    expect(res.content).toContain('process_list');
  });
});

describe('log_tail', () => {
  it('只取尾部 N 行，并按关键词过滤', async () => {
    calls.length = 0;
    const body = Array.from({ length: 100 }, (_, i) => `line ${i + 1}`).join('\n');
    handlers['fs_read'] = (args) => {
      // 第一次探总行数
      if (args.startLine === 1 && args.endLine === 1) {
        return { content: 'line 1', total_lines: 100, size: 1000, truncated: false };
      }
      // 尾部 10 行：line 91..100
      const lines = body.split('\n').slice(Number(args.startLine) - 1, Number(args.endLine));
      return { content: lines.join('\n'), total_lines: 100, size: 1000, truncated: false };
    };

    const res = await tool('log_tail').execute({ path: 'run.log', lines: 10 }, ctx);
    expect(res.ok).toBe(true);
    const out = JSON.parse(res.content) as {
      total_lines: number;
      returned_lines: number;
      content: string;
    };
    expect(out.total_lines).toBe(100);
    expect(out.returned_lines).toBe(10);
    expect(out.content.startsWith('line 91')).toBe(true);
    // 只读了两次：探行数 + 取尾部
    expect(calls).toHaveLength(2);
  });

  it('pattern 过滤只保留命中的行', async () => {
    handlers['fs_read'] = (args) =>
      args.startLine === 1 && args.endLine === 1
        ? { content: 'x', total_lines: 3, size: 10, truncated: false }
        : { content: 'ok start\nERROR boom\nok end', total_lines: 3, size: 10, truncated: false };
    const res = await tool('log_tail').execute({ path: 'run.log', pattern: 'error' }, ctx);
    const out = JSON.parse(res.content) as { content: string; filtered: boolean };
    expect(out.filtered).toBe(true);
    expect(out.content).toBe('ERROR boom');
  });

  it('path 为空时报错', async () => {
    const res = await tool('log_tail').execute({}, ctx);
    expect(res.ok).toBe(false);
    expect(res.content).toContain('BAD_ARGS');
  });
});

describe('process_list', () => {
  it('把过滤条件透传给 Rust，并按内存排序展示', async () => {
    calls.length = 0;
    handlers['debug_list_processes'] = (args) => {
      expect(args.filter).toBe('python');
      return [
        { pid: 1, name: 'python.exe', mem_kb: 2048 },
        { pid: 2, name: 'pythonw.exe', mem_kb: 1024 },
      ];
    };
    const res = await tool('process_list').execute({ filter: 'python' }, ctx);
    expect(res.ok).toBe(true);
    expect(res.content).toContain('"pid":1');
    expect(res.content).toContain('"mem_mb":2');
  });
});

describe('键鼠注入（自测用）', () => {
  it('mouse_click 不给目标窗口就直接拒绝（不接受往全屏盲点）', async () => {
    calls.length = 0;
    const res = await tool('mouse_click').execute({ x: 10, y: 10 }, ctx);
    expect(res.ok).toBe(false);
    expect(res.content).toContain('必须指定目标窗口');
    expect(calls).toHaveLength(0);
  });

  it('mouse_click 把上一层 window_capture 的图片尺寸带上（高 DPI 换算要用）', async () => {
    calls.length = 0;
    // 先抓一次，记下 800x600
    handlers['debug_capture_window'] = (args) => ({
      window: {
        id: 1,
        pid: 4242,
        title: 'RemindAI',
        app_name: 'remindai-v2.exe',
        x: 0,
        y: 0,
        width: 800,
        height: 600,
        minimized: false,
        focused: true,
      },
      matches: 1,
      width: 800,
      height: 600,
      path: args.outPath,
      bytes: 10,
      flat: false,
    });
    await tool('window_capture').execute({ pid: 4242 }, ctx);

    handlers['debug_click'] = (args) => {
      expect(args.shotW).toBe(800);
      expect(args.pid).toBe(4242);
      expect(args.x).toBe(120);
      expect(args.y).toBe(80);
      expect(args.button).toBe('left');
      expect(args.double).toBe(false);
      return {
        window: { id: 1, pid: 4242, title: 'RemindAI', app_name: '', x: 0, y: 0, width: 800, height: 600, minimized: false, focused: true },
        screen_x: 100,
        screen_y: 200,
        button: 'left',
        double: false,
      };
    };
    const res = await tool('mouse_click').execute({ pid: 4242, x: 120, y: 80 }, ctx);
    expect(res.ok).toBe(true);
    expect(res.content).toContain('window_capture');
  });

  it('mouse_click 坐标非数字 → 拒绝', async () => {
    const res = await tool('mouse_click').execute({ pid: 1, x: 'left', y: 3 }, ctx);
    expect(res.ok).toBe(false);
    expect(res.content).toContain('x / y 必须是数字');
  });

  it('注入被系统拒绝时把原因原样带回（比如激活不了窗口）', async () => {
    handlers['debug_click'] = () => {
      throw new Error('无法把目标窗口激活到前台（系统拒绝了）。已放弃注入，没有发送任何键鼠事件');
    };
    const res = await tool('mouse_click').execute({ pid: 1, x: 1, y: 2 }, ctx);
    expect(res.ok).toBe(false);
    expect(res.content).toContain('CLICK_FAILED');
    expect(res.content).toContain('已放弃注入');
  });

  it('key_press 透传组合键；key_type 透传文本并回显字符数', async () => {
    calls.length = 0;
    handlers['debug_key_press'] = (args) => {
      expect(args.combo).toBe('ctrl+s');
      return { id: 3, pid: 5, title: 'w', app_name: 'a', x: 0, y: 0, width: 1, height: 1, minimized: false, focused: true };
    };
    const r1 = await tool('key_press').execute({ pid: 5, keys: 'ctrl+s' }, ctx);
    expect(r1.ok).toBe(true);
    expect(r1.content).toContain('ctrl+s');

    handlers['debug_type_text'] = (args) => {
      expect(args.text).toBe('你好');
      return 2;
    };
    const r2 = await tool('key_type').execute({ pid: 5, text: '你好' }, ctx);
    expect(r2.ok).toBe(true);
    expect(r2.content).toContain('"utf16_units":2');
  });
});
