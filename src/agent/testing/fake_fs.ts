/**
 * 测试用的文件系统替身：实现与 Rust 端同名命令的语义，
 * 但底层用 Node 的 fs，从而可以在 vitest 里跑完整的 Agent 工具闭环。
 *
 * 为什么需要它：真实工具调用要经过 Tauri IPC，而 `@tauri-apps/api`
 * 依赖浏览器全局 window，在 Node 下直接抛 "window is not defined"。
 * 有了这个替身，「模型 → 工具 → 文件系统 → 回灌模型」整条链路
 * 都能在测试里真实跑通，不必启动桌面应用。
 *
 * 注意：这里只模拟 **契约**，不模拟 Rust 的实现细节。
 * 路径穿越防护、二进制探测这些仍由 Rust 侧的 56 个测试覆盖。
 */
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, relative, resolve, isAbsolute } from 'node:path';

const HEAD_LIMIT = 16_000;
const TAIL_LIMIT = 24_000;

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

/** 与 Rust 侧一致的路径解析：只允许工作区内 */
function safeJoin(workspace: string, p: string): string {
  const root = resolve(workspace);
  const target = isAbsolute(p) ? resolve(p) : resolve(root, p);
  const rel = relative(root, target);
  if (rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error(`路径越界：${p}`);
  }
  return target;
}

export const fakeFsApi = {
  fsRead(workspace: string, path: string, startLine?: number, endLine?: number) {
    const full = safeJoin(workspace, path);
    if (!existsSync(full)) throw new Error(`文件不存在：${path}`);
    const raw = readFileSync(full, 'utf-8');
    const lines = raw.split('\n');

    // 指定行范围：按行切片
    if (startLine != null || endLine != null) {
      const from = Math.max(1, startLine ?? 1);
      const to = Math.min(lines.length, endLine ?? lines.length);
      const slice = lines.slice(from - 1, to).join('\n');
      return {
        content: slice,
        total_lines: lines.length,
        size: raw.length,
        truncated: false,
      };
    }

    // 全量：超长时保留头尾
    if (raw.length <= HEAD_LIMIT + TAIL_LIMIT) {
      return { content: raw, total_lines: lines.length, size: raw.length, truncated: false };
    }
    const content =
      raw.slice(0, HEAD_LIMIT) +
      `\n\n…[中间省略 ${raw.length - HEAD_LIMIT - TAIL_LIMIT} 字节]…\n\n` +
      raw.slice(-TAIL_LIMIT);
    return { content, total_lines: lines.length, size: raw.length, truncated: true };
  },

  fsWrite(workspace: string, path: string, content: string, mode?: string) {
    const full = safeJoin(workspace, path);
    const exists = existsSync(full);

    if (mode === 'create' && exists) throw new Error(`文件已存在：${path}`);
    if (mode === 'append' && exists) {
      const prev = readFileSync(full, 'utf-8');
      writeFileSync(full, prev + content, 'utf-8');
    } else {
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, content, 'utf-8');
    }
    return statSync(full).size;
  },

  fsDelete(workspace: string, path: string) {
    const full = safeJoin(workspace, path);
    if (!existsSync(full)) throw new Error(`路径不存在：${path}`);
    rmSync(full, { recursive: true, force: true });
    return true;
  },

  fsList(workspace: string, path: string): FsEntry[] {
    const full = path === '.' || path === '' ? safeJoin(workspace, '.') : safeJoin(workspace, path);
    if (!existsSync(full)) throw new Error(`目录不存在：${path}`);
    return readdirSync(full)
      .filter((n) => n !== '.toolshell' && n !== 'node_modules')
      .map((n) => {
        const child = join(full, n);
        const st = statSync(child);
        return {
          name: n,
          path: relative(resolve(workspace), child).replace(/\\/g, '/'),
          is_dir: st.isDirectory(),
          size: st.isDirectory() ? 0 : st.size,
        };
      });
  },

  fsSearch(workspace: string, pattern: string, glob?: string, maxResults?: number): SearchHit[] {
    const root = resolve(workspace);
    const limit = maxResults ?? 80;
    const alternatives = pattern.split('|').map((s) => s.trim()).filter(Boolean);
    const re = new RegExp(alternatives.map((a) => a.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'i');
    const hits: SearchHit[] = [];

    const walk = (dir: string) => {
      if (hits.length >= limit) return;
      for (const name of readdirSync(dir)) {
        if (name === '.toolshell' || name === 'node_modules' || name === '.git') continue;
        const full = join(dir, name);
        const st = statSync(full);
        if (st.isDirectory()) {
          walk(full);
          continue;
        }
        if (glob && !name.endsWith(glob.replace(/^\*/, ''))) continue;
        if (st.size > 2_000_000) continue;
        let text: string;
        try {
          text = readFileSync(full, 'utf-8');
        } catch {
          continue;
        }
        text.split('\n').forEach((line, i) => {
          if (hits.length < limit && re.test(line)) {
            hits.push({
              path: relative(root, full).replace(/\\/g, '/'),
              line: i + 1,
              text: line.slice(0, 300),
            });
          }
        });
      }
    };

    walk(root);
    return hits;
  },

  /** 技能在测试里不需要 */
  listSkills() {
    return [];
  },

  readSkill() {
    throw new Error('测试环境不支持技能读取');
  },

  /** 进程类工具在测试里禁用，返回明确错误而不是崩溃 */
  async exec() {
    return { ok: false, error: '测试环境不执行 shell 命令', stdout: '', stderr: '' };
  },
  async execBackground() {
    throw new Error('测试环境不支持后台进程');
  },
  async jobOutput() {
    throw new Error('测试环境不支持后台进程');
  },
  async jobKill() {
    throw new Error('测试环境不支持后台进程');
  },
};

export { basename };
