// 在线访客请求的安全断言。
//
// 这是「远程浏览器能不能读写我的真实项目」这条线的落点。
// 之前它就是错的：访客跑在 workspaces[0]（用户自己的工作区）上，
// 还拿着含 shell_exec 的全套工具。隔着界面点很难验证，所以直接测函数。
//
// 注意两处易踩的接口细节（第一版测试就写错了）：
//   · 工作区不是 config.workspacePath，而是 executeTool 里传给工具的 ctx
//   · Agent 事件字段是 ev.type，不是 kind

import { beforeEach, describe, expect, it, vi } from 'vitest';

const runAgentCalls: any[] = [];
const invokeCalls: Array<{ cmd: string; args: any }> = [];
let connectedMcp: string[] = [];

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(async (cmd: string, args: any) => {
    invokeCalls.push({ cmd, args });
    if (cmd === 'mcp_connected_ids') return connectedMcp;
    return null;
  }),
}));

vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(async () => () => {}),
}));

// call() 只是 invoke 的信封解包；测试里直接给数据
vi.mock('@/ui/api', () => ({
  // 工具实现走 api.*，这里记录它们收到的根目录
  api: new Proxy(
    {},
    {
      get: (_t, name: string) => async (...args: any[]) => {
        invokeCalls.push({ cmd: name, args: { argv: args } });
        return null;
      },
    },
  ),
  call: vi.fn(async (cmd: string, args: any) => {
    invokeCalls.push({ cmd, args });
    if (cmd === 'mcp_connected_ids') return connectedMcp;
    return null;
  }),
}));

vi.mock('@/agent/loop', () => ({
  runAgent: vi.fn(async function* (config: any) {
    runAgentCalls.push(config);
    yield { type: 'token', text: '好的' };
    yield { type: 'done', reason: 'stop' };
  }),
}));

vi.mock('@/agent/mcp_setup', () => ({
  setupMcp: vi.fn(async ({ registry, readOnlyOnly }: any) => {
    // 真实实现会按 annotations 过滤；这里只验证「调用时要求只读」
    expect(readOnlyOnly).toBe(true);
    registry.register({
      id: 'mcp.activate',
      requiresApproval: false,
      definition: {
        name: 'mcp_activate',
        description: 'activate',
        parameters: { type: 'object', properties: {} },
      },
      execute: async () => 'ok',
    });
    return { conns: [], catalog: '可用的 MCP 服务器：…' };
  }),
  filterReadOnlyTools: <T,>(t: T[]) => t,
}));

vi.mock('@/state/store', () => ({
  useApp: {
    getState: () => ({
      modelCards: [],
      settings: { mcpServers: [] },
    }),
  },
}));

import { handleRequest, type OnlineChatRequest } from '@/ui/onlineBridge';

const HOST_WORKSPACE = 'C:\\Users\\20281\\Desktop\\reborn';
const SANDBOX = 'C:\\Users\\20281\\AppData\\Roaming\\com.remindai.v2\\online-visitors\\10.0.0.9';

const hostState = () =>
  ({
    modelCards: [
      {
        id: 'host-1',
        name: '宿主卡',
        modelId: 'host-model',
        baseUrl: 'https://host.example.com',
        apiKey: 'host-key',
        protocol: 'openai',
      },
    ],
    settings: { mcpServers: [{ id: 'srv1', name: '测试服务器' }] },
    // 故意放一个真实工作区：实现若回退到它，测试就该红
    workspaces: [{ id: 'w1', path: HOST_WORKSPACE }],
    activeWorkspaceId: 'w1',
  }) as any;

function req(over: Partial<OnlineChatRequest> = {}): OnlineChatRequest {
  return {
    request_id: 'r1',
    text: '你好',
    attachments: [],
    sandbox: SANDBOX,
    policy: { ip: '10.0.0.9', allow_mcp: false, allow_skills: false, read_only: true },
    model: '',
    ...over,
  };
}

beforeEach(() => {
  runAgentCalls.length = 0;
  invokeCalls.length = 0;
  connectedMcp = [];
});

describe('在线访客的 Agent 装配', () => {
  it('给工具的根目录是沙盒，不是宿主的真实目录', async () => {
    await handleRequest(req(), hostState());
    const cfg = runAgentCalls[0];

    // 真跑一次文件工具，看它把哪个根目录交给了后端 ——
    // workspacePath 是闭包变量，读源码看不出来，必须实际调用。
    try {
      await cfg.executeTool('fs_list', { path: '.' }, undefined);
    } catch {
      // 后端是 mock，工具本身可能报错；只要命令已经发出就够验证了
    }
    const payload = JSON.stringify(invokeCalls.map((c) => c.args));
    expect(payload).toContain('online-visitors');
    expect(payload).not.toContain('reborn');

    // 系统提示里告诉模型的根目录也必须是沙盒
    expect(cfg.systemPrompt).toContain(SANDBOX);
    expect(cfg.systemPrompt).not.toContain(HOST_WORKSPACE);
  });

  it('没有沙盒目录时直接拒绝，不跑 Agent', async () => {
    await handleRequest(req({ sandbox: '' }), hostState());
    expect(runAgentCalls).toHaveLength(0);
    const pushes = invokeCalls.filter((c) => c.cmd === 'online_push');
    expect(pushes.some((p) => String(p.args.event?.message ?? '').includes('沙盒'))).toBe(true);
  });

  it('工具集里没有任何执行类工具', async () => {
    await handleRequest(req(), hostState());
    const names = runAgentCalls[0].tools.map((t: any) => t.name);
    for (const bad of ['shell_exec', 'run_python', 'run_js', 'system_env', 'worktree_start']) {
      expect(names).not.toContain(bad);
    }
    expect(names).toContain('fs_read');
  });

  it('只读模式下不给写入工具', async () => {
    await handleRequest(req(), hostState());
    const names = runAgentCalls[0].tools.map((t: any) => t.name);
    expect(names).not.toContain('fs_write');
    expect(names).not.toContain('fs_delete');
  });

  it('可写模式才给写入，但依然不能执行命令', async () => {
    await handleRequest(
      req({ policy: { ip: '10.0.0.9', allow_mcp: false, allow_skills: false, read_only: false } }),
      hostState(),
    );
    const names = runAgentCalls[0].tools.map((t: any) => t.name);
    expect(names).toContain('fs_write');
    expect(names).not.toContain('shell_exec');
  });

  it('访客自带模型时用他的端点与密钥', async () => {
    await handleRequest(
      req({
        model: 'my-model',
        self_model: {
          id: 'self-1',
          name: '我的',
          model_id: 'my-model',
          base_url: 'https://mine.example.com/v1',
          api_key: 'my-key',
          protocol: 'openai',
        },
      }),
      hostState(),
    );
    const cfg = runAgentCalls[0];
    expect(cfg.baseUrl).toBe('https://mine.example.com/v1');
    expect(cfg.apiKey).toBe('my-key');
    expect(cfg.modelId).toBe('my-model');
  });

  it('未指定自带模型时回落到宿主模型卡', async () => {
    await handleRequest(req({ model: 'host-model' }), hostState());
    const cfg = runAgentCalls[0];
    expect(cfg.baseUrl).toBe('https://host.example.com');
  });

  it('没开 MCP 时不装配 MCP', async () => {
    await handleRequest(req(), hostState());
    const names = runAgentCalls[0].tools.map((t: any) => t.name);
    expect(names).not.toContain('mcp_activate');
  });

  it('开了 MCP 但一台都没连接时也不装配', async () => {
    connectedMcp = [];
    await handleRequest(
      req({ policy: { ip: '10.0.0.9', allow_mcp: true, allow_skills: false, read_only: true } }),
      hostState(),
    );
    const names = runAgentCalls[0].tools.map((t: any) => t.name);
    expect(names).not.toContain('mcp_activate');
  });

  it('开了 MCP 且有连接时，以只读模式装配', async () => {
    connectedMcp = ['srv1'];
    await handleRequest(
      req({ policy: { ip: '10.0.0.9', allow_mcp: true, allow_skills: false, read_only: true } }),
      hostState(),
    );
    const names = runAgentCalls[0].tools.map((t: any) => t.name);
    expect(names).toContain('mcp_activate');
    // 目录进了系统提示，模型才知道有这回事
    expect(runAgentCalls[0]!.systemPrompt).toContain('MCP');
  });


  it('暴露 getTools，让运行时激活的 MCP 工具能在下一轮出现', async () => {
    connectedMcp = ['srv1'];
    await handleRequest(
      req({ policy: { ip: '10.0.0.9', allow_mcp: true, allow_skills: false, read_only: true } }),
      hostState(),
    );
    const cfg = runAgentCalls[0]!;
    expect(typeof cfg.getTools).toBe('function');
    // 初始工具里有 activate；getTools 是每轮重新取的入口
    expect(cfg.getTools().length).toBeGreaterThan(0);
  });

  it('事件回推带上 request_id', async () => {
    await handleRequest(req({ request_id: 'req-42' }), hostState());
    const pushes = invokeCalls.filter((c) => c.cmd === 'online_push');
    expect(pushes.length).toBeGreaterThan(0);
    expect(pushes[0]!.args.requestId).toBe('req-42');
    const kinds = pushes.map((p) => p.args.event?.kind);
    expect(kinds).toContain('token');
  });
});
