/**
 * Tauri IPC 封装。
 *
 * 所有 Rust 命令都返回 `{ ok, data, error }` 这套信封，
 * 这里统一拆封：成功返回 data，失败抛 Error。
 * 这样上层业务代码不需要关心信封，用 try/catch 即可。
 */
import { invoke } from '@tauri-apps/api/core';
import { t as i18nT } from '@/core/i18n';
import type { ToolProbe } from '@/core/types';

interface Envelope<T> {
  ok: boolean;
  data: T | null;
  error: string | null;
}

export async function call<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  const res = await invoke<Envelope<T>>(cmd, args);
  if (!res.ok || res.data === null) {
    throw new Error(res.error ?? i18nT('app.cmdEmpty', { cmd }));
  }
  return res.data;
}

/** 每次前台调用单独编号。同一轮的并行工具共享 signal，不共享进程。
 * 不提前 resolve，脚本清理必须等后端退出；Agent 调度器独立响应停止。 */
export async function callForeground<T>(
  cmd: string, args: Record<string, unknown>, signal?: AbortSignal,
): Promise<T> {
  if (!signal) return call<T>(cmd, args);
  signal.throwIfAborted();
  const jobId = crypto.randomUUID();
  const cancel = () => void call('foreground_cancel', { jobId }).catch(() => undefined);
  signal.addEventListener('abort', cancel, { once: true });
  try {
    const result = await call<T>(cmd, { ...args, jobId });
    signal.throwIfAborted();
    return result;
  } finally {
    signal.removeEventListener('abort', cancel);
  }
}

// ───────────────────────────── 工作区 ─────────────────────────────

export interface WorkspaceRecord {
  id: string;
  name: string;
  path: string;
  created_at: string;
  last_opened_at: string;
}

export const api = {
  listWorkspaces: () => call<WorkspaceRecord[]>('list_workspaces'),
  importWorkspace: (path: string, name?: string) =>
    call<WorkspaceRecord>('import_workspace', { path, name: name ?? null }),
  renameWorkspace: (id: string, name: string) =>
    call<boolean>('rename_workspace', { id, name }),
  removeWorkspace: (id: string) => call<boolean>('remove_workspace', { id }),

  // ───────────────────────────── 技能 ─────────────────────────────

  listSkills: (workspace: string) =>
    call<SkillLink[]>('list_skills', { workspace }),
  linkSkill: (workspace: string, target: string) =>
    call<SkillLink>('link_skill', { workspace, target }),
  unlinkSkill: (workspace: string, name: string) =>
    call<boolean>('unlink_skill', { workspace, name }),
  /** 把 HTML 写成临时文件，返回绝对路径（供 iframe 以 asset 协议加载） */  importSkillZip: (workspace: string, zipPath: string) =>
    call<string[]>('skill_import_zip', { workspace, zipPath }),
  /** 可用的 Live2D 模型（扫描数据根 live2d/） */
  listLive2dModels: () => call<Live2dModel[]>('list_live2d_models'),

  /** 用户导入的全局技能（和内置技能同级，默认不启用） */
  listUserSkills: () => call<SkillLink[]>('list_user_skills'),
  readUserSkillBody: (name: string) =>
    call<string>('read_user_skill_body', { name }),
  /** 删除用户导入的全局技能（数据目录 skills/<name> 整个删掉） */
  removeUserSkill: (name: string) => call<boolean>('remove_user_skill', { name }),
  importSkillZipGlobal: (dataRoot: string, zipPath: string) =>
    call<string[]>('skill_import_zip_global', { dataRoot, zipPath }),
  importSkillZipB64: (dataRoot: string, fileName: string, data: string) =>
    call<string[]>('skill_import_zip_b64', { dataRoot, fileName, data }),

  /** 随软件分发的内置技能（不可删除，开则全局生效） */
  listBuiltinSkills: () => call<SkillLink[]>('list_builtin_skills'),
  readBuiltinSkillBody: (name: string) =>
    call<string>('read_builtin_skill_body', { name }),
  readSkillBody: (workspace: string, name: string) =>
    call<string>('read_skill_body', { workspace, name }),

  // ───────────────────────────── 文件 ─────────────────────────────

  /** 读绝对路径（导入知识库等场景，路径来自系统文件框） */
  /** 一键检测外部工具链（force=true 跳过缓存） */
  detectToolchain: (force = false) =>
    call<ToolProbe[]>('detect_toolchain', { force }),

  /** 导入字体（复制到数据目录） */
  importFont: (path: string) =>
    call<{ name: string; path: string; size: number }>('import_font', { path }),

  /** 列出已导入的字体 */
  listFonts: () =>
    call<Array<{ name: string; path: string; size: number }>>('list_fonts'),
  listSystemFonts: () => call<string[]>(`list_system_fonts`),

  /** 删除已导入的字体 */
  deleteFont: (name: string) => call<boolean>('delete_font', { name }),

  /** 只取文件大小，不读内容（附件列表用） */
  fileStat: (path: string) => call<{ size: number; is_file: boolean }>('fs_stat', { path }),

  readAbsolute: (path: string, maxBytes?: number) =>
    call<string>('fs_read_absolute', { path, maxBytes: maxBytes ?? null }),

  /** 抽取任意文档的纯文本：纯文本直读，docx/xlsx 转 markdown，pdf 走 pdftotext */
  extractDocumentText: (path: string) =>
    call<string>('extract_document_text', { path, pandocPath: null }),

  fsRead: (workspace: string, path: string, startLine?: number, endLine?: number) =>
    call<{ content: string; total_lines: number; size: number; truncated: boolean }>(
      'fs_read',
      { workspace, path, startLine: startLine ?? null, endLine: endLine ?? null },
    ),
  fsWrite: (workspace: string, path: string, content: string, mode?: string) =>
    call<number>('fs_write', { workspace, path, content, mode: mode ?? null }),
  fsDelete: (workspace: string, path: string) =>
    call<boolean>('fs_delete', { workspace, path }),
  fsList: (workspace: string, path: string) =>
    call<FsEntry[]>('fs_list', { workspace, path }),
  /** 用系统默认程序打开一个文件/目录（本地图片右键就用它） */
  openPathExternal: (path: string) => call<boolean>('open_path_external', { path }),

  /** 把一段 HTML 写到固定的 preview 目录，返回可打开的路径 */
  writePreviewHtml: (html: string) => call<string>('write_preview_html', { html }),

  /** 当前已连上的 MCP 服务器 id */
  mcpConnectedIds: () => call<string[]>('mcp_connected_ids'),
  /** 连接一个 MCP 服务器（stdio/sse/http 都由 Rust 处理） */
  mcpConnect: (config: Record<string, unknown>) =>
    call<{ tools: unknown[]; server_info: unknown }>('mcp_connect', { config }),

  /** 用随包的 ripgrep 搜索（比纯 Rust 实现快，支持正则与上下文） */
  rgSearch: (
    workspace: string,
    pattern: string,
    opts?: {
      path?: string;
      glob?: string;
      maxResults?: number;
      caseInsensitive?: boolean;
      fixedStrings?: boolean;
      context?: number;
    },
    signal?: AbortSignal,
  ) =>
    callForeground<{
      engine: string; hits: { path: string; line: number; text: string }[]; count: number;
      context_lines: { path: string; line: number; text: string }[];
      truncated: boolean; exit_code: number; status: 'success' | 'no_match' | 'partial' | 'truncated';
      stderr: string;
    }>(
      'rg_search',
      {
        workspace,
        pattern,
        path: opts?.path,
        glob: opts?.glob,
        maxResults: opts?.maxResults,
        caseInsensitive: opts?.caseInsensitive,
        fixedStrings: opts?.fixedStrings,
        context: opts?.context,
      }, signal,
    ),

  /** 用随包的 rtk 跑命令（输出已经过 token 压缩） */
  rtkRun: (workspace: string, command: string, timeoutMs?: number, signal?: AbortSignal) =>
    callForeground<{ stdout: string; stderr: string; exit_code: number; timed_out: boolean; duration_ms: number }>(
      'rtk_run',
      { workspace, command, timeoutMs }, signal,
    ),

  /** 内置可执行文件清单（rg / rtk / qdrant 的绝对路径） */  fsSearch: (workspace: string, pattern: string, glob?: string, maxResults?: number) =>
    call<SearchHit[]>('fs_search', {
      workspace,
      pattern,
      glob: glob ?? null,
      maxResults: maxResults ?? null,
    }),

  // ───────────────────────────── 进程 ─────────────────────────────

  exec: (workspace: string, command: string, timeoutMs?: number, signal?: AbortSignal) =>
    callForeground<{
      stdout: string;
      stderr: string;
      exit_code: number;
      timed_out: boolean;
      duration_ms: number;
      /** 主进程退了，但后台子进程（adb server 这类）还占着输出管道 → 已不再等 EOF */
      output_still_open?: boolean;
    }>('shell_exec', { workspace, command, timeoutMs: timeoutMs ?? null }, signal),
  execBackground: (workspace: string, command: string) =>
    call<string>('shell_exec_background', { workspace, command }),
  jobOutput: (id: string, tailBytes?: number) =>
    call<string>('shell_job_output', { id, tailBytes: tailBytes ?? null }),
  jobKill: (id: string) => call<boolean>('shell_job_kill', { id }),
  jobInfo: (id: string) =>
    call<{
      id: string;
      pid: number;
      alive: boolean;
      exit_code: number | null;
      log_path: string;
    }>('shell_job_info', { id }),
  appPid: () => call<number>('app_pid'),
  /** Android 环境：SDK/JDK 路径、adb 位置、装了哪些 platform / build-tools */
  androidEnv: () =>
    call<{
      android_home: string;
      java_home: string;
      adb: string;
      platforms: string[];
      build_tools: string[];
    }>('android_env'),
  storeRead: (key: string) => call<string>('store_read', { key }),
  storeWrite: (key: string, value: string) => call<boolean>('store_write', { key, value }),
  getRootDir: () => call<string>('get_root_dir'),};

export interface Live2dModel {
  dir: string;
  manifest: string;
  name: string;
}

export interface SkillLink {
  name: string;
  link_path: string;
  target_path: string;
  valid: boolean;
  /** SKILL.md frontmatter 里的描述 */
  description: string;
  /** 正文长度 */
  body_chars: number;
}

export interface FsEntry {
  name: string;
  path: string;
  is_dir: boolean;
  size: number;
}

export interface SearchHit {
  path: string;
  line: number;
  text: string;
}
