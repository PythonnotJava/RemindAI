import { describe, expect, it } from 'vitest';
import type { McpToolDef } from '@/mcp/client';
import { filterReadOnlyTools } from '@/agent/mcp_setup';

// 只测过滤规则本身：远程会话没有审批环节，写操作不能默认放行。
// 装配流程依赖 Tauri 命令，这里只钉住「哪些工具会被交出去」这条判断。
const filterReadOnly = filterReadOnlyTools;

const tool = (name: string, readOnly?: boolean): McpToolDef =>
  ({
    name,
    description: name,
    input_schema: { type: 'object', properties: {} },
    annotations: readOnly === undefined ? undefined : { readOnlyHint: readOnly },
  }) as McpToolDef;

describe('访客 MCP 的只读过滤', () => {
  it('只保留显式声明只读的工具', () => {
    const kept = filterReadOnly([
      tool('read_weather', true),
      tool('delete_account', false),
      tool('unknown_tool'),
    ]);
    expect(kept.map((t) => t.name)).toEqual(['read_weather']);
  });

  it('没有 annotations 的工具按不安全处理', () => {
    const kept = filterReadOnly([tool('no_annotations')]);
    expect(kept).toHaveLength(0);
  });

  it('全部只读时一个都不丢', () => {
    const kept = filterReadOnly([tool('a', true), tool('b', true)]);
    expect(kept).toHaveLength(2);
  });
});
