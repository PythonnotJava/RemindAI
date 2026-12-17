// 同轮工具并发的「冲突判定」。
//
// 以前是一张白名单（PARALLEL_SAFE_BY_DEFAULT）：只有读文件/搜索/画图能并发，
// 写、删、命令、MCP 一律串行。但真正的约束不是「这个工具危险」，而是
// 「这两个调用会不会碰同一个东西」：
//
//   读 a.txt + 读 a.txt   → 不冲突，可以并行
//   读 a.txt + 写 b.txt   → 不冲突，可以并行
//   写 a.txt + 写 a.txt   → 冲突（谁后写谁赢，结果不确定）
//   写 a.txt + 读 a.txt   → 冲突（读到的可能是写之前、也可能是写之后）
//   写 a.txt + 删 a.txt   → 冲突
//   shell_exec / 任意代码 → 独占（不知道它会碰什么，只能按最坏情况算）
//
// 所以这里给每个调用算一份「资源足迹」（footprint），loop 按足迹做调度：
// 只要不跟**正在跑的那些**冲突、且并发数没到上限，就立刻开跑 —— 谁先跑完谁出队，
// 队列里下一个能上的立刻补进来。

export type AccessMode = 'read' | 'write';

export interface ResourceUse {
  /** 资源键：fs:<归一化路径>、mem、kb、sys:window… */
  key: string;
  mode: AccessMode;
  /** true：这个键代表一棵子树（列目录 / 递归搜索整个目录） */
  tree?: boolean;
}

export interface Footprint {
  uses: ResourceUse[];
  /**
   * 独占：不知道它会动什么（shell、任意脚本、未知工具）。
   * 不能和任何调用并行，别人也不能在它跑的时候插进来。
   */
  exclusive?: boolean;
}

/** 什么都不碰（纯网络查询、纯计算）—— 永远不冲突 */
export const FREE: Footprint = { uses: [] };

/** 独占足迹 */
export const EXCLUSIVE: Footprint = { uses: [], exclusive: true };

/** 路径归一化：去 \\?\ 前缀、统一分隔符、相对路径接到工作区、折叠 . / ..、小写（Windows 不区分大小写） */
export function normalizePath(path: string, workspace?: string): string {
  let s = (path ?? '').trim();
  if (!s) return '';
  s = s.replace(/^\\\\\?\\/, '').replace(/^["']+|["']+$/g, '');
  s = s.replace(/\//g, '\\');
  const isAbs = /^[a-zA-Z]:\\/.test(s) || s.startsWith('\\\\');
  if (!isAbs && workspace) {
    const ws = workspace.trim().replace(/^\\\\\?\\/, '').replace(/\//g, '\\').replace(/\\+$/, '');
    s = `${ws}\\${s}`;
  }
  const parts: string[] = [];
  for (const seg of s.split('\\')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      parts.pop();
      continue;
    }
    parts.push(seg);
  }
  return parts.join('\\').toLowerCase();
}

const read = (key: string, tree = false): ResourceUse =>
  tree ? { key, mode: 'read', tree: true } : { key, mode: 'read' };
const write = (key: string): ResourceUse => ({ key, mode: 'write' });

/** 把工具名 + 参数翻译成资源足迹 */
export function footprintOf(
  name: string,
  args: Record<string, unknown> | undefined,
  workspace?: string,
): Footprint {
  const a = args ?? {};
  const str = (k: string): string => (typeof a[k] === 'string' ? (a[k] as string) : '');
  const fs = (k: string): string => `fs:${normalizePath(str(k) || '.', workspace)}`;

  switch (name) {
    // ── 文件系统 ──
    case 'fs_read':
      return { uses: [read(fs('path'))] };
    case 'fs_list':
      return { uses: [read(fs('path'), true)] };
    case 'fs_search':
      // ripgrep 扫整个工作区（没有 path 参数）
      return { uses: [read(`fs:${normalizePath('.', workspace)}`, true)] };
    case 'fs_write':
      return { uses: [write(`fs:${normalizePath(str('path'), workspace)}`)] };
    case 'fs_delete':
      return { uses: [write(`fs:${normalizePath(str('path'), workspace)}`)] };
    case 'log_tail':
      return { uses: [read(`fs:${normalizePath(str('path'), workspace)}`)] };

    // ── 文档类（各自按路径读写） ──
    case 'office_word_read':
    case 'office_word_file':
    case 'office_excel_read':
      return { uses: [read(`fs:${normalizePath(str('path'), workspace)}`)] };
    case 'office_word_write':
    case 'office_word_create':
    case 'office_excel_write':
      return { uses: [write(`fs:${normalizePath(str('out_path'), workspace)}`)] };
    case 'office_word_edit':
      return { uses: [write(`fs:${normalizePath(str('path'), workspace)}`)] };

    // ── 图片：文件名带随机后缀，互不相干；给了 path 才锁到那个文件上 ──
    case 'generate_image': {
      const p = str('path');
      return p ? { uses: [write(`fs:${normalizePath(p, workspace)}`)] } : FREE;
    }

    // ── 记忆 / 知识库 / 技能 / 账本：进程内共享状态 ──
    case 'memory_store':
      return { uses: [write('mem')] };
    case 'memory_recall':
      return { uses: [read('mem')] };
    case 'kb_search':
      return { uses: [read('kb')] };
    case 'skill_list':
    case 'skill_read':
      return { uses: [read('skills')] };
    case 'skill_load':
    case 'skill_unload':
    case 'install_skill':
      return { uses: [write('skills')] };
    case 'resource_status':
      return { uses: [read('ledger')] };
    case 'resource_release':
      return { uses: [write('ledger')] };

    // ── 系统探测（只读，彼此可并行） ──
    case 'system_probe':
    case 'system_env':
    case 'env_probe':
    case 'process_list':
      return { uses: [read('sys:probe')] };
    // 抓屏/列窗口是读窗口状态
    case 'window_list':
    case 'window_capture':
    case 'wait_for_window':
    case 'window_text':
      return { uses: [read('sys:window')] };
    case 'screen_capture':
      return { uses: [read('sys:screen')] };
    // 还原窗口 / 键鼠注入会改窗口状态 → 写；和"看"的那几个天然冲突
    case 'window_restore':
    case 'close_window':
    case 'mouse_click':
    case 'key_press':
    case 'key_type':
      return { uses: [write('sys:window'), write('sys:screen')] };

    // ── 手机（ADB）：看设备 / 截图 / 看日志是读；跑命令 / 点按 / 装包改手机状态 → 写 ──
    // 同一台设备只有一个 adb server，命令和截图之间也互相干扰 → 共用 `sys:adb`
    case 'adb_devices':
    case 'adb_screenshot':
    case 'adb_logcat':
    case 'adb_current':
    case 'adb_ui':
      return { uses: [read('sys:adb')] };
    case 'adb_shell':
    case 'adb_tap':
    case 'adb_swipe':
    case 'adb_key':
    case 'adb_install':
    case 'adb_unlock':
      return { uses: [write('sys:adb')] };

    // ── 后台任务：读/杀各自的 job ──
    case 'shell_job_output':
    case 'shell_job_info':
      return { uses: [read('jobs')] };
    case 'shell_job_kill':
      return { uses: [write('jobs')] };

    // ── 日程 ──
    case 'schedule_load':
    case 'schedule_review':
      return { uses: [read('schedule')] };
    case 'schedule_add_task':
    case 'schedule_update':
    case 'schedule_complete':
    case 'schedule_delete':
    case 'schedule_archive':
      return { uses: [write('schedule')] };

    // ── 纯网络：不碰本地任何共享状态 ──
    case 'web_search':
      return FREE;

    // ── 子 Agent 是只读的：读整棵工作区树（会挡写，但不挡别的读） ──
    case 'spawn_subagents':
      return { uses: [read(`fs:${normalizePath('.', workspace)}`, true)] };

    // ── 独占：带着副作用的"黑盒" ──
    case 'shell_exec':
    case 'shell_exec_background':
    case 'run_python':
    case 'run_js':
    case 'run_parallel':
    case 'run_compact':
    case 'worktree_start':
    case 'worktree_finish':
    case 'worktree_revert':
    case 'worktree_checkpoint':
    case 'worktree_diff':
    case 'worktree_list':
    case 'worktree_list_checkpoints':
      return EXCLUSIVE;

    default:
      // 不认识的工具（含 MCP）：同一台服务器上的调用串行，不同服务器互不影响
      if (name.startsWith('mcp__')) {
        const server = name.split('__')[1] ?? 'unknown';
        return { uses: [write(`mcp:${server}`)] };
      }
      return EXCLUSIVE;
  }
}

/** 两棵树是否有父子关系（a 在 b 下面） */
function under(a: string, b: string): boolean {
  return a.startsWith(`${b}\\`);
}

/** 两个资源键是否指同一个东西（或一棵树包含另一个） */
function sameResource(x: ResourceUse, y: ResourceUse): boolean {
  if (x.key === y.key) return true;
  if (!x.key.startsWith('fs:') || !y.key.startsWith('fs:')) return false;
  if (x.tree && under(y.key, x.key)) return true;
  if (y.tree && under(x.key, y.key)) return true;
  return false;
}

/**
 * 两批调用能不能同时跑。
 * 读 + 读不冲突；只要有一方是写且撞上同一个资源，就冲突；
 * 任一方是独占（exclusive），一律冲突。
 */
export function conflicts(a: Footprint, b: Footprint): boolean {
  if (a.exclusive || b.exclusive) return true;
  for (const x of a.uses) {
    for (const y of b.uses) {
      if (!sameResource(x, y)) continue;
      if (x.mode === 'write' || y.mode === 'write') return true;
    }
  }
  return false;
}
