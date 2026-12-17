import { describe, expect, it, vi } from 'vitest';
import type { ToolProbe } from '@/core/types';

// env_probe 只做一件事：把探测结果整理成模型好读的 JSON。
// 这里把 Rust 那侧换成内存数据，测的是整理逻辑（过滤/字段/异常兜底）。
let probeImpl: (force?: boolean) => Promise<ToolProbe[]> = async () => [];
let lastForce: boolean | undefined;

vi.mock('@/ui/api', () => ({
  api: {
    detectToolchain: async (force?: boolean) => {
      lastForce = force;
      return probeImpl(force);
    },
  },
}));

import { createEnvProbeTool } from './dynamic_tools';

const ctx = { workspacePath: '/ws', sessionId: 's1', signal: new AbortController().signal };

function probe(over: Partial<ToolProbe>): ToolProbe {
  return {
    id: 'git',
    name: 'Git',
    command: 'git',
    found: true,
    path: 'C:/Program Files/Git/cmd/git.exe',
    version: '2.44.0',
    purpose: '版本控制',
    category: '开发',
    ...over,
  };
}

describe('env_probe 工具', () => {
  it('默认只返回已安装的', async () => {
    probeImpl = async () => [
      probe({}),
      probe({ id: 'typst', name: 'Typst', command: 'typst', found: false, path: '', version: '' }),
    ];
    const tool = createEnvProbeTool();
    const res = await tool.execute({}, ctx);
    expect(res.ok).toBe(true);
    const data = JSON.parse(res.content);
    expect(data.total).toBe(2);
    expect(data.found).toBe(1);
    expect(data.tools).toHaveLength(1);
    expect(data.tools[0]).toMatchObject({ name: 'Git', cmd: 'git', version: '2.44.0' });
  });

  it('include_missing 时把没装的也列出来（cmd/path 为 null）', async () => {
    probeImpl = async () => [
      probe({}),
      probe({ id: 'typst', name: 'Typst', command: 'typst', found: false, path: '', version: '' }),
    ];
    const tool = createEnvProbeTool();
    const data = JSON.parse((await tool.execute({ include_missing: true }, ctx)).content);
    expect(data.tools).toHaveLength(2);
    const typst = data.tools.find((t: { name: string }) => t.name === 'Typst');
    expect(typst.cmd).toBeNull();
    expect(typst.path).toBeNull();
  });

  it('refresh 会透传给 Rust（绕开缓存）', async () => {
    probeImpl = async () => [probe({})];
    lastForce = undefined;
    const tool = createEnvProbeTool();
    await tool.execute({ refresh: true }, ctx);
    expect(lastForce).toBe(true);
  });

  it('一个都没探到时不报错，total 为 0', async () => {
    probeImpl = async () => [];
    const tool = createEnvProbeTool();
    const data = JSON.parse((await tool.execute({}, ctx)).content);
    expect(data.total).toBe(0);
    expect(data.tools).toEqual([]);
  });

  it('探测本身失败时返回 PROBE_FAILED 而不是抛异常', async () => {
    probeImpl = async () => {
      throw new Error('rust 挂了');
    };
    const tool = createEnvProbeTool();
    const res = await tool.execute({}, ctx);
    expect(res.ok).toBe(false);
    expect(res.content).toContain('PROBE_FAILED');
    expect(res.content).toContain('rust 挂了');
  });

  it('Rust 返回结构异常（不是数组）时按空处理', async () => {
    // 旧版本 mock 返回的是 { node: 'v20' } 这种对象
    probeImpl = async () => ({ node: 'v20' }) as unknown as ToolProbe[];
    const tool = createEnvProbeTool();
    const data = JSON.parse((await tool.execute({}, ctx)).content);
    expect(data.total).toBe(0);
  });
});
