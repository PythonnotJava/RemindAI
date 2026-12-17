// 「资源冲突」并发的判定逻辑：谁跟谁能一起跑。

import { describe, expect, it } from 'vitest';
import { conflicts, footprintOf, normalizePath } from './tool_conflict';

const WS = 'C:\\Users\\me\\proj';
const fp = (name: string, args: Record<string, unknown> = {}) => footprintOf(name, args, WS);

describe('路径归一化', () => {
  it('去 \\\\?\\ 前缀、统一斜杠、小写、折叠 ..', () => {
    expect(normalizePath('\\\\?\\C:\\Users\\Me\\proj\\a.txt')).toBe('c:\\users\\me\\proj\\a.txt');
    expect(normalizePath('sub/../a.txt', WS)).toBe('c:\\users\\me\\proj\\a.txt');
    expect(normalizePath('./a.txt', WS)).toBe('c:\\users\\me\\proj\\a.txt');
    expect(normalizePath('c:\\x\\y\\..\\z.txt')).toBe('c:\\x\\z.txt');
  });

  it('相对路径会接到工作区上，和绝对路径指向同一个键', () => {
    expect(normalizePath('a.txt', WS)).toBe(normalizePath('C:\\Users\\me\\proj\\a.txt', WS));
  });
});

describe('文件系统冲突', () => {
  it('读 + 读同一个文件：不冲突', () => {
    expect(conflicts(fp('fs_read', { path: 'a.txt' }), fp('fs_read', { path: 'a.txt' }))).toBe(false);
  });

  it('读 + 写同一个文件：冲突（相对路径 vs 绝对路径也要认出来）', () => {
    expect(conflicts(fp('fs_read', { path: 'a.txt' }), fp('fs_write', { path: 'a.txt' }))).toBe(true);
    expect(
      conflicts(
        fp('fs_read', { path: 'a.txt' }),
        fp('fs_write', { path: 'C:\\Users\\me\\proj\\a.txt', content: 'x' }),
      ),
    ).toBe(true);
  });

  it('写 a.txt 与 读 b.txt：不冲突', () => {
    expect(conflicts(fp('fs_write', { path: 'a.txt' }), fp('fs_read', { path: 'b.txt' }))).toBe(false);
  });

  it('写同一个文件：冲突；写不同文件：不冲突', () => {
    expect(conflicts(fp('fs_write', { path: 'a.txt' }), fp('fs_write', { path: 'a.txt' }))).toBe(true);
    expect(conflicts(fp('fs_write', { path: 'a.txt' }), fp('fs_write', { path: 'b.txt' }))).toBe(false);
  });

  it('写 + 删同一个文件：冲突', () => {
    expect(conflicts(fp('fs_write', { path: 'a.txt' }), fp('fs_delete', { path: 'a.txt' }))).toBe(true);
  });

  it('列目录 / 全盘搜索（树）与树里的写：冲突', () => {
    expect(conflicts(fp('fs_list', { path: '.' }), fp('fs_write', { path: 'sub/a.txt' }))).toBe(true);
    expect(conflicts(fp('fs_search', { pattern: 'x' }), fp('fs_write', { path: 'a.txt' }))).toBe(true);
    // 树读之间不冲突
    expect(conflicts(fp('fs_search', { pattern: 'x' }), fp('fs_read', { path: 'a.txt' }))).toBe(false);
  });
});

describe('系统探测 / 窗口 / 键鼠', () => {
  it('列窗口、抓图、进程列表、屏幕捕获之间都能并行', () => {
    expect(conflicts(fp('window_list'), fp('window_capture', { title: 'A' }))).toBe(false);
    expect(conflicts(fp('window_capture', { title: 'A' }), fp('screen_capture'))).toBe(false);
    expect(conflicts(fp('process_list'), fp('system_probe'))).toBe(false);
    // 读窗口文字也是「看」，和抓图并行
    expect(conflicts(fp('window_text', { title: 'A' }), fp('window_capture', { title: 'A' }))).toBe(false);
  });

  it('关窗口（写窗口状态）与读窗口文字冲突', () => {
    expect(conflicts(fp('close_window', { title: 'A' }), fp('window_text', { title: 'A' }))).toBe(true);
    expect(conflicts(fp('close_window', { title: 'A' }), fp('close_window', { title: 'B' }))).toBe(true);
  });

  it('键鼠注入与抓屏/抓窗口冲突（会改界面状态）', () => {
    expect(conflicts(fp('mouse_click', { title: 'A' }), fp('window_capture', { title: 'A' }))).toBe(true);
    expect(conflicts(fp('key_type', { title: 'A' }), fp('screen_capture'))).toBe(true);
  });

  it('两次键鼠注入之间也冲突（要按顺序打）', () => {
    expect(conflicts(fp('mouse_click'), fp('key_press'))).toBe(true);
  });
});

describe('共享状态与黑盒', () => {
  it('记忆读写冲突，读读不冲突', () => {
    expect(conflicts(fp('memory_store', { text: 'x' }), fp('memory_recall', { query: 'x' }))).toBe(true);
    expect(conflicts(fp('memory_recall', { query: 'a' }), fp('memory_recall', { query: 'b' }))).toBe(false);
  });

  it('shell_exec / 任意脚本 / 未知工具：独占，跟谁都不能并行', () => {
    for (const name of ['shell_exec', 'run_python', 'run_js', 'some_unknown_tool']) {
      expect(conflicts(fp(name), fp('web_search')), name).toBe(true);
      expect(conflicts(fp(name), fp(name)), name).toBe(true);
    }
  });

  it('shell_exec 和"什么都不碰"的调用也冲突（独占 = 一律串行）', () => {
    expect(conflicts(fp('shell_exec'), footprintOf('web_search', {}, WS))).toBe(true);
  });

  it('画图默认不冲突；指定了 path 才锁到那个文件', () => {
    expect(conflicts(fp('generate_image', { prompt: '猫' }), fp('generate_image', { prompt: '狗' }))).toBe(false);
    expect(conflicts(fp('generate_image', { prompt: '猫', path: 'a.png' }), fp('fs_write', { path: 'a.png' }))).toBe(true);
  });

  it('MCP：同一台服务器串行，不同服务器可以并行', () => {
    const a1 = fp('mcp__srv1__read', {});
    const a2 = fp('mcp__srv1__write', {});
    const b1 = fp('mcp__srv2__read', {});
    expect(conflicts(a1, a2)).toBe(true);
    expect(conflicts(a1, b1)).toBe(false);
  });

  it('web_search 不碰本地资源：和谁都并行', () => {
    expect(conflicts(fp('web_search', { query: 'x' }), fp('fs_write', { path: 'a.txt' }))).toBe(false);
    expect(conflicts(fp('web_search', { query: 'x' }), fp('fs_search', { pattern: 'x' }))).toBe(false);
  });

  it('冲突是对称的', () => {
    const a = fp('fs_write', { path: 'a.txt' });
    const b = fp('fs_read', { path: 'a.txt' });
    expect(conflicts(a, b)).toBe(conflicts(b, a));
    expect(conflicts(a, b)).toBe(true);
  });
});
