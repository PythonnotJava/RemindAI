import { describe, it, expect } from 'vitest';
import { buildToolNamespace } from './client';
import type { McpToolDef } from './client';

function tool(name: string): McpToolDef {
  return { name, description: '', input_schema: { type: 'object', properties: {} } };
}

describe('buildToolNamespace', () => {
  it('无冲突时保留原名', () => {
    const routes = buildToolNamespace(
      [{ id: 's1', tools: [tool('read_file'), tool('write_file')] }],
      new Set(),
    );
    expect([...routes.keys()].sort()).toEqual(['read_file', 'write_file']);
    expect(routes.get('read_file')).toEqual({ serverId: 's1', toolName: 'read_file' });
  });

  it('两台服务器同名工具时都加命名空间', () => {
    const routes = buildToolNamespace(
      [
        { id: 'alpha', tools: [tool('search')] },
        { id: 'beta', tools: [tool('search')] },
      ],
      new Set(),
    );
    expect(routes.has('search')).toBe(false);
    expect(routes.has('mcp__alpha__search')).toBe(true);
    expect(routes.has('mcp__beta__search')).toBe(true);
  });

  it('与内置工具同名时加命名空间', () => {
    const routes = buildToolNamespace(
      [{ id: 's1', tools: [tool('fs_read')] }],
      new Set(['fs_read']),
    );
    expect(routes.has('fs_read')).toBe(false);
    expect(routes.has('mcp__s1__fs_read')).toBe(true);
  });

  it('serverId 里的非法字符被替换', () => {
    const routes = buildToolNamespace(
      [{ id: 'my server/1', tools: [tool('x')] }],
      new Set(['x']),
    );
    expect([...routes.keys()]).toEqual(['mcp__my_server_1__x']);
  });

  it('部分冲突只影响冲突的那个工具', () => {
    const routes = buildToolNamespace(
      [
        { id: 'a', tools: [tool('shared'), tool('only_a')] },
        { id: 'b', tools: [tool('shared')] },
      ],
      new Set(),
    );
    expect(routes.has('only_a')).toBe(true);
    expect(routes.has('mcp__a__shared')).toBe(true);
    expect(routes.has('mcp__b__shared')).toBe(true);
  });

  it('空输入返回空映射', () => {
    expect(buildToolNamespace([], new Set()).size).toBe(0);
  });

  it('同一服务器内重复工具名不会互相覆盖成错的 server', () => {
    const routes = buildToolNamespace(
      [{ id: 's1', tools: [tool('dup'), tool('dup')] }],
      new Set(),
    );
    // 同名冲突 → 加命名空间；两条都指向同一个 server + tool
    const entries = [...routes.entries()].filter(
      ([, v]) => v.serverId === 's1' && v.toolName === 'dup',
    );
    expect(entries.length).toBeGreaterThanOrEqual(1);
  });
});

