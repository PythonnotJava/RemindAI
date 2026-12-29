import type { McpServerPersisted, ToolPlugin } from '@/core/types';
import { buildToolNamespace, type McpToolDef } from '@/mcp/client';
import { api, call, callForeground } from '@/ui/api';
import { createMcpTools, type McpConnectionSnapshot } from './dynamic_tools';
import type { McpSetupResult } from './mcp_setup';
import type { ToolRegistry } from './tools';
import { listPlugins, pluginsChanged, type InstalledPlugin as Plugin } from '@/plugins/installed';

const identifier = { type: 'string', pattern: '^[a-z][a-z0-9_]{0,31}$' };
const runtime = { type: 'string', enum: ['python', 'node'] };
const stringMap = { type: 'object', additionalProperties: { type: 'string' } };
const installing = new Set<string>();
const success = (data: unknown) => ({ ok: true, content: JSON.stringify(data) });
function check(signal: AbortSignal) {
  if (signal.aborted) throw new Error('安装已取消');
}
function validId(id: unknown): string {
  if (typeof id !== 'string' || !/^[a-z][a-z0-9_]{0,31}$/.test(id)) {
    throw new Error('id 必须以小写字母开头，仅含小写字母、数字和下划线，最长 32 位');
  }
  return id;
}

async function pluginJob<T>(cmd: string, options: Record<string, unknown>, signal: AbortSignal) {
  check(signal);
  const jobId = crypto.randomUUID();
  const cancel = () => void call('plugin_cancel', { job: jobId }).catch(() => undefined);
  signal.addEventListener('abort', cancel, { once: true });
  try {
    return await call<T>(cmd, { ...options, jobId });
  } finally {
    signal.removeEventListener('abort', cancel);
  }
}

export function pluginTool(p: Plugin): ToolPlugin {
  return {
    id: 'plugin.' + p.id + '.' + p.revision,
    requiresApproval: true,
    definition: { name: 'plugin__' + p.id, description: '[插件] ' + p.description, parameters: p.parameters },
    async execute(args, ctx) {
      const result = await pluginJob<{ value: unknown }>('plugin_run', {
        workspace: ctx.workspacePath, id: p.id, revision: p.revision, args,
      }, ctx.signal);
      return success(result.value);
    },
  };
}

// Each ChatTask gets a version snapshot. Only this run can publish into its own registry.
export async function loadPlugins(registry: ToolRegistry, allowInstall: boolean) {
  const revisions = new Map<string, string>();
  for (const plugin of await listPlugins()) {
    const tool = pluginTool(plugin);
    if (registry.has(tool.definition.name)) continue;
    revisions.set(plugin.id, plugin.revision);
    if (!plugin.enabled) continue;
    registry.register(tool);
  }
  if (!allowInstall) return;
  registry.register({
    id: 'cti.plugin',
    requiresApproval: true,
    definition: {
      name: 'plugin_test_install',
      description: '测试 .toolshell/_staging/<id>/ 下的插件。全部断言通过才发布到全局并注册工具，已有同名插件需明确 replace=true。',
      parameters: { type: 'object', properties: { id: identifier, replace: { type: 'boolean' } }, required: ['id'] },
    },
    async execute(args, ctx) {
      const id = validId(args.id);
      const previous = revisions.get(id);
      if (previous && args.replace !== true) throw new Error('已有同名插件，请换名或确认升级后设置 replace=true');
      if (!previous && registry.has('plugin__' + id)) throw new Error('此工具名已被占用，请换名');
      const plugin = await pluginJob<Plugin>('plugin_test_install', {
        workspace: ctx.workspacePath, id, previous: previous ?? null,
      }, ctx.signal);
      const tool = pluginTool(plugin);
      revisions.set(id, plugin.revision);
      if (plugin.enabled) registry.register(tool);
      pluginsChanged();
      return success({
        installed: id, enabled: plugin.enabled, passed: plugin.passed, revision: plugin.revision,
        ...(plugin.enabled ? { tool: tool.definition.name } : { message: '已保留停用状态，可在插件页启用。' }),
      });
    },
  });
}

export interface CardAccess {
  cards: () => McpServerPersisted[];
  save: (card: McpServerPersisted) => Promise<void>;
  activated: (id: string, names: string[]) => void;
}

export function mcpInstaller(registry: ToolRegistry, current: McpSetupResult, access: CardAccess): ToolPlugin {
  return {
    id: 'cti.mcp',
    requiresApproval: true,
    definition: {
      name: 'mcp_test_install',
      description: '用独立连接执行握手、工具发现与真实只读调用，匹配预期内容后新增并启用 MCP 卡片。local 指暂存的单文件服务。不要在参数中放明文密钥。',
      parameters: {
        type: 'object',
        properties: {
          id: identifier, name: { type: 'string' }, local: runtime,
          transport: { type: 'string', enum: ['stdio', 'http', 'sse'] },
          url: { type: 'string' }, headers: stringMap, command: { type: 'string' },
          args: { type: 'array', items: { type: 'string' } }, env: stringMap, cwd: { type: 'string' },
          probe: { type: 'object', properties: {
            tool: { type: 'string' }, args: { type: 'object' }, contains: { type: 'string' },
          }, required: ['tool', 'args', 'contains'] },
        },
        required: ['id', 'name', 'probe'],
      },
    },
    async execute(args, ctx) {
      const id = validId(args.id);
      const name = typeof args.name === 'string' ? args.name.trim() : '';
      if (!name || name.length > 80) throw new Error('请提供有效的 MCP 卡片名');
      const key = name.toLowerCase();
      const conflicts = () => access.cards().some(c => c.id === id || c.name.trim().toLowerCase() === key);
      if (installing.has('id:' + id) || installing.has('name:' + key) || conflicts()) {
        throw new Error('同名 MCP 卡片已存在或正在安装，请勿重复创建');
      }
      installing.add('id:' + id);
      installing.add('name:' + key);
      let connected = false;
      let saved = false;
      try {
        check(ctx.signal);
        const { local, probe, ...fields } = args;
        const transport = local ? 'stdio' : fields.transport;
        if (transport === 'http' || transport === 'sse') {
          const url = new URL(String(fields.url));
          if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) throw new Error('请提供有效 HTTP(S) 地址');
        } else if (transport !== 'stdio' || (!local && !fields.command)) {
          throw new Error('请指定 local、stdio 启动命令或远程服务地址');
        }
        const card = await call<McpServerPersisted>('mcp_test_card', {
          config: { ...fields, id, name, transport, enabled: true },
          workspace: ctx.workspacePath, local: local ?? null, probe,
        });
        check(ctx.signal);
        if (conflicts() || (await api.mcpConnectedIds()).includes(id)) throw new Error('MCP 名称已占用');
        check(ctx.signal);
        const result = await call<{ tools: McpToolDef[]; transport?: 'http' | 'sse' }>('mcp_connect', { config: card });
        connected = true;
        check(ctx.signal);
        if (!result.tools.some(t => t.name === (probe as { tool: string }).tool)) throw new Error('重新连接后测试工具缺失');
        if (result.transport) card.transport = result.transport;
        const conn: McpConnectionSnapshot = {
          serverId: id, serverName: name, tools: result.tools,
          call: (toolName, values, signal) => callForeground<string>('mcp_call_tool', { serverId: id, toolName, arguments: values }, signal),
        };
        const reserved = new Set([...registry.definitions().map(d => d.name), ...current.exposedNames.keys(), 'mcp_activate']);
        reserved.add('plugin_test_install');
        for (const t of result.tools) if (t.name.startsWith('plugin__')) reserved.add(t.name);
        const routes = buildToolNamespace([{ id, tools: result.tools }], reserved);
        const tools = createMcpTools([conn], routes);
        if (tools.length !== result.tools.length || tools.some(t => reserved.has(t.definition.name))) {
          throw new Error('MCP 工具名冲突，请更改服务 id');
        }
        if (conflicts()) throw new Error('MCP 卡片名已占用');
        await access.save(card);
        saved = true;
        current.conns.push(conn);
        for (const [name, route] of routes) current.exposedNames.set(name, route);
        registry.registerAll(tools);
        const names = [...routes.keys()];
        access.activated(id, names);
        return success({ installed: name, id, tools: names, connected: true });
      } finally {
        if (connected && !saved) await call('mcp_disconnect', { serverId: id }).catch(() => undefined);
        installing.delete('id:' + id);
        installing.delete('name:' + key);
      }
    },
  };
}
