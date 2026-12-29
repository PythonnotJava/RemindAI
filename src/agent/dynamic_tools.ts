// 记忆 / 知识库 / 搜索 / MCP 四类工具的注册工厂。
//
// 这些工具与 fs/shell 不同：它们需要外部配置（embedding 配置、搜索服务商、
// MCP 连接状态）。所以不放进 createBuiltinRegistry，而是单独一个工厂，
// 由 ChatPage 在每次 run 时按当前配置动态装配。
//
// 插件契约不变：返回的仍然是 ToolPlugin，注册进同一个 ToolRegistry。

import type { ToolPlugin } from '@/core/types';
import { api } from '@/ui/api';
import type { EmbeddingConfig } from '@/memory/embedding';
import {
  addMemory,
  countMemories,
  recallMemory,
  searchKb,
} from '@/memory/memory_api';
import {
  formatSearchResponse,
  isSearchReady,
  search,
  type SearchConfig,
} from '@/search/service';
import type { McpToolDef } from '@/mcp/client';
import type { ResourceLedger } from '@/agent/resources';
import { dbg } from '@/core/debug';
import { log } from '@/core/log';

const json = (v: unknown) => JSON.stringify(v);

export interface MemoryToolDeps {
  /** 记忆作用域（按工作区隔离） */
  scope: string;
  embedding: EmbeddingConfig | null;
  /** 是否启用长期记忆存储 */
  storeEnabled: boolean;
  /** 是否启用自动召回（这里控制 memory_recall 工具的可用性） */
  recallEnabled: boolean;
  /** 记忆配额（MB），0 = 不限 */
  quotaMB?: number;
  /**
   * 触发本轮对话的用户提问。存进 metadata 用于「来源回溯」——
   * 用户看到一条记忆时，应该能知道它是哪句话导致的。
   */
  sourceQuestion?: string;
}

export interface KbToolDeps {
  /** 当前会话选中的知识库 */
  kbIds: string[];
  embedding: EmbeddingConfig | null;
}

export interface SearchToolDeps {
  config: SearchConfig;
  /** 设置里的「返回条目数」 */
  count?: number;
}

/** 记忆写入工具 */
export function createMemoryStoreTool(deps: MemoryToolDeps): ToolPlugin {
  return {
    id: 'builtin.memory.store',
    requiresApproval: false,
    definition: {
      name: 'memory_store',
      description: [
        '把值得长期记住的信息写入记忆库。',
        '适合存：用户的长期偏好、项目约定、重要决策、反复出现的背景信息。',
        '不适合存：一次性的临时状态、能从代码里直接读到的内容。',
        '',
        '重要：如果这条信息推翻了某条已有记忆（同一件事换了结论，比如',
        '「改用 npm 了」「已经搬离杭州」），必须把旧记忆的 id 填进 supersedes。',
        '只做相似度匹配抓不到这种情况，旧事实会残留在召回结果里误导后续判断。',
        '先用 memory_recall 查一下有没有相关旧记忆，拿到 id 再写。',
      ].join('\n'),
      parameters: {
        type: 'object',
        properties: {
          text: { type: 'string', description: '要记住的内容，一句话说清' },
          kind: {
            type: 'string',
            description: '类别，如 preference / convention / decision / fact',
          },
          supersedes: {
            type: 'array',
            items: { type: 'number' },
            description: '被这条新信息推翻的旧记忆 id（来自 memory_recall 的结果）',
          },
        },
        required: ['text'],
      },
    },
    async execute(args) {
      if (!deps.storeEnabled) {
        return {
          ok: false,
          content: json({ error: 'MEMORY_DISABLED', message: '长期记忆存储未启用' }),
        };
      }
      const text = String(args.text ?? '').trim();
      if (!text) {
        return { ok: false, content: json({ error: 'INVALID_ARGS', message: 'text 不能为空' }) };
      }
      const kind = String(args.kind ?? 'fact');
      const source = (deps.sourceQuestion ?? '').trim().slice(0, 160);
      const supersedes = Array.isArray(args.supersedes)
        ? args.supersedes.map((v) => Number(v)).filter((v) => Number.isFinite(v))
        : [];
      let id: number;
      try {
        id = await addMemory(
          deps.scope,
          text,
          deps.embedding,
          { kind, ...(source ? { source } : {}) },
          supersedes,
          deps.quotaMB ?? 2048,
        );
      } catch (e) {
        // 写失败必须留痕：否则只有模型知道，日志里一片空白
        const msg = e instanceof Error ? e.message : String(e);
        log('error', 'memory', `写入失败：${msg}（内容「${text.slice(0, 40)}」）`);
        return { ok: false, content: json({ error: 'STORE_FAILED', message: msg }) };
      }
      const total = await countMemories(deps.scope);
      return { ok: true, content: json({ stored: true, id, total }) };
    },
  };
}

/** 记忆召回工具 */
export function createMemoryRecallTool(deps: MemoryToolDeps): ToolPlugin {
  return {
    id: 'builtin.memory.recall',
    requiresApproval: false,
    definition: {
      name: 'memory_recall',
      description: '检索长期记忆。当你需要确认用户偏好或之前达成的约定时调用。',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '检索关键词或问题' },
          top_k: { type: 'number', description: '返回条数，默认 5' },
        },
        required: ['query'],
      },
    },
    async execute(args) {
      if (!deps.recallEnabled) {
        return {
          ok: false,
          content: json({ error: 'MEMORY_DISABLED', message: '长期记忆召回未启用' }),
        };
      }
      const query = String(args.query ?? '');
      const k = typeof args.top_k === 'number' ? args.top_k : 5;
      const hits = await recallMemory(deps.scope, query, deps.embedding, k);

      if (hits.length === 0) {
        return { ok: true, content: json({ memories: [] }) };
      }
      return {
        ok: true,
        content: json({
          memories: hits.map((h) => ({
            id: h.id,
            text: h.text,
            score: Number(h.score.toFixed(3)),
            source: h.source ?? 'semantic',
            created_at: h.created_at,
          })),
        }),
      };
    },
  };
}

/**
 * 上下文资源账本工具。
 *
 * 为什么模型需要它：技能正文和工具输出进了历史就一直占窗口，而模型自己
 * 看不到"我占了多少"。这两个工具让它能自查、自清：
 *   resource_status  —— 现在持有哪些重型内容、各多大、多久没用了
 *   resource_release —— 释放（墓碑化）某个资源，需要时还能重新读
 */
export interface ResourceToolDeps {
  ledger: ResourceLedger;
  /** 当前轮次，用来算「闲置几轮」 */
  turn?: () => number;
}

export function createResourceStatusTool(deps: ResourceToolDeps): ToolPlugin {
  return {
    id: 'builtin.resource.status',
    requiresApproval: false,
    definition: {
      name: 'resource_status',
      description: [
        '查看当前上下文里还占着哪些重型内容（技能正文、大工具输出），以及各自多大、多久没用。',
        '上下文吃紧、或者想清一下再继续时用；平时不必查。',
      ].join('\n'),
      parameters: { type: 'object', properties: {} },
    },
    async execute() {
      const turn = deps.turn?.() ?? 0;
      const live = deps.ledger.snapshot().filter((e) => e.state === 'loaded');
      return {
        ok: true,
        content: json({
          total_tokens: deps.ledger.loadedTokens(),
          items: live.map((e) => ({
            name: e.label,
            kind: e.kind === 'skill-body' ? '技能正文' : '工具输出',
            tokens: e.tokens,
            chars: e.chars,
            idle_turns: Math.max(0, turn - e.lastUsedTurn),
            pinned: e.pinned,
          })),
        }),
      };
    },
  };
}

export function createResourceReleaseTool(deps: ResourceToolDeps): ToolPlugin {
  return {
    id: 'builtin.resource.release',
    requiresApproval: false,
    definition: {
      name: 'resource_release',
      description: [
        '释放上下文里的重型内容（技能正文 / 大工具输出），从下一步起生效。',
        '释放只是把内容换成一句占位（写明原来多大、怎么重新取），不影响你已经得出的结论。',
        '也可以传 pin=true 把某个资源固定住，让它不被自动淘汰。',
      ].join('\n'),
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: '要释放的资源名（技能名或工具名）' },
          pin: { type: 'boolean', description: 'true = 固定住不许淘汰；false/省略 = 释放' },
        },
        required: ['name'],
      },
    },
    async execute(args) {
      const name = String(args.name ?? '').trim();
      if (!name) {
        return { ok: false, content: json({ error: 'BAD_ARGS', message: '缺少 name' }) };
      }
      if (args.pin === true) {
        const n = deps.ledger.pin(name);
        return {
          ok: n > 0,
          content: json({ pinned: n, name, note: n > 0 ? '已固定，不会被自动淘汰' : '没有这个名字的资源' }),
        };
      }
      const ids = deps.ledger.requestRelease(name);
      return {
        ok: ids.length > 0,
        content: json({
          released: ids.length,
          name,
          note:
            ids.length > 0
              ? '从下一步起释放；需要时重新读取即可。'
              : '没有匹配的资源（可能已经释放过，或者名字不对）',
        }),
      };
    },
  };
}

/**
 * 环境嗅探工具。
 *
 * 模型在动手前应该知道「这台机器上到底有什么能用」——否则它会写一段
 * `pandoc ...` 然后失败，或者明明装了 typst 却去手搓 PDF。系统提示词里
 * 已经放了一份摘要（省 token），这个工具用于查完整信息（路径、全部候选）。
 */
export function createEnvProbeTool(): ToolPlugin {
  return {
    id: 'builtin.env.probe',
    requiresApproval: false,
    definition: {
      name: 'env_probe',
      description: [
        '查询本机可用的命令行工具及其版本、路径（git / node / python / pandoc / ffmpeg / ImageMagick / curl 等 24 项，含 adb / java / javac / gradle / kotlinc 这 5 项移动端工具链）。',
        '想用某个外部命令前先调它确认，不要靠猜；也可以用它判断「出 PDF 该用 typst 还是 xelatex」。',
      ].join('\n'),
      parameters: {
        type: 'object',
        properties: {
          include_missing: {
            type: 'boolean',
            description: '同时列出没装的（默认 false，只给能用的）',
          },
          refresh: {
            type: 'boolean',
            description: '重新检测而不是用缓存，默认 false',
          },
        },
      },
    },
    async execute(args) {
      const includeMissing = args.include_missing === true;
      const refresh = args.refresh === true;
      let list: Awaited<ReturnType<typeof api.detectToolchain>> = [];
      try {
        list = await api.detectToolchain(refresh);
      } catch (e) {
        return {
          ok: false,
          content: json({
            error: 'PROBE_FAILED',
            message: e instanceof Error ? e.message : String(e),
          }),
        };
      }
      const all = Array.isArray(list) ? list : [];
      const rows = all
        .filter((p) => (includeMissing ? true : p.found))
        .map((p) => ({
          name: p.name,
          cmd: p.found ? p.command : null,
          version: p.found ? p.version : null,
          path: p.found ? p.path : null,
          use: p.purpose,
        }));
      return {
        ok: true,
        content: json({
          total: all.length,
          found: all.filter((p) => p.found).length,
          tools: rows,
        }),
      };
    },
  };
}

/** 知识库检索工具 */
export function createKbSearchTool(deps: KbToolDeps): ToolPlugin {
  return {
    id: 'builtin.kb.search',
    requiresApproval: false,
    definition: {
      name: 'kb_search',
      description: [
        '在用户选中导入的知识库中检索相关内容。',
        '当问题需要引用用户自己的文档（手册、笔记、规范）时调用。',
      ].join('\n'),
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '检索问题' },
          top_k: { type: 'number', description: '返回片段数，默认 5' },
        },
        required: ['query'],
      },
    },
    async execute(args) {
      if (deps.kbIds.length === 0) {
        return {
          ok: false,
          content: json({ error: 'NO_KB', message: '当前会话没有选中任何知识库' }),
        };
      }
      if (!deps.embedding) {
        return {
          ok: false,
          content: json({
            error: 'NO_EMBEDDING',
            message: '知识库检索需要配置嵌入模型',
          }),
        };
      }

      const query = String(args.query ?? '');
      const k = typeof args.top_k === 'number' ? args.top_k : 5;

      const all: Array<{ text: string; filename: string; score: number }> = [];
      for (const kbId of deps.kbIds) {
        try {
          const hits = await searchKb(kbId, query, deps.embedding, k);
          for (const h of hits) {
            all.push({ text: h.text, filename: h.filename, score: h.score });
          }
        } catch {
          // 单个库失败不影响其他库
        }
      }

      all.sort((a, b) => b.score - a.score);
      const top = all.slice(0, k);

      if (top.length === 0) {
        return { ok: true, content: json({ chunks: [] }) };
      }
      return {
        ok: true,
        content: json({
          chunks: top.map((c) => ({
            filename: c.filename,
            score: Number(c.score.toFixed(3)),
            text: c.text,
          })),
        }),
      };
    },
  };
}

/** Web 搜索工具 */
export function createWebSearchTool(deps: SearchToolDeps): ToolPlugin {
  return {
    id: 'builtin.web.search',
    requiresApproval: false,
    definition: {
      name: 'web_search',
      description: [
        '搜索互联网获取最新信息。',
        '当问题涉及实时性内容（新闻、版本、价格、近期事件）或你不确定的事实时调用。',
        '注意：不要用它查本机文件——那用 fs_search。',
      ].join('\n'),
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '搜索关键词' },
          max_results: { type: 'number', description: '最多返回条数，默认 5，上限 10' },
        },
        required: ['query'],
      },
    },
    async execute(args) {
      const query = String(args.query ?? '').trim();
      if (!query) {
        return { ok: false, content: json({ error: 'INVALID_ARGS', message: 'query 不能为空' }) };
      }
      const n =
        typeof args.max_results === 'number' ? args.max_results : (deps.count ?? 5);
      try {
        const res = await search(deps.config, query, Math.min(n, 10));
        return { ok: true, content: formatSearchResponse(res) };
      } catch (e) {
        return {
          ok: false,
          content: json({
            error: 'SEARCH_FAILED',
            message: e instanceof Error ? e.message : String(e),
          }),
        };
      }
    },
  };
}

// ───────────────────────────── MCP 工具 ─────────────────────────────

export interface McpConnectionSnapshot {
  serverId: string;
  serverName: string;
  tools: McpToolDef[];
  /** 调用实现：不同传输方式由调用方注入 */
  call: (toolName: string, args: Record<string, unknown>, signal?: AbortSignal) => Promise<string>;
}

/**
 * 把已连接的 MCP 工具包装成 ToolPlugin。
 *
 * 命名需要调用方先算好（buildToolNamespace），这里只负责执行。
 */
export function createMcpTools(
  connections: McpConnectionSnapshot[],
  exposedNames: Map<string, { serverId: string; toolName: string }>,
  /** 只暴露这些服务器的工具；不传表示全部 */
  serverIds?: string[],
): ToolPlugin[] {
  const out: ToolPlugin[] = [];

  for (const conn of connections) {
    if (serverIds && serverIds.length > 0 && !serverIds.includes(conn.serverId)) {
      continue;
    }
    for (const tool of conn.tools) {
      // 找到这个工具对应的暴露名
      let exposed: string | null = null;
      for (const [name, route] of exposedNames) {
        if (route.serverId === conn.serverId && route.toolName === tool.name) {
          exposed = name;
          break;
        }
      }
      if (!exposed) continue;

      const finalName = exposed;

      // 审批策略由规范里的注解驱动，而不是硬编码工具名。
      // 缺省按悲观处理：没声明只读、又没否认破坏 → 当作有破坏性。
      const ann = tool.annotations ?? {};
      const readOnly = ann.readOnlyHint === true;
      const destructive = ann.destructiveHint ?? !readOnly;

      out.push({
        id: `mcp.${conn.serverId}.${tool.name}`,
        requiresApproval: destructive && !readOnly,
        definition: {
          name: finalName,
          description:
            `[MCP · ${conn.serverName}] ` +
            `${tool.title ? `${tool.title} — ` : ''}${tool.description}`.trim(),
          parameters: (tool.input_schema as Record<string, unknown>) ?? {
            type: 'object',
            properties: {},
          },
        },
        async execute(args, ctx) {
          // MCP 调用日志：确认「模型确实决定调用」以及参数是否对
          dbg(
            'mcp',
            `→ ${conn.serverName}/${tool.name} args=${JSON.stringify(args).slice(0, 300)}`,
          );
          try {
            const text = await conn.call(tool.name, args, ctx.signal);
            dbg('mcp', `← ${conn.serverName}/${tool.name} ok ${text.length} 字符`);
            return { ok: true, content: text };
          } catch (e) {
            dbg(
              'mcp',
              `✗ ${conn.serverName}/${tool.name} 失败：${e instanceof Error ? e.message : String(e)}`,
            );
            return {
              ok: false,
              content: json({
                error: 'MCP_CALL_FAILED',
                message: e instanceof Error ? e.message : String(e),
              }),
            };
          }
        },
      });
    }
  }

  return out;
}

// ───────────────────────────── Office 工具 ─────────────────────────────

/** Office 与文档工具：读写 Word/Excel，抽取任意文档文本。 */
export function createOfficeTools(): ToolPlugin[] {
  const readWord: ToolPlugin = {
    id: 'builtin.office.word_read',
    requiresApproval: false,
    definition: {
      name: 'office_word_read',
      description: '读取 Word 文档（.docx/.doc/.odt/.rtf）并转成 Markdown。表格与标题会保留。',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '文件绝对路径' },
        },
        required: ['path'],
      },
    },
    async execute(args) {
      try {
        const out = await callOffice<{ markdown: string; chars: number }>(
          'office_word_read',
          { path: String(args.path ?? ''), pandocPath: null },
        );
        return { ok: true, content: out.markdown };
      } catch (e) {
        return { ok: false, content: json({ error: 'WORD_READ_FAILED', message: msg(e) }) };
      }
    },
  };

  const readExcel: ToolPlugin = {
    id: 'builtin.office.excel_read',
    requiresApproval: false,
    definition: {
      name: 'office_excel_read',
      description: [
        '读取 Excel（.xlsx/.xls/.ods/.csv），每个工作表转成 Markdown 表格。',
        '默认只读前 200 行 × 30 列，避免大表把上下文撑爆。',
      ].join('\n'),
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '文件绝对路径' },
          max_rows: { type: 'number', description: '最多行数，默认 200' },
          max_cols: { type: 'number', description: '最多列数，默认 30' },
        },
        required: ['path'],
      },
    },
    async execute(args) {
      try {
        const out = await callOffice<{
          sheets: Array<{ name: string; rows: number; cols: number }>;
          markdown: string;
          truncated: boolean;
        }>('office_excel_read', {
          path: String(args.path ?? ''),
          maxRows: typeof args.max_rows === 'number' ? args.max_rows : null,
          maxCols: typeof args.max_cols === 'number' ? args.max_cols : null,
        });
        const note = out.truncated ? '\n\n> 注意：表格被截断，只显示了部分内容。' : '';
        return { ok: true, content: out.markdown + note };
      } catch (e) {
        return { ok: false, content: json({ error: 'EXCEL_READ_FAILED', message: msg(e) }) };
      }
    },
  };

  // 拆成 create / edit / file 三个，而不是一个 write：
  // 「新建」和「改已有」的风险完全不同 —— 合并成一个工具时，
  // 模型很容易拿 write 覆盖掉用户已有的文档。
  // 没有任何一个工具会「静默覆盖已存在的文件」——想覆盖必须显式调 write。

  /** 文件是否已存在 */
  const exists = async (path: string): Promise<boolean> => {
    if (!path) return false;
    try {
      const st = await api.fileStat(path);
      return st.is_file;
    } catch {
      return false;
    }
  };

  const createWord: ToolPlugin = {
    id: 'builtin.office.word_create',
    requiresApproval: true,
    definition: {
      name: 'office_word_create',
      description: [
        '新建一个 Word 文档（.docx）。目标文件已存在时会失败——',
        '这是有意的：改已有文档请用 office_word_edit。',
      ].join('\n'),
      parameters: {
        type: 'object',
        properties: {
          markdown: { type: 'string', description: 'Markdown 正文' },
          out_path: { type: 'string', description: '输出文件绝对路径，以 .docx 结尾' },
        },
        required: ['markdown', 'out_path'],
      },
    },
    async execute(args) {
      const outPath = String(args.out_path ?? '');
      if (await exists(outPath)) {
        return {
          ok: false,
          content: json({
            error: 'FILE_EXISTS',
            message: `目标已存在：${outPath}。改已有文档请用 office_word_edit，确认要覆盖再用 office_word_write。`,
          }),
        };
      }
      try {
        const out = await callOffice<{ path: string; bytes: number }>('office_word_write', {
          markdown: String(args.markdown ?? ''),
          outPath,
          pandocPath: null,
        });
        return { ok: true, content: json({ created: out.path, bytes: out.bytes }) };
      } catch (e) {
        return { ok: false, content: json({ error: 'WORD_CREATE_FAILED', message: msg(e) }) };
      }
    },
  };

  const editWord: ToolPlugin = {
    id: 'builtin.office.word_edit',
    requiresApproval: true,
    definition: {
      name: 'office_word_edit',
      description: [
        '修改已有的 Word 文档。mode=append 保留原文并在末尾追加；',
        'mode=replace 用新内容替换全文（原内容会被读出后丢弃，请先确认）。',
        '文件不存在时会失败，请改用 office_word_create。',
      ].join('\n'),
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '已有文档的绝对路径' },
          markdown: { type: 'string', description: '要写入的 Markdown' },
          mode: {
            type: 'string',
            enum: ['append', 'replace'],
            description: '默认 append',
          },
        },
        required: ['path', 'markdown'],
      },
    },
    async execute(args) {
      const path = String(args.path ?? '');
      const mode = String(args.mode ?? 'append');
      if (!(await exists(path))) {
        return {
          ok: false,
          content: json({
            error: 'FILE_NOT_FOUND',
            message: `文件不存在：${path}。新建请用 office_word_create。`,
          }),
        };
      }

      try {
        const next = String(args.markdown ?? '');
        let body = next;

        if (mode === 'append') {
          // 先把原文档转成 Markdown，再拼上新内容写回去。
          // 这样「追加」不需要 Rust 侧支持增量写。
          const old = await callOffice<{ markdown: string }>('office_word_read', {
            path,
            pandocPath: null,
          });
          body = `${old.markdown}\n\n${next}`;
        }

        const out = await callOffice<{ path: string; bytes: number }>('office_word_write', {
          markdown: body,
          outPath: path,
          pandocPath: null,
        });
        return { ok: true, content: json({ edited: out.path, mode, bytes: out.bytes }) };
      } catch (e) {
        return { ok: false, content: json({ error: 'WORD_EDIT_FAILED', message: msg(e) }) };
      }
    },
  };

  const fileWord: ToolPlugin = {
    id: 'builtin.office.word_file',
    requiresApproval: false,
    definition: {
      name: 'office_word_file',
      description: '查看 Word 文档概况：是否存在、大小、字符数、首个小节标题。改之前先看一眼。',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string', description: '文件绝对路径' } },
        required: ['path'],
      },
    },
    async execute(args) {
      const path = String(args.path ?? '');
      if (!(await exists(path))) {
        return { ok: true, content: json({ path, exists: false }) };
      }
      try {
        const st = await api.fileStat(path);
        const doc = await callOffice<{ markdown: string; chars: number }>('office_word_read', {
          path,
          pandocPath: null,
        });
        const firstHeading = /^#{1,6}\s+(.+)$/m.exec(doc.markdown)?.[1] ?? '';
        return {
          ok: true,
          content: json({
            path,
            exists: true,
            bytes: st.size,
            chars: doc.chars,
            firstHeading,
          }),
        };
      } catch (e) {
        return { ok: false, content: json({ error: 'WORD_FILE_FAILED', message: msg(e) }) };
      }
    },
  };

  // 显式覆盖：名字保留 write，语义明确是「无条件写」。
  const writeWord: ToolPlugin = {
    id: 'builtin.office.word_write',
    requiresApproval: true,
    definition: {
      name: 'office_word_write',
      description:
        '无条件写 Word 文档（会覆盖同路径文件）。只有在确实要覆盖时才用，否则优先 create / edit。',
      parameters: {
        type: 'object',
        properties: {
          markdown: { type: 'string', description: 'Markdown 正文' },
          out_path: { type: 'string', description: '输出文件绝对路径，以 .docx 结尾' },
        },
        required: ['markdown', 'out_path'],
      },
    },
    async execute(args) {
      try {
        const out = await callOffice<{ path: string; bytes: number }>('office_word_write', {
          markdown: String(args.markdown ?? ''),
          outPath: String(args.out_path ?? ''),
          pandocPath: null,
        });
        return { ok: true, content: json(out) };
      } catch (e) {
        return { ok: false, content: json({ error: 'WORD_WRITE_FAILED', message: msg(e) }) };
      }
    },
  };

  const writeExcel: ToolPlugin = {
    id: 'builtin.office.excel_write',
    requiresApproval: true,
    definition: {
      name: 'office_excel_write',
      description: [
        '把二维数组写成 Excel（.xlsx）。',
        '每个工作表的第一行会被当作表头加粗。',
      ].join('\n'),
      parameters: {
        type: 'object',
        properties: {
          sheets: {
            type: 'array',
            description: '工作表列表',
            items: {
              type: 'object',
              properties: {
                name: { type: 'string', description: '工作表名' },
                rows: {
                  type: 'array',
                  description: '二维字符串数组，第一行是表头',
                  items: { type: 'array', items: { type: 'string' } },
                },
              },
              required: ['name', 'rows'],
            },
          },
          out_path: { type: 'string', description: '输出文件绝对路径，应以 .xlsx 结尾' },
        },
        required: ['sheets', 'out_path'],
      },
    },
    async execute(args) {
      const sheets = Array.isArray(args.sheets) ? args.sheets : [];
      if (sheets.length === 0) {
        return { ok: false, content: json({ error: 'INVALID_ARGS', message: 'sheets 不能为空' }) };
      }
      try {
        const out = await callOffice<{ path: string; bytes: number; sheets: number }>(
          'office_excel_write',
          { sheets, outPath: String(args.out_path ?? '') },
        );
        return { ok: true, content: json(out) };
      } catch (e) {
        return { ok: false, content: json({ error: 'EXCEL_WRITE_FAILED', message: msg(e) }) };
      }
    },
  };

  return [
    readWord,
    createWord,
    editWord,
    fileWord,
    writeWord,
    readExcel,
    writeExcel,
  ];
}

async function callOffice<T>(cmd: string, args: Record<string, unknown>): Promise<T> {
  const { invoke } = await import('@tauri-apps/api/core');
  const res = await invoke<{ ok: boolean; data: T | null; error: string | null }>(cmd, args);
  if (!res.ok) throw new Error(res.error ?? `命令 ${cmd} 失败`);
  return res.data as T;
}

function msg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}


/**
 * MCP 激活工具。
 *
 * 为什么需要它：MCP 是全局共享的，但把每台服务器的全部工具都塞进上下文
 * 既费 token 又干扰选择。所以系统提示里只放一份**紧凑目录**
 * （服务器名 + 工具名 + 一句话描述），Agent 判断本轮用得上哪台，
 * 再调这个工具把它「引入」——之后那台服务器的工具才会真正注册。
 */
export function createMcpActivateTool(
  connections: McpConnectionSnapshot[],
  onActivate: (serverId: string) => void,
  isActive: (serverId: string) => boolean,
): ToolPlugin {
  return {
    id: 'mcp.activate',
    requiresApproval: false,
    definition: {
      name: 'mcp_activate',
      description:
        '把某个 MCP 服务器引入本轮对话。调用后该服务器的工具才会出现在你的工具列表里。' +
        '只在确实需要用它提供的工具时调用；不确定就先不调用。',
      parameters: {
        type: 'object',
        properties: {
          server: {
            type: 'string',
            description: `服务器名或 id。可用：${connections.map((c) => c.serverName).join('、') || '（无）'}`,
          },
          reason: { type: 'string', description: '为什么本轮需要它（一句话）' },
        },
        required: ['server'],
      },
    },
    async execute(args) {
      const want = String(args.server ?? '').trim();
      const hit =
        connections.find((c) => c.serverId === want) ??
        connections.find((c) => c.serverName === want) ??
        connections.find((c) =>
          c.serverName.toLowerCase().includes(want.toLowerCase()),
        );

      if (!hit) {
        return {
          ok: false,
          content: json({
            error: 'MCP_SERVER_NOT_FOUND',
            message: `没有叫「${want}」的服务器`,
            available: connections.map((c) => c.serverName),
          }),
        };
      }

      const already = isActive(hit.serverId);
      onActivate(hit.serverId);
      dbg('mcp', `激活 ${hit.serverName}（${already ? '原本已启用' : '新引入'}）`);

      return {
        ok: true,
        content: json({
          server: hit.serverName,
          activated: true,
          tools: hit.tools.map((t) => ({
            name: t.name,
            description: (t.description ?? '').slice(0, 120),
          })),
          note: '这些工具从下一步起可用。',
        }),
      };
    },
  };
}

// ───────────────────────────── 装配 ─────────────────────────────

export interface DynamicToolDeps {
  /** 是否启用 Office 工具（始终启用，留作将来按需开关） */
  office?: boolean;
  memory?: MemoryToolDeps;
  kb?: KbToolDeps;
  search?: SearchToolDeps;
  /** 资源账本（有它才注册 resource_status / resource_release） */
  ledger?: ResourceLedger;
  /** 当前轮次取值器 */
  turn?: () => number;
  mcp?: {
    connections: McpConnectionSnapshot[];
    exposedNames: Map<string, { serverId: string; toolName: string }>;
    /**
     * 可选：只暴露这些服务器上的工具。
     * API 服务的客户端可能只被授权用其中几台，不能给它全量工具。
     */
    serverIds?: string[];
  };
}

/**
 * 按当前配置装配动态工具，返回本次 run 应该注册的工具列表。
 *
 * 未配置的能力不会出现——避免模型看到一个必然会失败的工具。
 */
export function buildDynamicTools(deps: DynamicToolDeps): ToolPlugin[] {
  const out: ToolPlugin[] = [];

  if (deps.memory?.storeEnabled) {
    out.push(createMemoryStoreTool(deps.memory));
  }
  if (deps.memory?.recallEnabled) {
    out.push(createMemoryRecallTool(deps.memory));
  }
  if (deps.kb && deps.kb.kbIds.length > 0) {
    out.push(createKbSearchTool(deps.kb));
  }
  // 只有真的能搜才给这个工具：没填 key 时注册出去，模型一调就 401，
  // 和本文件开头「未配置的能力不出现」的原则冲突。
  if (deps.search && isSearchReady(deps.search.config)) {
    out.push(createWebSearchTool(deps.search));
  }
  if (deps.office !== false) {
    out.push(...createOfficeTools());
  }
  // 环境嗅探：让模型知道这台机器能直接用什么外部程序
  out.push(createEnvProbeTool());
  // 上下文账本：让模型能自查、自清重型内容
  if (deps.ledger) {
    out.push(createResourceStatusTool({ ledger: deps.ledger, turn: deps.turn }));
    out.push(createResourceReleaseTool({ ledger: deps.ledger, turn: deps.turn }));
  }
  if (deps.mcp && deps.mcp.connections.length > 0) {
    const allow = deps.mcp.serverIds;
    const conns =
      allow && allow.length > 0
        ? deps.mcp.connections.filter((c) => allow.includes(c.serverId))
        : deps.mcp.connections;
    if (conns.length > 0) {
      out.push(...createMcpTools(conns, deps.mcp.exposedNames));
    }
  }

  return out;
}

/** 把动态工具注册进 registry，返回注册后的工具名集合 */
