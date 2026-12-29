import { useCallback, useEffect, useState } from 'react';
import { useApp } from '@/state/store';
import { invoke } from '@tauri-apps/api/core';
import { useT } from '@/ui/i18n';
import { t as i18nT } from '@/core/i18n';
import { describeMcpError } from '@/mcp/error_text';
import { logError, logInfo } from '@/core/log';
import {
  buildToolNamespace,
  type McpServerConfig,
  type McpToolDef,
  type McpTransport,
} from '@/mcp/client';
import {
  Plug,
  Plus,
  Trash2,
  RefreshCw,
  AlertCircle,
  CheckCircle2,
  Copy,
  X,
} from 'lucide-react';

interface Env<T> {
  ok: boolean;
  data: T | null;
  error: string | null;
}

async function call<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  const res = await invoke<Env<T>>(cmd, args);
  if (!res.ok) throw new Error(res.error ?? i18nT('mcp.cmdFailed', { cmd }));
  return res.data as T;
}

/**
 * 模板案例：给人看的参考配置，不再一键填入。
 *
 * 一键填入看着方便，但会把「命令怎么拆、参数放哪、目录给哪个」这些关键决定
 * 替用户做了，接错了还以为是服务器的问题。这里只展示正确写法 + 复制。
 */
interface McpExample {
  name: string;
  note?: string;
  /** 需要翻译的说明（优先于 note） */
  noteKey?: string;
  command: string;
  args: string[];
}

const EXAMPLES: McpExample[] = [
  {
    name: 'time',
    noteKey: 'mcp.note1',
    command: 'python',
    args: ['-m', 'mcp_server_time'],
  },
  {
    name: 'fetch',
    noteKey: 'mcp.note2',
    command: 'python',
    args: ['-m', 'mcp_server_fetch'],
  },
  {
    name: 'git',
    noteKey: 'mcp.note3',
    command: 'python',
    args: ['-m', 'mcp_server_git', '--repository', 'D:\\code\\your-repo'],
  },
  {
    name: 'filesystem',
    noteKey: 'mcp.note4',
    command: 'node',
    args: ['D:\\path\\to\\filesystem\\dist\\index.js', 'D:\\mcp-sandbox'],
  },
  {
    name: 'memory',
    noteKey: 'mcp.note5',
    command: 'node',
    args: ['D:\\path\\to\\memory\\dist\\index.js'],
  },
  {
    name: 'sequentialthinking',
    noteKey: 'mcp.note6',
    command: 'node',
    args: ['D:\\path\\to\\sequentialthinking\\dist\\index.js'],
  },
  {
    name: 'omni-mcp-toolbox',
    noteKey: 'mcp.note7',
    command: 'python',
    args: ['-m', 'omni_mcp.main', '--transport', 'stdio'],
  },
];

interface ConnState {
  serverId: string;
  tools: McpToolDef[];
  error?: string;
}

export function McpPage() {
  const toast = useApp((s) => s.toast);
  const mcpErrors = useApp((s) => s.mcpErrors);
  const setMcpError = useApp((s) => s.setMcpError);
  const settings = useApp((s) => s.settings);
  const updateSettings = useApp((s) => s.updateSettings);

  // 服务器配置持久化到 settings.mcpServers
  const servers: McpServerConfig[] = settings.mcpServers ?? [];
  const [conns, setConns] = useState<Record<string, ConnState>>({});
  const t = useT();
  const [editing, setEditing] = useState<McpServerConfig | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  // The page is kept mounted across tabs. CTI already has a fresh tool list.
  useEffect(() => {
    const installed = (event: Event) => {
      const { id, tools } = (event as CustomEvent<{ id: string; tools: McpToolDef[] }>).detail;
      setConns(c => ({ ...c, [id]: { serverId: id, tools } }));
    };
    window.addEventListener('remindai:mcp-installed', installed);
    return () => window.removeEventListener('remindai:mcp-installed', installed);
  }, []);

  // 挂载时把「Rust 那边已经连上的服务器」同步过来。
  //
  // 现在启动时会自动连接所有启用中的服务器，连接只存在 Rust 内存里，
  // 页面不知道就会显示"连接"——看起来像没连上，其实是连着的。
  useEffect(() => {
    void (async () => {
      try {
        const ids = await call<string[]>('mcp_connected_ids');
        logInfo('mcp', `页面同步已连接：${JSON.stringify(ids)}`);
        if (!Array.isArray(ids)) return;
        for (const id of ids) {
          try {
            const tools = await call<McpToolDef[]>('mcp_refresh_tools', { serverId: id });
            setConns((c) => ({ ...c, [id]: { serverId: id, tools: tools ?? [] } }));
          } catch (e) {
            logError('mcp', `同步 ${id} 的工具列表失败：${e instanceof Error ? e.message : String(e)}`);
            setConns((c) => ({ ...c, [id]: { serverId: id, tools: [], error: '工具列表拉取失败' } }));
          }
        }
      } catch (e) {
        logError('mcp', `同步已连接列表失败：${e instanceof Error ? e.message : String(e)}`);
      }
    })();
  }, []);

  const saveServers = useCallback(
    async (next: McpServerConfig[]) => {
      await updateSettings({ mcpServers: next });
    },
    [updateSettings],
  );

  const connect = async (cfg: McpServerConfig) => {
    setBusy(cfg.id);
    logInfo('mcp', `正在连接 ${cfg.name || cfg.id}`);
    try {
      // 三种传输现在都走 Rust：WebView2 拿不到外部网络，
      // 之前 sse/http 在页面里用 fetch 直连，真实环境里连不上却显示"已连接"。
      const res = await call<{
        tools: McpToolDef[];
        server_info: unknown;
        transport?: string;
      }>('mcp_connect', {
        config: {
          id: cfg.id,
          name: cfg.name,
          transport: cfg.transport,
          command: cfg.command ?? '',
          args: cfg.args ?? [],
          env: cfg.env ?? {},
          cwd: cfg.cwd ?? '',
          url: cfg.url ?? '',
          headers: cfg.headers ?? {},
          enabled: true,
        },
      });
      setConns((c) => ({ ...c, [cfg.id]: { serverId: cfg.id, tools: res.tools } }));
      toast('success', t('mcp.connected', { name: cfg.name, n: res.tools.length }));
      // 选了 sse 但服务端只支持 POST：告诉用户实际用的是什么
      if (res.transport && res.transport !== cfg.transport) {
        toast('info', t('mcp.transportFallback', { from: cfg.transport, to: res.transport }));
      }
      logInfo(
        'mcp',
        `连接 ${cfg.name || cfg.id}（${cfg.transport}）成功，${res.tools.length} 个工具`,
      );
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      setConns((c) => ({ ...c, [cfg.id]: { serverId: cfg.id, tools: [], error: msg } }));
      toast('error', t('mcp.connectFailed', { name: cfg.name, msg }));
      logError('mcp', `连接 ${cfg.name || cfg.id} 失败：${msg}`);
    } finally {
      setBusy(null);
    }
  };

  const disconnect = async (cfg: McpServerConfig) => {
    try {
      // 三种传输都要让 Rust 真正断开（远程会关掉事件流/会话）
      await call<boolean>('mcp_disconnect', { serverId: cfg.id });
      setConns((c) => {
        const next = { ...c };
        delete next[cfg.id];
        return next;
      });
      toast('info', t('mcp.disconnected', { name: cfg.name }));
      logInfo('mcp', `断开 ${cfg.name || cfg.id}`);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      toast('error', msg);
      logError('mcp', `断开 ${cfg.name || cfg.id} 失败：${msg}`);
    }
  };

  const remove = async (cfg: McpServerConfig) => {
    await disconnect(cfg).catch(() => undefined);
    await saveServers(servers.filter((s) => s.id !== cfg.id));
  };

  // 工具命名空间预览：让用户看到实际暴露给模型的工具名
  const namespace = buildToolNamespace(
    Object.values(conns)
      .filter((c) => c.tools.length > 0)
      .map((c) => ({ id: c.serverId, tools: c.tools })),
    new Set([
      'fs_read', 'fs_write', 'fs_delete', 'fs_list', 'fs_search',
      'shell_exec', 'shell_exec_background', 'shell_job_output', 'shell_job_kill',
      'skill_read', 'memory_store', 'memory_recall', 'kb_search', 'web_search',
      'spawn_subagents',
    ]),
  );

  const totalTools = Object.values(conns).reduce((n, c) => n + c.tools.length, 0);

  return (
    <div className="page">
      <div className="page-inner">
        <h1>{t('mcp.title')}</h1>
        <div className="sub">
          {t('mcp.sub')}
          {totalTools > 0 ? t('mcp.summary', { servers: Object.keys(conns).length, tools: totalTools }) : ''}
        </div>

        <div style={{ display: 'flex', gap: 8, marginBottom: 16 }}>
          <button
            className="primary"
            onClick={() =>
              setEditing({
                id: `mcp_${Date.now().toString(36)}`,
                name: '',
                transport: 'stdio',
                command: '',
                args: [],
                env: {},
                cwd: '',
                url: '',
                headers: {},
                enabled: true,
              })
            }
          >
            <Plus size={13} style={{ verticalAlign: -2, marginRight: 4 }} />
            {t('mcp.add')}
          </button>
        </div>

        {servers.length === 0 && (
          <div className="empty" style={{ minHeight: 180 }}>
            <div>
              <Plug size={28} style={{ opacity: 0.35, marginBottom: 12 }} />
              <div>{t('mcp.empty')}</div>
              <div style={{ fontSize: 12, marginTop: 6 }}>
                {t('mcp.emptyHint')}
              </div>
            </div>
          </div>
        )}

        {servers.map((srv) => {
          const conn = conns[srv.id];
          // 页面本地的连接错误优先，其次是启动时/上次留下的
          const stored = mcpErrors[srv.id];
          const rawErr = conn?.error ?? stored?.message;
          const info = rawErr ? describeMcpError(rawErr) : null;
          return (
            <div className="list-card" key={srv.id} style={{ flexDirection: 'column', alignItems: 'stretch' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                {rawErr ? (
                  <AlertCircle size={15} style={{ color: 'var(--err)' }} />
                ) : conn ? (
                  <CheckCircle2 size={15} style={{ color: 'var(--ok)' }} />
                ) : (
                  <Plug size={15} style={{ opacity: 0.5 }} />
                )}
                <div className="grow">
                  <div>
                    <strong>{srv.name || t('mcp.unnamed')}</strong>
                    <span className="badge" style={{ marginLeft: 8 }}>
                      {srv.transport}
                    </span>
                    {conn && !conn.error && (
                      <span className="badge ok" style={{ marginLeft: 6 }}>
                        {t('mcp.tools', { n: conn.tools.length })}
                      </span>
                    )}
                  </div>
                  <div className="mono">
                    {srv.transport === 'stdio'
                      ? [srv.command, ...(srv.args ?? [])].join(' ')
                      : srv.url}
                  </div>
                </div>
                {conn ? (
                  <button className="ghost" onClick={() => void disconnect(srv)}>
                    {t('mcp.disconnect')}
                  </button>
                ) : (
                  <button
                    className="ghost"
                    disabled={busy === srv.id}
                    onClick={() => void connect(srv)}
                  >
                    {busy === srv.id ? (
                      <RefreshCw size={13} className="spin" />
                    ) : (
                      t('mcp.connect')
                    )}
                  </button>
                )}
                <button className="ghost" onClick={() => setEditing(srv)}>
                  {t('mcp.edit')}
                </button>
                <button className="ghost danger" onClick={() => void remove(srv)}>
                  <Trash2 size={14} />
                </button>
              </div>

              {rawErr && info && (
                <div className="mcp-error-box">
                  <AlertCircle size={13} className="mcp-error-icon" />
                  <div className="mcp-error-body">
                    <div className="mcp-error-title">{t(`mcp.err.${info.kind}`)}</div>
                    <div className="mcp-error-detail mono">{info.detail}</div>
                  </div>
                  <div className="mcp-error-actions">
                    <button
                      className="ghost"
                      onClick={() => void navigator.clipboard.writeText(rawErr).catch(() => undefined)}
                      title={t('common.copy')}
                    >
                      <Copy size={12} />
                    </button>
                    {!conn && (
                      <button
                        className="ghost"
                        disabled={busy === srv.id}
                        onClick={() => void connect(srv)}
                      >
                        <RefreshCw size={12} className={busy === srv.id ? 'spin' : ''} />
                        {t('chat.retryNow')}
                      </button>
                    )}
                    <button
                      className="ghost"
                      onClick={() => setMcpError(srv.id, null)}
                      title={t('common.close')}
                    >
                      <X size={12} />
                    </button>
                  </div>
                </div>
              )}

              {/* 连上了但一个工具都没拿到：多半是地址不对或权限不足，
                  光显示"已连接 0 工具"用户会以为好了 */}
              {conn && !rawErr && conn.tools.length === 0 && (
                <div className="mcp-warn-box">
                  <AlertCircle size={13} className="mcp-warn-icon" />
                  <span>{t('mcp.noTools')}</span>
                </div>
              )}

              {conn && conn.tools.length > 0 && (
                <div style={{ marginTop: 10, display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                  {conn.tools.map((t) => {
                    // 找出这个工具的暴露名
                    let exposed = t.name;
                    for (const [name, route] of namespace) {
                      if (route.serverId === srv.id && route.toolName === t.name) exposed = name;
                    }
                    return (
                      <span className="badge" key={t.name} title={t.description}>
                        {exposed}
                      </span>
                    );
                  })}
                </div>
              )}
            </div>
          );
        })}
      </div>

      {editing && (
        <McpEditor
          initial={editing}
          onSave={async (cfg) => {
            const exists = servers.some((s) => s.id === cfg.id);
            const next = exists
              ? servers.map((s) => (s.id === cfg.id ? cfg : s))
              : [...servers, cfg];
            await saveServers(next);
            setEditing(null);
            toast('success', t('mcp.saved'));
          }}
          onClose={() => setEditing(null)}
        />
      )}
    </div>
  );
}

function McpEditor({
  initial,
  onSave,
  onClose,
}: {
  initial: McpServerConfig;
  onSave: (c: McpServerConfig) => Promise<void>;
  onClose: () => void;
}) {
  const t = useT();
  const [draft, setDraft] = useState<McpServerConfig>(initial);
  const [argsText, setArgsText] = useState((initial.args ?? []).join(' '));
  const [envText, setEnvText] = useState(
    Object.entries(initial.env ?? {})
      .map(([k, v]) => `${k}=${v}`)
      .join('\n'),
  );
  const [headersText, setHeadersText] = useState(
    Object.entries(initial.headers ?? {})
      .map(([k, v]) => `${k}: ${v}`)
      .join('\n'),
  );
  /** 从 JSON 导入的原始文本 */
  const [jsonText, setJsonText] = useState('');
  const [jsonError, setJsonError] = useState<string | null>(null);
  /** npx / uvx 类意图用的包名 */
  const [pkgName, setPkgName] = useState('');
  /** runner 四选 */
  const [runner, setRunner] = useState<'npx' | 'uvx' | 'pnpm' | 'bunx'>('npx');
  /** 当前选中的意图 */
  const [intent, setIntent] = useState<'npm' | 'uvx' | 'script' | 'remote' | 'manual' | null>(
    null,
  );

  const set = <K extends keyof McpServerConfig>(k: K, v: McpServerConfig[K]) =>
    setDraft((d) => ({ ...d, [k]: v }));

  const applyPreset = (cfg: Partial<McpServerConfig>) => {
    const merged = { ...draft, ...cfg };
    setDraft(merged);
    setArgsText((merged.args ?? []).join(' '));
  };

  /** 从 JSON 导入：接受 {mcpServers:{name:{command,args,env}}} 或单个服务器对象 */
  const importJson = () => {
    setJsonError(null);
    try {
      const raw = JSON.parse(jsonText) as Record<string, unknown>;

      // 形如 {"mcpServers": {"fs": {...}}}
      const holder = (raw.mcpServers ?? raw) as Record<string, Record<string, unknown>>;
      const firstKey = Object.keys(holder)[0];
      if (!firstKey) throw new Error(t('mcp.jsonEmpty'));
      const entry = holder[firstKey] ?? {};

      const url = typeof entry.url === 'string' ? entry.url : '';
      const command = typeof entry.command === 'string' ? entry.command : '';
      const transport = url
        ? String(entry.type ?? '').includes('sse')
          ? 'sse'
          : 'http'
        : 'stdio';

      const merged: McpServerConfig = {
        ...draft,
        name: String(entry.name ?? firstKey),
        transport: transport as McpServerConfig['transport'],
        command,
        args: Array.isArray(entry.args) ? entry.args.map(String) : [],
        env: (entry.env as Record<string, string>) ?? {},
        url,
        headers: (entry.headers as Record<string, string>) ?? {},
      };
      setDraft(merged);
      setArgsText((merged.args ?? []).join(' '));
      setEnvText(
        Object.entries(merged.env ?? {})
          .map(([k, v]) => `${k}=${v}`)
          .join('\n'),
      );
      setHeadersText(
        Object.entries(merged.headers ?? {})
          .map(([k, v]) => `${k}: ${v}`)
          .join('\n'),
      );
    } catch (e) {
      setJsonError(e instanceof Error ? e.message : String(e));
    }
  };

  /** 按 runner + 包名生成启动命令 */
  const applyRunner = () => {
    const pkg = pkgName.trim();
    if (!pkg) return;
    const cmd =
      runner === 'npx'
        ? 'npx'
        : runner === 'uvx'
          ? 'uvx'
          : runner === 'pnpm'
            ? 'pnpm'
            : 'bunx';
    const args =
      runner === 'pnpm' ? ['dlx', pkg] : runner === 'npx' ? ['-y', pkg] : [pkg];
    applyPreset({ transport: 'stdio', command: cmd, args });
  };

  const save = () => {
    const args = argsText.trim() ? argsText.trim().split(/\s+/) : [];
    const env: Record<string, string> = {};
    for (const line of envText.split('\n')) {
      const idx = line.indexOf('=');
      if (idx > 0) env[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
    }
    const headers: Record<string, string> = {};
    for (const line of headersText.split('\n')) {
      const idx = line.indexOf(':');
      if (idx > 0) headers[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
    }
    void onSave({ ...draft, args, env, headers });
  };

  return (
    <div className="modal-mask" onClick={onClose}>
      <div
        className="modal mcp-editor"
        style={{ width: 600 }}
        onClick={(e) => e.stopPropagation()}
      >
        <h3>{t('mcp.title')}</h3>
        <div className="modal-desc">{t('mcp.desc')}</div>

        <div style={{ display: 'grid', gap: 10 }}>
          <label>
            <div style={{ fontSize: 12, color: 'var(--text-dim)', marginBottom: 3 }}>{t('models.name')}</div>
            <input value={draft.name} onChange={(e) => set('name', e.target.value)} placeholder={t('mcp.namePlaceholder')} />
          </label>

          <label>
            <div style={{ fontSize: 12, color: 'var(--text-dim)', marginBottom: 3 }}>{t('mcp.transport')}</div>
            <select
              value={draft.transport}
              onChange={(e) => set('transport', e.target.value as McpTransport)}
            >
              <option value="stdio">{t('mcp.transportStdio')}</option>
              <option value="sse">{t('mcp.transportSse')}</option>
              <option value="http">{t('mcp.transportHttp')}</option>
            </select>
          </label>

          {draft.transport === 'stdio' ? (
            <>
              <div>
                <div style={{ fontSize: 12, color: 'var(--text-dim)', marginBottom: 6 }}>
                  {t('mcp.examples')}
                </div>
                <div className="mcp-examples">
                  {EXAMPLES.map((ex) => {
                    const cmd = `${ex.command} ${ex.args.join(' ')}`;
                    return (
                      <div className="mcp-example" key={ex.name}>
                        <div className="mcp-example-head">
                          <strong>{ex.name}</strong>
                          <button
                            className="ghost"
                            style={{ marginLeft: 'auto', fontSize: 11, padding: '1px 7px' }}
                            onClick={() => void navigator.clipboard.writeText(cmd)}
                            title={t('common.copy')}
                          >
                            {t('common.copy')}
                          </button>
                        </div>
                        <div className="mcp-example-note">{ex.noteKey ? t(ex.noteKey) : ex.note}</div>
                        <code className="mcp-example-cmd">{cmd}</code>
                      </div>
                    );
                  })}
                </div>
                <div className="section-hint" style={{ marginTop: 6 }}>
                  {t('mcp.caseHint')}
                </div>
              </div>

              {/* 意图卡：先选「要接什么」，再填细节 */}
              <div>
                <div className="wizard-title">{t('mcp.intent')}</div>
                <div className="intent-grid">
                  {(
                    [
                      ['npm', 'mcp.intentNpm'],
                      ['uvx', 'mcp.intentUvx'],
                      ['script', 'mcp.intentScript'],
                      ['remote', 'mcp.intentRemote'],
                      ['manual', 'mcp.intentManual'],
                    ] as const
                  ).map(([id, key]) => (
                    <button
                      key={id}
                      className={`intent-card${intent === id ? ' active' : ''}`}
                      onClick={() => {
                        setIntent(id);
                        if (id === 'remote') set('transport', 'http');
                        if (id === 'manual') set('transport', 'stdio');
                      }}
                    >
                      {t(key)}
                    </button>
                  ))}
                </div>
              </div>

              {/* npm / uvx：runner 四选 + 包名 */}
              {(intent === 'npm' || intent === 'uvx') && (
                <div>
                  <div className="wizard-title">{t('mcp.runner')}</div>
                  <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
                    <select
                      value={runner}
                      onChange={(e) =>
                        setRunner(e.target.value as 'npx' | 'uvx' | 'pnpm' | 'bunx')
                      }
                      style={{ width: 120 }}
                    >
                      <option value="npx">npx</option>
                      <option value="uvx">uvx</option>
                      <option value="pnpm">pnpm dlx</option>
                      <option value="bunx">bunx</option>
                    </select>
                    <input
                      value={pkgName}
                      onChange={(e) => setPkgName(e.target.value)}
                      placeholder={t('mcp.pkgPlaceholder')}
                      style={{ flex: 1, minWidth: 180 }}
                    />
                    <button className="ghost" onClick={applyRunner} disabled={!pkgName.trim()}>
                      {t('mcp.applyRunner')}
                    </button>
                  </div>
                  {draft.command && (
                    <div className="wizard-preview">
                      <span className="mono">
                        {draft.command} {(draft.args ?? []).join(' ')}
                      </span>
                    </div>
                  )}
                </div>
              )}

              {/* 从 JSON 导入 */}
              <div>
                <div className="wizard-title">{t('mcp.jsonImport')}</div>
                <textarea
                  value={jsonText}
                  onChange={(e) => setJsonText(e.target.value)}
                  placeholder={'{\n  "mcpServers": {\n    "fs": {\n      "command": "npx",\n      "args": ["-y", "@modelcontextprotocol/server-filesystem", "."]\n    }\n  }\n}'}
                  rows={4}
                  style={{ width: '100%', fontFamily: 'ui-monospace, monospace', fontSize: 12 }}
                />
                <div style={{ display: 'flex', gap: 6, marginTop: 6, alignItems: 'center' }}>
                  <button className="ghost" onClick={importJson} disabled={!jsonText.trim()}>
                    {t('mcp.parseJson')}
                  </button>
                  <button
                    className="ghost"
                    onClick={() =>
                      void navigator.clipboard
                        .readText()
                        .then((txt) => setJsonText(txt))
                        .catch(() => undefined)
                    }
                  >
                    {t('mcp.paste')}
                  </button>
                  {jsonError && (
                    <span style={{ color: 'var(--err)', fontSize: 12 }}>{jsonError}</span>
                  )}
                </div>
              </div>
              <label>
                <div style={{ fontSize: 12, color: 'var(--text-dim)', marginBottom: 3 }}>{t('mcp.command')}</div>
                <input
                  value={draft.command ?? ''}
                  onChange={(e) => set('command', e.target.value)}
                  placeholder={t('mcp.commandPlaceholder')}
                />
              </label>
              <label>
                <div style={{ fontSize: 12, color: 'var(--text-dim)', marginBottom: 3 }}>
                  {t('mcp.args')}
                </div>
                <input
                  value={argsText}
                  onChange={(e) => setArgsText(e.target.value)}
                  placeholder="-y @modelcontextprotocol/server-memory"
                />
              </label>
              <label>
                <div style={{ fontSize: 12, color: 'var(--text-dim)', marginBottom: 3 }}>
                  {t('mcp.env')}
                </div>
                <textarea
                  rows={2}
                  value={envText}
                  onChange={(e) => setEnvText(e.target.value)}
                />
              </label>
              <label>
                <div style={{ fontSize: 12, color: 'var(--text-dim)', marginBottom: 3 }}>
                  {t('mcp.cwd')}
                </div>
                <input value={draft.cwd ?? ''} onChange={(e) => set('cwd', e.target.value)} />
              </label>
            </>
          ) : (
            <>
              <label>
                <div style={{ fontSize: 12, color: 'var(--text-dim)', marginBottom: 3 }}>{t('mcp.url')}</div>
                <input
                  value={draft.url ?? ''}
                  onChange={(e) => set('url', e.target.value)}
                  placeholder="https://example.com/sse"
                />
              </label>
              <label>
                <div style={{ fontSize: 12, color: 'var(--text-dim)', marginBottom: 3 }}>
                  {t('mcp.headers')}
                </div>
                <textarea
                  rows={2}
                  value={headersText}
                  onChange={(e) => setHeadersText(e.target.value)}
                  placeholder="Authorization: Bearer xxx"
                />
              </label>
            </>
          )}
        </div>

        <div className="modal-actions">
          <button onClick={onClose}>{t('common.cancel')}</button>
          <button className="primary" onClick={save} disabled={!draft.name.trim()}>
            {t('common.save')}
          </button>
        </div>
      </div>
    </div>
  );
}
