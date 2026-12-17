import { afterAll, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// 必须在 import 工具模块之前替换 api，
// 否则 tools.ts 会拿到真实的 Tauri api（在 Node 下访问 window 会抛错）。
vi.mock('@/ui/api', async () => {
  const { fakeFsApi } = await import('./testing/fake_fs');
  return { api: fakeFsApi };
});

const { runAgent } = await import('./loop');
const { createBuiltinRegistry } = await import('./tools');

import type { AgentEvent } from '@/core/types';
import type { WireMessage } from '@/llm/types';

/**
 * Agent 工具循环的真实联调（默认跳过）。
 *
 * 覆盖「真模型 + 真文件系统 + 真工具注册表」的完整闭环：
 * 模型决定调工具 → 工具真读文件 → 结果回灌 → 模型基于真实内容作答。
 *
 * 为什么这一步不能只靠单测：单测证明「解析逻辑对」，
 * 证明不了「模型真的会按我们给的 schema 调工具、并把结果用起来」。
 *
 * 运行：
 *   LIVE_BASE_URL=... LIVE_API_KEY=... LIVE_MODEL=... \
 *     npx vitest run src/agent/live_agent.test.ts
 */
const BASE = process.env.LIVE_BASE_URL;
const KEY = process.env.LIVE_API_KEY;
const MODEL = process.env.LIVE_MODEL ?? 'deepseek-v4.1-flash';

const maybe = BASE && KEY ? describe : describe.skip;

const dirs: string[] = [];

function makeWorkspace(): string {
  const dir = mkdtempSync(join(tmpdir(), 'remindai-live-'));
  dirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {
      // 清理失败不影响结论
    }
  }
});

interface RunResult {
  events: AgentEvent[];
  text: string;
  tools: string[];
}

async function run(
  workspace: string,
  prompt: string,
  maxTurns = 8,
  timeoutMs = 180_000,
): Promise<RunResult> {
  const registry = createBuiltinRegistry();
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  const events: AgentEvent[] = [];
  const messages: WireMessage[] = [
    {
      role: 'system',
      content:
        '你是一个编程助手，可以使用工具读写工作区文件。回答简洁，不要罗列工具调用过程。',
    },
    { role: 'user', content: prompt },
  ];

  try {
    for await (const ev of runAgent(
      {
        protocol: 'openai',
        baseUrl: BASE!,
        apiKey: KEY!,
        modelId: MODEL,
        maxOutputTokens: 2048,
        systemPrompt: '你是一个编程助手。',
        tools: registry.definitions(),
        contextWindow: 1_000_000,
        executeTool: async (name, args, signal) => {
          const r = await registry.execute(name, args, {
            workspacePath: workspace,
            sessionId: 'live-test',
            signal,
          });
          return { ok: r.ok, content: r.content };
        },
        budget: { maxTurns, maxToolCalls: 20 },
      },
      messages,
      { signal: ac.signal, autoExtend: false },
    )) {
      events.push(ev);
    }
  } finally {
    clearTimeout(timer);
  }

  const text = events
    .filter((e) => e.type === 'token')
    .map((e) => (e as { text: string }).text)
    .join('');
  const tools = events
    .filter((e) => e.type === 'tool_start')
    .map((e) => (e as { name: string }).name);

  return { events, text, tools };
}

maybe('Agent 工具循环联调', () => {
  it('调用 fs_read 读取真实文件并基于内容作答', async () => {
    const ws = makeWorkspace();
    writeFileSync(join(ws, 'secret.txt'), '代号是「蓝鲸七号」。', 'utf-8');

    const { text, tools, events } = await run(
      ws,
      '读取 secret.txt，告诉我里面的代号。只回答代号本身。',
    );

    expect(tools).toContain('fs_read');
    expect(events.some((e) => e.type === 'tool_result')).toBe(true);
    const results = events.filter((e) => e.type === 'tool_result') as Array<{
      ok: boolean;
      result: string;
    }>;
    expect(results.every((r) => r.ok), `工具应成功：${JSON.stringify(results)}`).toBe(true);
    expect(text).toContain('蓝鲸七号');
  }, 200_000);

  it('调用 fs_list 列出目录内容', async () => {
    const ws = makeWorkspace();
    writeFileSync(join(ws, 'alpha.md'), '# A', 'utf-8');
    writeFileSync(join(ws, 'beta.md'), '# B', 'utf-8');
    mkdirSync(join(ws, 'sub'));

    const { text, tools } = await run(
      ws,
      '列出当前工作区根目录有哪些文件，只列文件名。',
    );

    expect(tools.length).toBeGreaterThan(0);
    expect(text).toMatch(/alpha\.md/);
    expect(text).toMatch(/beta\.md/);
  }, 200_000);

  it('写文件后磁盘上真的存在该文件', async () => {
    const ws = makeWorkspace();

    const { tools, events } = await run(
      ws,
      '在工作区新建 note.txt，内容写「测试通过」。完成后直接说完成。',
      10,
    );

    expect(tools).toContain('fs_write');
    const results = events.filter((e) => e.type === 'tool_result') as Array<{ ok: boolean }>;
    expect(results.every((r) => r.ok)).toBe(true);

    // 关键断言：磁盘上真的有这个文件，内容也对
    const target = join(ws, 'note.txt');
    expect(existsSync(target), `文件应存在：${target}`).toBe(true);
    expect(readFileSync(target, 'utf-8')).toContain('测试通过');
  }, 200_000);

  it('读不存在的文件时工具返回错误但 Agent 正常收尾', async () => {
    const ws = makeWorkspace();

    const { text, events } = await run(
      ws,
      '读取 absolutely-not-exist.txt，如果读不到就告诉我文件不存在。',
    );

    expect(events.some((e) => e.type === 'done')).toBe(true);
    expect(text.length).toBeGreaterThan(0);

    const results = events.filter((e) => e.type === 'tool_result') as Array<{ ok: boolean }>;
    // 应该至少有一次失败的工具调用
    expect(results.some((r) => !r.ok)).toBe(true);
  }, 200_000);
});
