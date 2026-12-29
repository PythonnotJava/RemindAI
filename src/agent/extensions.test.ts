import { beforeEach, describe, expect, it, vi } from 'vitest';
import { loadPlugins, mcpInstaller, type CardAccess } from './extensions';
import { ToolRegistry } from './tools';
import { setupMcp, type McpSetupResult } from './mcp_setup';
import type { McpServerPersisted } from '@/core/types';

const ipc = vi.hoisted(() => vi.fn());
vi.mock('@/ui/api', () => ({ call: ipc, callForeground: ipc, api: { mcpConnectedIds: async () => [] } }));
vi.mock('@/core/debug', () => ({ dbg: vi.fn() }));

const ctx = { workspacePath: 'workspace', sessionId: 'owner', signal: new AbortController().signal };
const old = { enabled: true, id: 'echo', revision: '1', runtime: 'node', description: 'echo', parameters: { type: 'object' }, passed: 1 };
const tool = { name: 'add', description: 'add', input_schema: { type: 'object' } };
const args = { id: 'math', name: 'Math', local: 'node', probe: { tool: 'add', args: {}, contains: '42' } };

function mockCard() {
  const registry = new ToolRegistry();
  const current: McpSetupResult = { catalog: '', conns: [], exposedNames: new Map() };
  const cards: McpServerPersisted[] = [];
  const access: CardAccess = {
    cards: () => cards,
    save: async c => { cards.push(c); },
    activated: vi.fn(),
  };
  registry.register(mcpInstaller(registry, current, access));
  return { registry, cards, current, access };
}
beforeEach(() => { ipc.mockReset(); });

describe('per-task plugin snapshots', () => {
  it('publishes only in the installing task and keeps approvals scoped to the revision', async () => {
    const a = new ToolRegistry();
    const b = new ToolRegistry();
    ipc.mockImplementation(async (cmd, data) => {
      if (cmd === 'plugin_list') return [old];
      if (cmd === 'plugin_test_install') return { ...old, revision: '2' };
      if (cmd === 'plugin_run') return { value: data.revision };
      throw new Error(cmd);
    });
    await loadPlugins(a, true);
    await loadPlugins(b, false);
    expect(b.has('plugin_test_install')).toBe(false);
    expect((await a.execute('plugin_test_install', { id: 'echo' }, ctx)).ok).toBe(false);
    expect((await a.execute('plugin_test_install', { id: 'echo', replace: true }, ctx)).ok).toBe(true);
    expect(a.grantKey('plugin__echo')).not.toBe(b.grantKey('plugin__echo'));
    expect((await a.execute('plugin__echo', {}, ctx)).content).toBe('"2"');
    expect((await b.execute('plugin__echo', {}, ctx)).content).toBe('"1"');
    expect(a.requiresApproval('plugin__echo')).toBe(true);
  });

  it('skips disabled plugins and preserves disabled state during upgrades', async () => {
    const registry = new ToolRegistry();
    ipc.mockResolvedValueOnce([{ ...old, enabled: false }])
      .mockResolvedValueOnce({ ...old, enabled: false, revision: '2' });
    await loadPlugins(registry, true);
    expect(registry.has('plugin__echo')).toBe(false);
    const result = await registry.execute('plugin_test_install', { id: 'echo', replace: true }, ctx);
    expect(result.ok).toBe(true);
    expect(registry.has('plugin__echo')).toBe(false);
    expect(ipc).toHaveBeenLastCalledWith('plugin_test_install', expect.objectContaining({ previous: '1' }));
  });

  it('does not publish a failed test', async () => {
    const r = new ToolRegistry();
    ipc.mockResolvedValueOnce([]).mockRejectedValueOnce(new Error('bad test'));
    await loadPlugins(r, true);
    expect((await r.execute('plugin_test_install', { id: 'echo' }, ctx)).ok).toBe(false);
    expect(r.has('plugin__echo')).toBe(false);
  });
});

describe('MCP CTI', () => {
  it('probes before connecting and saving, then exposes a callable tool immediately', async () => {
    const { registry, cards, access } = mockCard();
    ipc.mockResolvedValueOnce({ id: 'math', name: 'Math', enabled: true, transport: 'stdio' })
      .mockResolvedValueOnce({ tools: [tool] }).mockResolvedValueOnce('42');
    expect((await registry.execute('mcp_test_install', args, ctx)).ok).toBe(true);
    expect(ipc.mock.calls.map(c => c[0])).toEqual(['mcp_test_card', 'mcp_connect']);
    expect(cards).toHaveLength(1);
    expect(access.activated).toHaveBeenCalledWith('math', ['add']);
    expect((await registry.execute('add', {}, ctx)).content).toBe('42');
    expect((await registry.execute('mcp_test_install', args, ctx)).ok).toBe(false);
  });
  it('does not save failed probes and disconnects if persistence fails', async () => {
    const { registry, access, cards } = mockCard();
    ipc.mockRejectedValueOnce(new Error('probe failed'));
    expect((await registry.execute('mcp_test_install', args, ctx)).ok).toBe(false);
    expect(ipc).toHaveBeenCalledTimes(1);
    access.save = async () => { throw new Error('disk failure'); };
    ipc.mockResolvedValueOnce({ id: 'math', name: 'Math' }).mockResolvedValueOnce({ tools: [tool] });
    expect((await registry.execute('mcp_test_install', args, ctx)).ok).toBe(false);
    expect(ipc).toHaveBeenLastCalledWith('mcp_disconnect', { serverId: 'math' });
    expect(registry.has('add')).toBe(false);
    expect(cards).toHaveLength(0);
  });
  it('registers tools even when the activation callback mutates the shared set', async () => {
    const registry = new ToolRegistry();
    const activeServers = new Set<string>();
    ipc.mockResolvedValueOnce([tool]).mockResolvedValueOnce({});
    await setupMcp({ registry, connectedIds: ['math'], servers: [{ id: 'math', name: 'Math' }],
      activeServers, onActivate: id => activeServers.add(id) });
    expect(registry.has('add')).toBe(false);
    await registry.execute('mcp_activate', { server: 'math' }, ctx);
    expect(registry.has('add')).toBe(true);
  });
});
