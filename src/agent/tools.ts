// 工具注册表 —— 插件系统的核心。
//
// 内置工具和第三方工具都实现 ToolPlugin，桌面对话在各自的注册表中加载插件。

import type { PluginContext, ToolPlugin, ToolResult } from '@/core/types';
import { api } from '@/ui/api';
import { createDebugTools } from './debug_tools';
import { createAdbTools } from './adb_tools';

/** 需要用户确认的工具（manual 模式下会弹确认） */
const WRITE_TOOLS = new Set(['fs_write', 'fs_delete', 'shell_exec', 'shell_exec_background']);

/**
 * 「别把自己杀了」护栏。
 *
 * 真实事故（2026-12-21 12:51）：Agent 清理 Grandeur 的测试进程时跑了
 *   Get-Process -Name grandeur_webview,grandeur_hello,msedgewebview2 | Stop-Process -Force
 * 「msedgewebview2」是**所有 WebView2 应用**的通用进程名 —— RemindAI 自己的界面
 * 就跑在它里面。这一杀把 RemindAI 的 webview 一起带走了：窗口黑屏，正在跑的任务当场断。
 *
 * 规则：工具参数（命令 / 脚本源码）里出现本应用依赖的进程名 + 结束进程的动词 → 直接拒，
 * 并告诉它按 PID 杀（PID 从 shell_exec_background / process_list 拿）。
 */
const SELF_PROCESS_NAMES = ['msedgewebview2', 'remindai.exe'];
const KILL_VERB_RE = /stop-process|taskkill|\bkill(all)?\b|pkill|terminateprocess|\bkill\s*\(/i;
/** 哪些工具会「真去执行」：只有它们过护栏（写文档里引用这句话不该被拦） */
const SELF_KILL_GUARDED_TOOLS = new Set([
  'shell_exec',
  'shell_exec_background',
  'run_compact',
  'run_parallel',
  'run_python',
  'run_js',
]);

/** 返回拒绝理由；没问题返回 null */
export function selfKillGuard(text: string): string | null {
  const s = String(text ?? '');
  const low = s.toLowerCase();
  const hit = SELF_PROCESS_NAMES.filter((n) => low.includes(n));
  if (hit.length === 0) return null;
  if (!KILL_VERB_RE.test(s)) return null;
  return (
    `拒绝执行：这条命令要结束 ${hit.join(' / ')}，而 RemindAI 自己的界面就跑在 msedgewebview2 里 —— ` +
    `杀它等于把 RemindAI 的窗口一起杀掉（黑屏 + 当前任务当场断）。` +
    `要清自己的测试进程，请按 PID 杀：Get-Process -Id <pid> | Stop-Process -Force` +
    `（PID 从 shell_exec_background 的返回或 process_list 里拿），进程名单里别写 msedgewebview2。`
  );
}

/** 把工具参数里的字符串全抠出来过一遍自伤护栏（commands 数组 / code 都能扫到） */
function selfKillGuardInArgs(args: unknown): string | null {
  const texts: string[] = [];
  const walk = (v: unknown): void => {
    if (typeof v === 'string') texts.push(v);
    else if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === 'object') {
      Object.values(v as Record<string, unknown>).forEach(walk);
    }
  };
  walk(args);
  return selfKillGuard(texts.join('\n'));
}

export class ToolRegistry {
  private plugins = new Map<string, ToolPlugin>();

  register(p: ToolPlugin): void {
    this.plugins.set(p.definition.name, p);
  }

  registerAll(list: ToolPlugin[]): void {
    for (const p of list) this.register(p);
  }

  /** 导出给 LLM 的工具定义 */
  definitions() {
    return [...this.plugins.values()].map((p) => ({
      name: p.definition.name,
      description: p.definition.description,
      parameters: p.definition.parameters,
    }));
  }

  has(name: string): boolean {
    return this.plugins.has(name);
  }

  // Never transfer a grant to newly installed code with the same public name.
  grantKey(name: string): string {
    const id = this.plugins.get(name)?.id;
    return id?.startsWith('plugin.') || id?.startsWith('mcp.') ? id : name;
  }

  requiresApproval(name: string): boolean {
    return this.plugins.get(name)?.requiresApproval ?? false;
  }

  async execute(
    name: string,
    args: Record<string, unknown>,
    ctx: PluginContext,
  ): Promise<ToolResult> {
    const p = this.plugins.get(name);
    if (!p) {
      return {
        ok: false,
        content: JSON.stringify({
          error: 'UNKNOWN_TOOL',
          message: `没有名为 ${name} 的工具。可用工具：${[...this.plugins.keys()].join(', ')}`,
        }),
      };
    }
    try {
      // 自伤护栏：任何工具的参数里出现「杀 msedgewebview2 / RemindAI.exe」的命令 → 直接拒
      if (SELF_KILL_GUARDED_TOOLS.has(name)) {
        const blocked = selfKillGuardInArgs(args);
        if (blocked) {
          return {
            ok: false,
            content: JSON.stringify({ error: 'SELF_KILL_BLOCKED', message: blocked }),
          };
        }
      }
      return await p.execute(args, ctx);
    } catch (err) {
      return {
        ok: false,
        content: JSON.stringify({
          error: 'TOOL_EXECUTION_FAILED',
          message: err instanceof Error ? err.message : String(err),
        }),
      };
    }
  }
}

function json(obj: unknown): string {
  return JSON.stringify(obj, null, 0);
}

// ───────────────────────────── 内置工具 ─────────────────────────────

const readFile: ToolPlugin = {
  id: 'builtin.fs.read',
  requiresApproval: false,
  definition: {
    name: 'fs_read',
    description:
      '读取工作区内的文本文件。可指定起止行。返回 { content, total_lines, size, truncated }。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '相对工作区根目录的路径' },
        start_line: { type: 'number', description: '起始行，1 起' },
        end_line: { type: 'number', description: '结束行（含）' },
      },
      required: ['path'],
    },
  },
  async execute(args, ctx) {
    const out = await api.fsRead(
      ctx.workspacePath,
      String(args.path ?? ''),
      args.start_line as number | undefined,
      args.end_line as number | undefined,
    );
    return { ok: true, content: json(out) };
  },
};

const writeFile: ToolPlugin = {
  id: 'builtin.fs.write',
  requiresApproval: true,
  definition: {
    name: 'fs_write',
    description:
      '写文件。mode: create（必须不存在）/ overwrite（覆盖）/ append（追加）。会自动创建父目录。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '相对路径' },
        content: { type: 'string', description: '文件内容' },
        mode: {
          type: 'string',
          enum: ['create', 'overwrite', 'append'],
          description: '写入模式，默认 overwrite',
        },
      },
      required: ['path', 'content'],
    },
  },
  async execute(args, ctx) {
    const bytes = await api.fsWrite(
      ctx.workspacePath,
      String(args.path ?? ''),
      String(args.content ?? ''),
      String(args.mode ?? 'overwrite'),
    );
    return { ok: true, content: json({ written: bytes }) };
  },
};

const deletePath: ToolPlugin = {
  id: 'builtin.fs.delete',
  requiresApproval: true,
  definition: {
    name: 'fs_delete',
    description: '删除工作区内的文件或目录（目录会递归删除）。.git / node_modules / .env 受保护。',
    parameters: {
      type: 'object',
      properties: { path: { type: 'string', description: '相对路径' } },
      required: ['path'],
    },
  },
  async execute(args, ctx) {
    await api.fsDelete(ctx.workspacePath, String(args.path ?? ''));
    return { ok: true, content: json({ deleted: true }) };
  },
};

const listDir: ToolPlugin = {
  id: 'builtin.fs.list',
  requiresApproval: false,
  definition: {
    name: 'fs_list',
    description: '列出目录内容（隐藏 .toolshell 与 node_modules）。',
    parameters: {
      type: 'object',
      properties: { path: { type: 'string', description: '相对路径，默认根目录' } },
    },
  },
  async execute(args, ctx) {
    const out = await api.fsList(ctx.workspacePath, String(args.path ?? '.'));
    return { ok: true, content: json(out) };
  },
};

const searchFiles: ToolPlugin = {
  id: 'builtin.fs.search',
  requiresApproval: false,
  definition: {
    name: 'fs_search',
    description:
      '搜索代码优先用此工具，可并行。直接调用 ripgrep，pattern 是正则（也支持用 | 表示或），' +
      'glob 过滤文件名（如 *.ts），context 返回命中行前后的行数。' +
      '要按文件名找文件用 fs_list，要读整文件用 fs_read。',
    parameters: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: '搜索模式（正则）' },
        path: { type: 'string', description: '工作区相对目录或文件，默认根目录。通配符写到 glob' },
        glob: { type: 'string', description: '文件名过滤，如 *.ts' },
        max_results: { type: 'number', description: '最多返回条数，默认 80' },
        case_insensitive: { type: 'boolean', description: '忽略大小写' },
        fixed_strings: { type: 'boolean', description: '把 pattern 当普通文本而不是正则' },
        context: { type: 'number', description: '命中行前后各带几行（0-10）' },
      },
      required: ['pattern'],
    },
  },
  async execute(args, ctx) {
    const pattern = String(args.pattern ?? '');
    try {
      const res = await api.rgSearch(ctx.workspacePath, pattern, {
        path: args.path as string | undefined,
        glob: args.glob as string | undefined,
        maxResults: args.max_results as number | undefined,
        caseInsensitive: args.case_insensitive as boolean | undefined,
        fixedStrings: args.fixed_strings as boolean | undefined,
        context: args.context as number | undefined,
      }, ctx.signal);
      return { ok: true, content: json(res) };
    } catch (e) {
      // 参数错误、超时等不能改用范围更广、语义不同的搜索来掩盖。
      const reason = e instanceof Error ? e.message : String(e);
      if (reason !== '安装包内没有找到 rg.exe' || (args.path && args.path !== '.') ||
          args.case_insensitive || args.context || (args.fixed_strings && pattern.includes('|')) ||
          (!args.fixed_strings && /[\\^$.*+?()[\]{}]/.test(pattern))) {
        return { ok: false, content: json({ status: reason.includes('超时') ? 'timeout' : 'failed', error: reason }) };
      }
      const limit = Math.max(1, Math.min(500, Number(args.max_results ?? 80)));
      const fallback = await api.fsSearch(
        ctx.workspacePath,
        pattern,
        args.glob as string | undefined,
        limit + 1,
      );
      return {
        ok: true,
        content: json({
          engine: 'fallback',
          note: `rg 不可用（${e instanceof Error ? e.message : String(e)}），已退回内置搜索`,
          status: fallback.length > limit ? 'truncated' : fallback.length ? 'success' : 'no_match',
          count: Math.min(limit, fallback.length),
          truncated: fallback.length > limit,
          hits: fallback.slice(0, limit),
        }),
      };
    }
  },
};

/**
 * rtk：把噪音大的命令压缩后再喂给模型。
 *
 * 同样的 `git status` / `pnpm test` / `ls -R`，rtk 的输出能省 60~90% token。
 * 只有内置在安装包里的 rtk 存在时才注册这个工具（见 createBuiltinRegistry）。
 */
const runCompact: ToolPlugin = {
  id: 'builtin.shell.compact',
  requiresApproval: true,
  definition: {
    name: 'run_compact',
    description:
      '用随包内置的 rtk 执行命令，输出经过压缩（比 shell_exec 省 60~90% token）。' +
      'rtk 是「代理原生命令」的：它能用哪些子命令取决于 PATH 上有哪些程序。' +
      '本机已保证 rg 可用（我们自带），git / node / python / dotnet / docker 若已安装也能用。' +
      '推荐：git status|diff|log、dotnet test、docker ps、err <cmd>、test <cmd>。' +
      '⚠ Windows 上没有 ls/tree/find/grep/wc 这些 Unix 程序，传这些会报"不是内部或外部命令"。' +
      '列目录用 fs_list，找文本用 fs_search，读文件用 fs_read，数行数用 run_python。' +
      '需要逐字原始输出时用 shell_exec。',
    parameters: {
      type: 'object',
      properties: {
        command: {
          type: 'string',
          description: 'rtk 子命令 + 参数，如 "git status" / "tree" / "test"',
        },
        timeout_ms: { type: 'number', description: '超时毫秒，默认 120000' },
      },
      required: ['command'],
    },
  },
  async execute(args, ctx) {
    const out = await api.rtkRun(
      ctx.workspacePath,
      String(args.command ?? ''),
      args.timeout_ms as number | undefined,
      ctx.signal,
    );
    return {
      ok: !out.timed_out,
      content: json({
        exit_code: out.exit_code,
        timed_out: out.timed_out,
        duration_ms: out.duration_ms,
        stdout: out.stdout,
        stderr: out.stderr,
      }),
    };
  },
};

const shellExec: ToolPlugin = {
  id: 'builtin.shell.exec',
  requiresApproval: true,
  definition: {
    name: 'shell_exec',
    description:
      '在工作区根目录执行命令（Windows PowerShell）。代码搜索优先 fs_search。默认超时 120 秒，输出保留头尾 16K/24K 字节。',
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string', description: '要执行的命令' },
        timeout_ms: { type: 'number', description: '超时毫秒，默认 120000' },
      },
      required: ['command'],
    },
  },
  async execute(args, ctx) {
    const out = await api.exec(
      ctx.workspacePath,
      String(args.command ?? ''),
      args.timeout_ms as number | undefined,
      ctx.signal,
    );
    const ok = out.exit_code === 0 && !out.timed_out;
    const truncated = Boolean(out.output_still_open) || /…\[中间省略 \d+ 字节\]…/.test(out.stdout + out.stderr);
    const diagnostic = !ok && !out.timed_out ? shellDiagnostic(String(args.command ?? ''), out.stdout) : '';
    return {
      ok,
      content: json({
        exit_code: out.exit_code,
        status: out.timed_out ? 'timeout' : !ok ? 'failed' : truncated ? 'truncated' : 'success',
        ...(truncated ? { truncated: true } : {}),
        ...(diagnostic ? { diagnostic } : {}),
        timed_out: out.timed_out,
        duration_ms: out.duration_ms,
        stdout: out.stdout,
        stderr: out.stderr,
        // 主进程已经退出，但输出管道还被它的后台子进程占着（adb server 这类）。
        // 已停止等待：上面的 stdout/stderr 是当时已抓到的部分。
        ...(out.output_still_open
          ? {
              output_still_open: true,
              note:
                '命令的主进程已退出，但它派生出的后台进程（常见：adb server 这类守护进程）' +
                '还占着输出管道 —— 已停止等待后续输出（stdout/stderr 是当时已抓到的部分）。' +
                '要再读写这类常驻服务，改用 shell_exec_background + shell_job_output。',
            }
          : {}),
      }),
    };
  },
};

// PowerShell 的退出码无法还原每条子命令的状态。只给排查提示，不推断成功。
function shellDiagnostic(command: string, stdout: string): string {
  if (!/(?:^|[;&|\s])rg(?:\.exe)?\s/i.test(command)) return '';
  const tips: string[] = [];
  if (/[\\/][^\\/\s;"']*[*?]/.test(command)) tips.push('路径通配符请改用目录加 -g "*.rs"。');
  if (/\|\s*(?:select-object|select)\b[^;|\n]*\s-first\s+\d+/i.test(command) &&
      !/\s-wait\b/i.test(command)) {
    tips.push('Select-Object -First 可能提前停止上游，建议用 fs_search 的 max_results 或加 -Wait。');
  }
  if (/2\s*>\s*\$null\b/i.test(command)) tips.push('2>$null 隐藏了错误信息，排查时请移除。');
  if (!tips.length) return '';
  return (stdout.trim() ? '已有输出，不能确认全部命令成功。请先检查结果，避免整串重跑。' : '') + tips.join('');
}

const shellBackground: ToolPlugin = {
  id: 'builtin.shell.background',
  requiresApproval: true,
  definition: {
    name: 'shell_exec_background',
    description:
      '后台执行长任务（如构建、安装）。返回 job id，之后用 shell_job_output 查看进度。',
    parameters: {
      type: 'object',
      properties: { command: { type: 'string', description: '命令' } },
      required: ['command'],
    },
  },
  async execute(args, ctx) {
    const id = await api.execBackground(ctx.workspacePath, String(args.command ?? ''));
    // 顺手把 PID 一起给出来：Agent 想对号 / 抓窗口 / 杀进程都要用它。
    // （拿不到不算失败 —— job 已经起来了）
    let pid: number | undefined;
    let logPath: string | undefined;
    try {
      const info = await api.jobInfo(id);
      pid = info.pid;
      logPath = info.log_path;
    } catch {
      /* 拿不到就只回 job_id */
    }
    return {
      ok: true,
      content: json({
        job_id: id,
        ...(pid !== undefined ? { pid } : {}),
        ...(logPath ? { log_path: logPath } : {}),
      }),
    };
  },
};

const jobOutput: ToolPlugin = {
  id: 'builtin.shell.job_output',
  requiresApproval: false,
  definition: {
    name: 'shell_job_output',
    description: '读取后台任务的最新输出（默认最后 16KB）。',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'job id' },
        tail_bytes: { type: 'number', description: '读取尾部字节数' },
      },
      required: ['id'],
    },
  },
  async execute(args) {
    const out = await api.jobOutput(
      String(args.id ?? ''),
      args.tail_bytes as number | undefined,
    );
    return { ok: true, content: json({ output: out }) };
  },
};

const jobKill: ToolPlugin = {
  id: 'builtin.shell.job_kill',
  requiresApproval: true,
  definition: {
    name: 'shell_job_kill',
    description: '杀掉后台任务（含子进程树）。',
    parameters: {
      type: 'object',
      properties: { id: { type: 'string', description: 'job id' } },
      required: ['id'],
    },
  },
  async execute(args) {
    await api.jobKill(String(args.id ?? ''));
    return { ok: true, content: json({ killed: true }) };
  },
};

const jobInfo: ToolPlugin = {
  id: 'builtin.shell.job_info',
  requiresApproval: false,
  definition: {
    name: 'shell_job_info',
    description:
      '查后台任务（shell_exec_background 起的那个）的现状：子进程 PID、是否还活着、' +
      '退出码、日志文件路径。要 PID 就查它 —— 不用去 process_list 里按名字猜。',
    parameters: {
      type: 'object',
      properties: { id: { type: 'string', description: 'job id' } },
      required: ['id'],
    },
  },
  async execute(args) {
    try {
      const info = await api.jobInfo(String(args.id ?? ''));
      return { ok: true, content: json(info) };
    } catch (e) {
      return {
        ok: false,
        content: json({
          error: 'JOB_INFO_FAILED',
          message: e instanceof Error ? e.message : String(e),
        }),
      };
    }
  },
};

const readSkill: ToolPlugin = {
  id: 'builtin.skill.read',
  requiresApproval: false,
  definition: {
    name: 'skill_read',
    description:
      '读取某个技能的完整说明（SKILL.md 正文）。技能索引已在系统提示中，需要细节时再调用。' +
      '技能可能来自工作目录、全局技能库或随包内置，按名字直接读即可。',
    parameters: {
      type: 'object',
      properties: { name: { type: 'string', description: '技能名' } },
      required: ['name'],
    },
  },
  async execute(args, ctx) {
    const name = String(args.name ?? '');
    // 三级回退：工作目录技能 → 全局用户技能 → 随包内置技能。
    //
    // 技能索引里三类是合并展示的，只读工作区目录会让"全局技能"永远报
    // 读取失败 —— 那是范围承诺和实现不一致，不是模型用错。
    const attempts: Array<() => Promise<string>> = [
      () => api.readSkillBody(ctx.workspacePath, name),
      () => api.readUserSkillBody(name),
      () => api.readBuiltinSkillBody(name),
    ];
    let lastErr = '';
    for (const run of attempts) {
      try {
        const body = await run();
        if (body && body.trim() !== '') return { ok: true, content: body };
      } catch (e) {
        lastErr = e instanceof Error ? e.message : String(e);
      }
    }
    return {
      ok: false,
      content:
        `读不到技能「${name}」：${lastErr || '三个位置都没有这份技能'}。` +
        '注意：只有工作区 / 全局技能库 / 随包内置技能这三处算「技能」；' +
        '如果只是想读某个目录里的 SKILL.md（比如随包带的 archify 脚本包），' +
        '那不是技能 —— 直接用 fs_read 读那个文件。',
    };
  },
};

// ───────────────────────────── 执行类 ─────────────────────────────
//
// 脚本执行不直接塞进 shell：把代码写成工作区里的临时文件再运行，
// 一是避免引号/转义/换行被 shell 吃掉，二是出错时用户还能去看那个文件。

/** 解释器找不到时 stderr 的典型文本（Windows / *nix 都覆盖） */
const NOT_FOUND_RE =
  /not recognized|not found|No such file|不是内部或外部命令|无法将|command not found/i;

interface RunOut {
  interpreter: string;
  exit_code: number;
  timed_out: boolean;
  duration_ms: number;
  stdout: string;
  stderr: string;
}

/**
 * 依次尝试多个解释器命令，第一个能跑起来的胜出。
 *
 * 只在「命令本身不存在」时才换下一个；脚本自己报错不算，
 * 否则一段真报错的 Python 会被重复执行三次。
 */
async function runWithFallback(
  workspace: string,
  scriptPath: string,
  interpreters: string[],
  timeoutMs?: number,
  signal?: AbortSignal,
): Promise<RunOut> {
  let last: RunOut | null = null;

  for (const bin of interpreters) {
    const out = await api.exec(workspace, `${bin} "${scriptPath}"`, timeoutMs, signal);
    const r: RunOut = {
      interpreter: bin,
      exit_code: out.exit_code,
      timed_out: out.timed_out,
      duration_ms: out.duration_ms,
      stdout: out.stdout,
      stderr: out.stderr,
    };
    last = r;

    // 只有「命令本身不存在」才换下一个解释器：
    // 退出码非 0 但 stderr 是脚本自己的报错，不能重试。
    const missing =
      !r.timed_out &&
      r.exit_code !== 0 &&
      r.stdout.trim() === '' &&
      NOT_FOUND_RE.test(r.stderr);
    if (!missing) return r;
  }

  return last ?? {
    interpreter: interpreters[0] ?? '',
    exit_code: -1,
    timed_out: false,
    duration_ms: 0,
    stdout: '',
    stderr: '没有可用的解释器',
  };
}

/** 把代码落到工作区临时目录，跑完删掉 */
async function runScript(
  ctx: { workspacePath: string; signal?: AbortSignal },
  ext: string,
  code: string,
  interpreters: string[],
  timeoutMs?: number,
): Promise<{ ok: boolean; content: string }> {
  const rel = `.toolshell/tmp/run-${Date.now()}-${Math.random().toString(36).slice(2, 7)}.${ext}`;
  await api.fsWrite(ctx.workspacePath, rel, code, 'overwrite');
  try {
    const r = await runWithFallback(ctx.workspacePath, rel, interpreters, timeoutMs, ctx.signal);
    const ok = r.exit_code === 0 && !r.timed_out;
    return { ok, content: json({ script: rel, ...r }) };
  } finally {
    // 清理失败不影响结果，临时文件留在 .toolshell/tmp 也不碍事
    await api.fsDelete(ctx.workspacePath, rel).catch(() => undefined);
  }
}

const runPython: ToolPlugin = {
  id: 'builtin.shell.run_python',
  requiresApproval: true,
  definition: {
    name: 'run_python',
    description:
      '执行一段 Python 代码。代码写成工作区临时文件后运行，自动在 python / python3 / py 之间挑选可用解释器。' +
      '适合数据处理、脚本化批处理；需要可见的中间产物就别用临时目录。' +
      '画数据图表时用它配合 matplotlib/seaborn，把 PNG 存到工作区再在回复里 ![](路径) 引用。',
    parameters: {
      type: 'object',
      properties: {
        code: { type: 'string', description: '完整的 Python 源码' },
        timeout_ms: { type: 'number', description: '超时毫秒，默认 120000' },
      },
      required: ['code'],
    },
  },
  async execute(args, ctx) {
    return runScript(
      ctx,
      'py',
      String(args.code ?? ''),
      ['python', 'python3', 'py'],
      args.timeout_ms as number | undefined,
    );
  },
};

const runJs: ToolPlugin = {
  id: 'builtin.shell.run_js',
  requiresApproval: true,
  definition: {
    name: 'run_js',
    description: '执行一段 Node.js 代码。代码写成工作区临时文件后运行，需要本机装了 node。',
    parameters: {
      type: 'object',
      properties: {
        code: { type: 'string', description: '完整的 JavaScript 源码' },
        timeout_ms: { type: 'number', description: '超时毫秒，默认 120000' },
      },
      required: ['code'],
    },
  },
  async execute(args, ctx) {
    return runScript(
      ctx,
      'js',
      String(args.code ?? ''),
      ['node'],
      args.timeout_ms as number | undefined,
    );
  },
};

/**
 * 并行跑多条命令。
 *
 * 为什么不复用后台任务：并行执行要的是「一起开始、一起等到全部结束、
 * 一次拿到所有结果」，语义和长时间后台作业不同。
 */
const runParallel: ToolPlugin = {
  id: 'builtin.shell.run_parallel',
  requiresApproval: true,
  definition: {
    name: 'run_parallel',
    description:
      '并行执行多条 shell 命令，全部结束后一次性返回各自结果。' +
      '适合同时跑多个互不依赖的检查（如分别统计各子目录、并行测试）。',
    parameters: {
      type: 'object',
      properties: {
        commands: {
          type: 'array',
          items: { type: 'string' },
          description: '要并行执行的命令列表',
        },
        timeout_ms: { type: 'number', description: '每条命令的超时毫秒，默认 120000' },
      },
      required: ['commands'],
    },
  },
  async execute(args, ctx) {
    const list = Array.isArray(args.commands)
      ? (args.commands as unknown[]).map((c) => String(c))
      : [];
    if (list.length === 0) {
      return { ok: false, content: json({ error: 'commands 不能为空' }) };
    }
    const timeout = args.timeout_ms as number | undefined;

    const settled = await Promise.all(
      list.map(async (cmd) => {
        try {
          const out = await api.exec(ctx.workspacePath, cmd, timeout, ctx.signal);
          return {
            command: cmd,
            exit_code: out.exit_code,
            timed_out: out.timed_out,
            duration_ms: out.duration_ms,
            stdout: out.stdout,
            stderr: out.stderr,
            ok: out.exit_code === 0 && !out.timed_out,
          };
        } catch (e) {
          return {
            command: cmd,
            exit_code: -1,
            timed_out: false,
            duration_ms: 0,
            stdout: '',
            stderr: e instanceof Error ? e.message : String(e),
            ok: false,
          };
        }
      }),
    );

    return {
      ok: settled.every((r) => r.ok),
      content: json({ results: settled }),
    };
  },
};

// ───────────────────────────── 系统探测 ─────────────────────────────

const systemProbe: ToolPlugin = {
  id: 'builtin.system.probe',
  requiresApproval: false,
  definition: {
    name: 'system_probe',
    description:
      '探测本机可用的开发工具链（node / python / git 等是否存在及版本）。' +
      '在写脚本或跑构建之前用它确认环境，避免调了才发现缺依赖。',
    parameters: { type: 'object', properties: {} },
  },
  async execute() {
    const tools = await api.detectToolchain();
    return { ok: true, content: json({ toolchain: tools }) };
  },
};

const systemEnv: ToolPlugin = {
  id: 'builtin.system.env',
  requiresApproval: false,
  definition: {
    name: 'system_env',
    description: '返回运行环境概要：平台、工作区根目录、应用数据目录、时区与语言。',
    parameters: { type: 'object', properties: {} },
  },
  async execute(_args, ctx) {
    const root = await api.getRootDir().catch(() => '');
    // RemindAI 自己的 PID：排查「这条命令是不是我起的 / 那个窗口是不是我的」时要用
    const appPid = await api.appPid().catch(() => null);
    // Android 环境（有 SDK 才给）：ANDROID_HOME / JAVA_HOME / adb 位置 / 装了哪些 platform
    const android = await api.androidEnv().catch(() => null);
    return {
      ok: true,
      content: json({
        workspace: ctx.workspacePath,
        dataRoot: root,
        appPid,
        ...(android && (android.android_home || android.adb) ? { android } : {}),
        userAgent: typeof navigator !== 'undefined' ? navigator.userAgent : '',
        language: typeof navigator !== 'undefined' ? navigator.language : '',
        timeZone:
          typeof Intl !== 'undefined'
            ? Intl.DateTimeFormat().resolvedOptions().timeZone
            : '',
        now: new Date().toISOString(),
        platform:
          typeof navigator !== 'undefined' && (/^Win/i.test(navigator.platform) || /Windows/i.test(navigator.userAgent))
            ? 'windows'
            : 'other',
      }),
    };
  },
};

// ───────────────────────────── 技能管理 ─────────────────────────────
//
// 技能的物理形态是工作区里的符号链接：<工作区>/.toolshell/skills/<名字> -> 技能目录。
// 所以「加载」= 建链，「卸载」= 删链，两者都不复制文件，
// 同一个技能可以被多个工作区共享。

const skillList: ToolPlugin = {
  id: 'builtin.skill.list',
  requiresApproval: false,
  definition: {
    name: 'skill_list',
    description:
      '列出当前工作区已加载的技能及其有效性（链接是否还有效）。' +
      '系统提示里的技能索引只给名字和描述，需要确认实际状态时用这个。',
    parameters: { type: 'object', properties: {} },
  },
  async execute(_args, ctx) {
    const list = await api.listSkills(ctx.workspacePath);
    return { ok: true, content: json({ skills: list }) };
  },
};

const skillLoad: ToolPlugin = {
  id: 'builtin.skill.load',
  requiresApproval: true,
  definition: {
    name: 'skill_load',
    description:
      '把一个技能目录链接进当前工作区，之后它会出现在技能索引里。' +
      'target 是技能目录的绝对路径（含 SKILL.md 的那一层）。同名技能会被覆盖。',
    parameters: {
      type: 'object',
      properties: {
        target: { type: 'string', description: '技能目录的绝对路径' },
      },
      required: ['target'],
    },
  },
  async execute(args, ctx) {
    const link = await api.linkSkill(ctx.workspacePath, String(args.target ?? ''));
    return { ok: true, content: json({ loaded: link }) };
  },
};

const skillUnload: ToolPlugin = {
  id: 'builtin.skill.unload',
  requiresApproval: true,
  definition: {
    name: 'skill_unload',
    description:
      '从当前工作区移除一个技能链接（只删链接，不动技能目录本身，也不清上下文）。' +
      '想让已经读进上下文的内容不再占窗口，请用 resource_release。',
    parameters: {
      type: 'object',
      properties: { name: { type: 'string', description: '技能名' } },
      required: ['name'],
    },
  },
  async execute(args, ctx) {
    await api.unlinkSkill(ctx.workspacePath, String(args.name ?? ''));
    return { ok: true, content: json({ unloaded: String(args.name ?? '') }) };
  },
};

const installSkill: ToolPlugin = {
  id: 'builtin.skill.install',
  requiresApproval: true,
  definition: {
    name: 'install_skill',
    description:
      '从 zip 包安装技能。压缩包里的每个一级目录（含 SKILL.md）算一个技能。' +
      'scope=workspace（默认）装进当前工作区，只在那个工作区生效；' +
      'scope=global 装进全局技能库，出现在技能页、可在任意工作区复用。' +
      '有安全限制：拒绝含 .. 的条目，压缩 200MB / 解压 500MB 上限。',
    parameters: {
      type: 'object',
      properties: {
        zip_path: { type: 'string', description: 'zip 文件的绝对路径' },
        scope: {
          type: 'string',
          enum: ['workspace', 'global'],
          description: '安装位置，默认 workspace',
        },
      },
      required: ['zip_path'],
    },
  },
  async execute(args, ctx) {
    const zip = String(args.zip_path ?? '');
    if (String(args.scope ?? 'workspace') === 'global') {
      const dataRoot = await api.getRootDir();
      const names = await api.importSkillZipGlobal(dataRoot, zip);
      return { ok: true, content: json({ installed: names, scope: 'global' }) };
    }
    const names = await api.importSkillZip(ctx.workspacePath, zip);
    return { ok: true, content: json({ installed: names, scope: 'workspace' }) };
  },
};

// ───────────────────────────── 计划（元技能） ─────────────────────────────
//
// 计划持久化在应用的 KV 存储里（键 schedule），不落在工作区 ——
// 一张计划通常横跨多个工作区，跟着某个目录走会丢失上下文。
//
// 状态只有三种：todo / doing / done。刻意不做优先级、标签、子任务，
// 那些会让模型花时间在结构上而不是做事上。

type TaskStatus = 'todo' | 'doing' | 'done';

interface ScheduleTask {
  id: string;
  title: string;
  detail?: string;
  due?: string;
  status: TaskStatus;
  createdAt: string;
  updatedAt: string;
}

interface ScheduleStore {
  tasks: ScheduleTask[];
  archived: ScheduleTask[];
}

const SCHEDULE_KEY = 'schedule';

function newTaskId(): string {
  return `t${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

async function readSchedule(): Promise<ScheduleStore> {
  try {
    const raw = await api.storeRead(SCHEDULE_KEY);
    if (!raw) return { tasks: [], archived: [] };
    const parsed = JSON.parse(raw) as Partial<ScheduleStore>;
    return {
      tasks: Array.isArray(parsed.tasks) ? parsed.tasks : [],
      archived: Array.isArray(parsed.archived) ? parsed.archived : [],
    };
  } catch {
    // 存储损坏时不要整块崩掉，从空计划重新开始
    return { tasks: [], archived: [] };
  }
}

async function writeSchedule(s: ScheduleStore): Promise<void> {
  await api.storeWrite(SCHEDULE_KEY, JSON.stringify(s));
}

const scheduleLoad: ToolPlugin = {
  id: 'builtin.schedule.load',
  requiresApproval: false,
  definition: {
    name: 'schedule_load',
    description: '读取当前计划：所有未归档任务，按状态分组。开始一天或接手新需求时先看这个。',
    parameters: { type: 'object', properties: {} },
  },
  async execute() {
    const s = await readSchedule();
    return { ok: true, content: json(s) };
  },
};

const scheduleAddTask: ToolPlugin = {
  id: 'builtin.schedule.add',
  requiresApproval: false,
  definition: {
    name: 'schedule_add_task',
    description: '往计划里加一条任务。title 要具体到可执行，别写「优化代码」这种。',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', description: '任务标题' },
        detail: { type: 'string', description: '补充说明（选填）' },
        due: { type: 'string', description: '截止时间，ISO 8601（选填）' },
      },
      required: ['title'],
    },
  },
  async execute(args) {
    const title = String(args.title ?? '').trim();
    if (!title) return { ok: false, content: json({ error: 'title 不能为空' }) };

    const s = await readSchedule();
    const now = new Date().toISOString();
    const task: ScheduleTask = {
      id: newTaskId(),
      title,
      detail: args.detail ? String(args.detail) : undefined,
      due: args.due ? String(args.due) : undefined,
      status: 'todo',
      createdAt: now,
      updatedAt: now,
    };
    s.tasks.push(task);
    await writeSchedule(s);
    return { ok: true, content: json({ added: task }) };
  },
};

const scheduleUpdate: ToolPlugin = {
  id: 'builtin.schedule.update',
  requiresApproval: false,
  definition: {
    name: 'schedule_update',
    description: '修改任务：标题、说明、截止时间或状态（todo / doing / done）。',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '任务 id' },
        title: { type: 'string' },
        detail: { type: 'string' },
        due: { type: 'string' },
        status: { type: 'string', enum: ['todo', 'doing', 'done'] },
      },
      required: ['id'],
    },
  },
  async execute(args) {
    const id = String(args.id ?? '');
    const s = await readSchedule();
    const task = s.tasks.find((x) => x.id === id);
    if (!task) return { ok: false, content: json({ error: `没有任务 ${id}` }) };

    if (args.title !== undefined) task.title = String(args.title);
    if (args.detail !== undefined) task.detail = String(args.detail);
    if (args.due !== undefined) task.due = String(args.due);
    if (args.status !== undefined) task.status = String(args.status) as TaskStatus;
    task.updatedAt = new Date().toISOString();

    await writeSchedule(s);
    return { ok: true, content: json({ updated: task }) };
  },
};

const scheduleComplete: ToolPlugin = {
  id: 'builtin.schedule.complete',
  requiresApproval: false,
  definition: {
    name: 'schedule_complete',
    description: '把任务标记为完成。做完一件事就立刻标记，别攒着。',
    parameters: {
      type: 'object',
      properties: { id: { type: 'string', description: '任务 id' } },
      required: ['id'],
    },
  },
  async execute(args) {
    const id = String(args.id ?? '');
    const s = await readSchedule();
    const task = s.tasks.find((x) => x.id === id);
    if (!task) return { ok: false, content: json({ error: `没有任务 ${id}` }) };
    task.status = 'done';
    task.updatedAt = new Date().toISOString();
    await writeSchedule(s);
    return { ok: true, content: json({ completed: task }) };
  },
};

const scheduleDelete: ToolPlugin = {
  id: 'builtin.schedule.delete',
  requiresApproval: true,
  definition: {
    name: 'schedule_delete',
    description: '彻底删掉一条任务。只是想收起来的话用 schedule_archive。',
    parameters: {
      type: 'object',
      properties: { id: { type: 'string', description: '任务 id' } },
      required: ['id'],
    },
  },
  async execute(args) {
    const id = String(args.id ?? '');
    const s = await readSchedule();
    const before = s.tasks.length;
    s.tasks = s.tasks.filter((x) => x.id !== id);
    if (s.tasks.length === before) {
      return { ok: false, content: json({ error: `没有任务 ${id}` }) };
    }
    await writeSchedule(s);
    return { ok: true, content: json({ deleted: id }) };
  },
};

const scheduleReview: ToolPlugin = {
  id: 'builtin.schedule.review',
  requiresApproval: false,
  definition: {
    name: 'schedule_review',
    description:
      '回顾计划：各状态数量、逾期任务、正在进行中的任务。' +
      '长任务推进几轮之后用它检查有没有跑偏或漏项。',
    parameters: { type: 'object', properties: {} },
  },
  async execute() {
    const s = await readSchedule();
    const now = Date.now();
    const overdue = s.tasks.filter(
      (t) => t.status !== 'done' && t.due && Date.parse(t.due) < now,
    );
    const doing = s.tasks.filter((t) => t.status === 'doing');
    const todo = s.tasks.filter((t) => t.status === 'todo');
    const done = s.tasks.filter((t) => t.status === 'done');

    return {
      ok: true,
      content: json({
        counts: { todo: todo.length, doing: doing.length, done: done.length },
        doing,
        overdue,
        nextTodo: todo.slice(0, 5),
        archived: s.archived.length,
      }),
    };
  },
};

const scheduleArchive: ToolPlugin = {
  id: 'builtin.schedule.archive',
  requiresApproval: true,
  definition: {
    name: 'schedule_archive',
    description: '把已完成的任务移入归档，让计划列表保持干净。归档不删除，仍可查询统计。',
    parameters: { type: 'object', properties: {} },
  },
  async execute() {
    const s = await readSchedule();
    const finished = s.tasks.filter((t) => t.status === 'done');
    s.tasks = s.tasks.filter((t) => t.status !== 'done');
    s.archived = [...s.archived, ...finished];
    await writeSchedule(s);
    return { ok: true, content: json({ archived: finished.length }) };
  },
};

// ───────────────────────────── Git worktree ─────────────────────────────
//
// 全部基于 git 命令行，不引 Rust 依赖：git 的行为在各平台一致，
// 而且用户已经装了它才能用这些工具。
//
// 约定：worktree 建在 <工作区>/.toolshell/worktrees/<名字>，
// 分支同名。这样它们天然被工作区收纳，不会散落到别处。
//
// 非 git 仓库时 git 会自己报错，这里把 stderr 原样带回，
// 让模型知道「需要先 git init」而不是继续瞎试。

interface GitOut {
  ok: boolean;
  exit_code: number;
  stdout: string;
  stderr: string;
}

async function git(
  ctx: PluginContext,
  args: string,
  timeoutMs?: number,
): Promise<GitOut> {
  const out = await api.exec(ctx.workspacePath, `git ${args}`, timeoutMs ?? 60000, ctx.signal);
  return {
    ok: out.exit_code === 0,
    exit_code: out.exit_code,
    stdout: out.stdout,
    stderr: out.stderr,
  };
}

/** 校验 worktree 名字：不允许路径分隔符，避免建到工作区外面去 */
function safeWorktreeName(raw: string): string | null {
  const name = raw.trim();
  if (!name) return null;
  if (/[\\/:*?"<>|]/.test(name) || name.includes('..')) return null;
  return name;
}

const worktreeStart: ToolPlugin = {
  id: 'builtin.worktree.start',
  requiresApproval: true,
  definition: {
    name: 'worktree_start',
    description:
      '为一项独立任务开一个 git worktree（新分支 + 独立目录），' +
      '这样改动不会污染当前工作区。任务完成后用 worktree_finish 收尾。',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: '名字，同时用作分支名与目录名' },
        base: { type: 'string', description: '基于哪个分支/提交，默认当前 HEAD' },
      },
      required: ['name'],
    },
  },
  async execute(args, ctx) {
    const name = safeWorktreeName(String(args.name ?? ''));
    if (!name) return { ok: false, content: json({ error: '名字非法（不能含路径分隔符或 ..）' }) };

    const dir = `.toolshell/worktrees/${name}`;
    const base = args.base ? ` ${String(args.base)}` : '';
    const r = await git(
      ctx,
      `worktree add "${dir}" -b "${name}"${base}`,
    );
    return {
      ok: r.ok,
      content: json({ worktree: dir, branch: name, ...r }),
    };
  },
};

const worktreeList: ToolPlugin = {
  id: 'builtin.worktree.list',
  requiresApproval: false,
  definition: {
    name: 'worktree_list',
    description: '列出当前仓库的所有 worktree（含主工作区）。',
    parameters: { type: 'object', properties: {} },
  },
  async execute(_args, ctx) {
    const r = await git(ctx, 'worktree list --porcelain');
    return { ok: r.ok, content: json({ ...r }) };
  },
};

const worktreeFinish: ToolPlugin = {
  id: 'builtin.worktree.finish',
  requiresApproval: true,
  definition: {
    name: 'worktree_finish',
    description:
      '结束一个 worktree：默认只移除目录、保留分支（改动还在分支上）；' +
      'delete_branch=true 时连分支一起删（未合并会失败，这是有意的保护）。',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'worktree 名字' },
        delete_branch: { type: 'boolean', description: '是否同时删分支，默认 false' },
      },
      required: ['name'],
    },
  },
  async execute(args, ctx) {
    const name = safeWorktreeName(String(args.name ?? ''));
    if (!name) return { ok: false, content: json({ error: '名字非法' }) };

    const dir = `.toolshell/worktrees/${name}`;
    const rm = await git(ctx, `worktree remove "${dir}" --force`);
    let branch = null;
    if (args.delete_branch) {
      branch = await git(ctx, `branch -d "${name}"`);
    }
    return { ok: rm.ok, content: json({ removed: dir, remove: rm, branch }) };
  },
};

const worktreeCheckpoint: ToolPlugin = {
  id: 'builtin.worktree.checkpoint',
  requiresApproval: true,
  definition: {
    name: 'worktree_checkpoint',
    description:
      '把当前改动提交成一个检查点（git add -A + commit），方便之后回退到这一步。' +
      '做完一个可回退的阶段就存一次。',
    parameters: {
      type: 'object',
      properties: { message: { type: 'string', description: '检查点说明' } },
      required: ['message'],
    },
  },
  async execute(args, ctx) {
    const msg = String(args.message ?? '').replace(/"/g, "'").slice(0, 200);
    if (!msg.trim()) return { ok: false, content: json({ error: 'message 不能为空' }) };

    const add = await git(ctx, 'add -A');
    if (!add.ok) return { ok: false, content: json({ step: 'add', ...add }) };

    const commit = await git(ctx, `commit -m "${msg}" --no-verify`);
    return { ok: commit.ok, content: json({ message: msg, commit }) };
  },
};

const worktreeListCheckpoints: ToolPlugin = {
  id: 'builtin.worktree.checkpoints',
  requiresApproval: false,
  definition: {
    name: 'worktree_list_checkpoints',
    description: '列出最近的提交（即检查点），带短哈希与说明。',
    parameters: {
      type: 'object',
      properties: { limit: { type: 'number', description: '条数，默认 20' } },
    },
  },
  async execute(args, ctx) {
    const n = Math.max(1, Math.min(100, Number(args.limit ?? 20)));
    const r = await git(ctx, `log --oneline -n ${n}`);
    return { ok: r.ok, content: json({ ...r }) };
  },
};

const worktreeRevert: ToolPlugin = {
  id: 'builtin.worktree.revert',
  requiresApproval: true,
  definition: {
    name: 'worktree_revert',
    description:
      '回退到某个检查点。默认用 git revert（生成一次反向提交，历史保留、可再撤回）；' +
      'hard=true 时改走 reset --hard（丢弃之后的所有改动，不可恢复）。',
    parameters: {
      type: 'object',
      properties: {
        ref: { type: 'string', description: '提交哈希或分支名' },
        hard: { type: 'boolean', description: '是否用 reset --hard，默认 false' },
      },
      required: ['ref'],
    },
  },
  async execute(args, ctx) {
    const ref = String(args.ref ?? '').trim();
    if (!ref || /[\s;|&]/.test(ref)) {
      return { ok: false, content: json({ error: 'ref 非法' }) };
    }
    const cmd = args.hard ? `reset --hard ${ref}` : `revert --no-edit ${ref}`;
    const r = await git(ctx, cmd);
    return { ok: r.ok, content: json({ ref, mode: args.hard ? 'hard' : 'revert', ...r }) };
  },
};

const worktreeDiff: ToolPlugin = {
  id: 'builtin.worktree.diff',
  requiresApproval: false,
  definition: {
    name: 'worktree_diff',
    description: '查看当前改动概况：分支、待提交状态、已暂存/未暂存的统计。',
    parameters: { type: 'object', properties: {} },
  },
  async execute(_args, ctx) {
    const branch = await git(ctx, 'rev-parse --abbrev-ref HEAD');
    const status = await git(ctx, 'status --porcelain');
    const stat = await git(ctx, 'diff --stat HEAD');
    return {
      ok: branch.ok,
      content: json({
        branch: branch.stdout.trim(),
        changed: status.stdout.trim(),
        stat: stat.stdout.trim(),
        isRepo: branch.ok,
      }),
    };
  },
};

/**
 * 在线访客专用注册表：**只有文件类工具**。
 *
 * 宿主用的 createBuiltinRegistry 里含 shell_exec / run_python / run_js，
 * 远程浏览器一个请求就能在宿主上跑任意命令。访客绝不能拿到那套。
 *
 * 文件工具本身受 fs_ops::resolve 约束：工作区根目录之外的路径一律拒绝，
 * 所以配合「每访客一个沙盒目录」，模型就算硬塞绝对路径也读不到宿主文件。
 *
 * readonly 为真时连写入和删除都不注册。
 */
export function createOnlineRegistry(
  readonly: boolean,
  allowSkills = false,
): ToolRegistry {
  const r = new ToolRegistry();
  const safe: ToolPlugin[] = [listDir, readFile, searchFiles];
  if (!readonly) {
    safe.push(writeFile, deletePath);
  }
  // 技能 = 用户自己写的说明文档，读它没有执行风险；但仍然只在开启时给
  if (allowSkills) {
    safe.push(skillList, skillLoad, skillUnload, readSkill);
  }
  r.registerAll(safe);
  return r;
}

export function createBuiltinRegistry(): ToolRegistry {
  const r = new ToolRegistry();
  r.registerAll([
    readFile,
    writeFile,
    deletePath,
    listDir,
    searchFiles,
    runCompact,
    shellExec,
    shellBackground,
    runPython,
    runJs,
    runParallel,
    systemProbe,
    systemEnv,
    skillList,
    skillLoad,
    skillUnload,
    installSkill,
    scheduleLoad,
    scheduleAddTask,
    scheduleUpdate,
    scheduleComplete,
    scheduleDelete,
    scheduleReview,
    scheduleArchive,
    worktreeStart,
    worktreeList,
    worktreeFinish,
    worktreeCheckpoint,
    worktreeListCheckpoints,
    worktreeRevert,
    worktreeDiff,
    jobOutput,
    jobKill,
    jobInfo,
    readSkill,
    // 自测：看自己写出来的程序长什么样（窗口 / 截屏 / 进程 / 日志尾巴）
    ...createDebugTools(),
    // 手机自测（Android）：adb_devices / adb_screenshot / adb_tap / adb_logcat …
    ...createAdbTools(),
  ]);
  return r;
}

export { WRITE_TOOLS };
