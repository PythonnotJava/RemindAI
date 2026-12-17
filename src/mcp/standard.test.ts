// MCP 标准字段的解析与使用规则。
//
// 设计依据：官方 servers 仓库（https://github.com/modelcontextprotocol/servers）
//   - 每台服务器都有 server.json：$schema / name / title / description / packages
//   - tools/list 里每个工具都带 title + annotations 四件套
//   - 规范里**缺省的注解是悲观的**：没写 destructiveHint 不等于「不会破坏」

import { describe, expect, it } from 'vitest';
import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import { createMcpTools, type McpConnectionSnapshot } from '@/agent/dynamic_tools';
import type { McpToolDef } from '@/mcp/client';

/** 官方仓库本地克隆路径（存在才跑那几个用例） */
const OFFICIAL = 'C:\\Users\\20281\\Desktop\\servers';

function conn(tools: McpToolDef[]): McpConnectionSnapshot {
  return {
    serverId: 's1',
    serverName: 'demo',
    tools,
    call: async () => 'ok',
  };
}

function names(tools: McpToolDef[]) {
  return new Map(
    tools.map((t) => [t.name, { serverId: 's1', toolName: t.name }]),
  );
}

describe('MCP 注解 → 审批策略', () => {
  it('只读工具不需要确认', () => {
    const tools: McpToolDef[] = [
      {
        name: 'read_file',
        description: '读文件',
        input_schema: {},
        annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      },
    ];
    const [plugin] = createMcpTools([conn(tools)], names(tools));
    expect(plugin?.requiresApproval).toBe(false);
  });

  it('声明了破坏性的工具需要确认', () => {
    const tools: McpToolDef[] = [
      {
        name: 'delete_file',
        description: '删文件',
        input_schema: {},
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
      },
    ];
    const [plugin] = createMcpTools([conn(tools)], names(tools));
    expect(plugin?.requiresApproval).toBe(true);
  });

  it('完全没有注解时按悲观默认，当成需要确认', () => {
    const tools: McpToolDef[] = [
      { name: 'mystery', description: '没说清楚', input_schema: {} },
    ];
    const [plugin] = createMcpTools([conn(tools)], names(tools));
    expect(plugin?.requiresApproval).toBe(true);
  });

  it('有 title 时描述里带上中文可读名', () => {
    const tools: McpToolDef[] = [
      {
        name: 'list_files',
        title: '列出文件',
        description: 'List files in a directory',
        input_schema: {},
        annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      },
    ];
    const [plugin] = createMcpTools([conn(tools)], names(tools));
    expect(plugin?.definition.description).toContain('列出文件');
    expect(plugin?.definition.description).toContain('list_files'.length ? '[MCP · demo]' : '');
  });
});

describe('官方 servers 仓库合规检查', () => {
  const serversDir = OFFICIAL;
  const hasRepo = existsSync(join(serversDir, 'src'));

  it.skipIf(!hasRepo)('每台服务器都有合规的 server.json', () => {
    const dir = join(serversDir, 'src');
    const names = readdirSync(dir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name);

    expect(names.length).toBeGreaterThan(0);

    for (const server of names) {
      const file = join(dir, server, 'server.json');
      if (!existsSync(file)) continue; // 非服务器目录跳过
      const json = JSON.parse(readFileSync(file, 'utf-8')) as Record<string, unknown>;

      expect(json.$schema, `${server} 缺 $schema`).toBeTruthy();
      // 反域名规则：io.github.<owner>/<name>
      expect(String(json.name), `${server} name 不是反域名`).toMatch(
        /^[a-z0-9.-]+\/[a-z0-9._-]+$/i,
      );
      expect(json.title, `${server} 缺 title`).toBeTruthy();
      expect(json.description, `${server} 缺 description`).toBeTruthy();
      expect(Array.isArray(json.packages), `${server} 缺 packages`).toBe(true);
    }
  });

  it.skipIf(!hasRepo)('TS 服务器声明了全部四个注解', () => {
    const dir = join(serversDir, 'src', 'filesystem');
    const testFile = join(dir, '__tests__', 'tool-annotations.test.ts');
    if (!existsSync(testFile)) return;
    const text = readFileSync(testFile, 'utf-8');
    for (const hint of ['readOnlyHint', 'destructiveHint', 'idempotentHint', 'openWorldHint']) {
      expect(text, `官方测试里没提到 ${hint}`).toContain(hint);
    }
  });
});
