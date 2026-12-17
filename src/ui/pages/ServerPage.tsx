import { useCallback, useEffect, useState } from 'react';
import { useApp } from '@/state/store';
import { useT } from '@/ui/i18n';
import { t as i18nT } from '@/core/i18n';
import { logInfo } from '@/core/log';
import { OnlineSection } from '@/ui/components/OnlineSection';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { Play, Square, RefreshCw, Server, Copy, Check, Globe, Plus, Trash2 } from 'lucide-react';

interface Env<T> {
  ok: boolean;
  data: T | null;
  error: string | null;
}

interface ServerStatus {
  running: boolean;
  port: number;
  bind_all: boolean;
}

interface OnlineStatus {
  running: boolean;
  port: number;
  connections: number;
}

interface ApiConfig {
  enabled: boolean;
  port: number;
  bind_all: boolean;
  token: string;
  enable_openai: boolean;
  enable_anthropic: boolean;
  allowed_model_ids: string[];
  upstream_base_url: string;
  upstream_api_key: string;
  upstream_model: string;
  upstream_protocol: string;
  use_agent: boolean;
  memory_mode: 'none' | 'isolated' | 'shared';
  enable_search: boolean;
  skill_names: string[];
  mcp_server_ids: string[];
}

const DEFAULT_API: ApiConfig = {
  enabled: false,
  port: 1228,
  bind_all: false,
  token: '',
  enable_openai: true,
  enable_anthropic: true,
  allowed_model_ids: [],
  upstream_base_url: '',
  upstream_api_key: '',
  upstream_model: '',
  upstream_protocol: 'openai',
  use_agent: false,
  memory_mode: 'none',
  enable_search: false,
  skill_names: [],
  mcp_server_ids: [],
};

async function call<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  const res = await invoke<Env<T>>(cmd, args);
  if (!res.ok) throw new Error(res.error ?? i18nT('server.cmdFailed', { cmd }));
  return res.data as T;
}

export function ServerPage() {
  const toast = useApp((s) => s.toast);
  const modelCards = useApp((s) => s.modelCards);
  const settings = useApp((s) => s.settings);
  const skills = useApp((s) => s.skills);
  const workspaceSkills = skills.filter((x) => x.valid);
  const t = useT();

  const [cfg, setCfg] = useState<ApiConfig>(DEFAULT_API);
  const [status, setStatus] = useState<ServerStatus>({ running: false, port: 0, bind_all: false });
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [confirmBindAll, setConfirmBindAll] = useState(false);
  /** 在线服务配置 */
  /** 对外 API 服务：随应用启动 */
  const [apiAutoStart, setApiAutoStart] = useState(false);

  const [onlineCfg, setOnlineCfg] = useState<{
    enabled: boolean;
    port: number;
    token: string;
    allowlist: unknown[];
    local_no_token: boolean;
    auto_start?: boolean;
  }>({ enabled: false, port: 1229, token: '', allowlist: [], local_no_token: false, auto_start: false });

  // 读回上次的配置：服务页关掉再进不该丢，托盘也需要它在后台启停
  useEffect(() => {
    void (async () => {
      try {
        // 注意：必须用 call 解信封。直接 invoke 拿到的是 { ok, data, error }，
        // 拿它去 JSON.parse 会抛错、被 catch 吞掉 —— 表现就是「配置永远读不回来」。
        const raw = await call<string>('store_read', { key: 'server_cfg' });
        if (!raw) return;
        const saved = JSON.parse(raw) as {
          api?: typeof cfg;
          online?: typeof onlineCfg;
        };
        if (saved.api) {
          setCfg({ ...cfg, ...saved.api });
          setApiAutoStart(!!(saved.api as { auto_start?: boolean }).auto_start);
        }
        if (saved.online) {
          setOnlineCfg({ ...onlineCfg, ...saved.online });
          // 输入框各自有独立 state，也要跟着回填，
          // 否则显示为空、点启动会被「必须设置令牌」挡下
          if (saved.online.port) setOnlinePort(saved.online.port);
          if (saved.online.token) setOnlineToken(saved.online.token);
        }
      } catch {
        // 首次运行没有存档，正常
      }
    })();
    // 只在挂载时读一次
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /** 把当前配置写回，供托盘和下次启动使用 */
  const persist = async (nextApi?: typeof cfg, nextOnline?: typeof onlineCfg) => {
    try {
      await call<boolean>('store_write', {
        key: 'server_cfg',
        value: JSON.stringify({
          api: { ...(nextApi ?? cfg), auto_start: apiAutoStart },
          online: {
            ...(nextOnline ?? onlineCfg),
            auto_start: onlineCfg.auto_start ?? false,
          },
        }),
      });
    } catch {
      // 存不下不影响本次使用
    }
  };

  // 在线访问
  const [onlinePort, setOnlinePort] = useState(2002);
  const [onlineToken, setOnlineToken] = useState('');
  const [onlineStatus, setOnlineStatus] = useState<OnlineStatus>({
    running: false,
    port: 0,
    connections: 0,
  });
  const [onlineBusy, setOnlineBusy] = useState(false);

  const refreshStatus = useCallback(async () => {
    try {
      setStatus(await call<ServerStatus>('api_server_status'));
    } catch {
      // 状态查询失败不影响页面
    }
    try {
      setOnlineStatus(await call<OnlineStatus>('online_status'));
    } catch {
      // 同上
    }
  }, []);

  // 取本机局域网地址：让别人填 URL 时不用自己去 ipconfig 里找
  useEffect(() => {
    void (async () => {
      try {
        setLanIps(await call<string[]>('local_ipv4'));
      } catch {
        setLanIps([]);
      }
    })();
  }, []);

  useEffect(() => {
    void refreshStatus();
    const first = modelCards[0];
    if (first) {
      setCfg((c) => ({
        ...c,
        upstream_base_url: c.upstream_base_url || first.baseUrl,
        upstream_api_key: c.upstream_api_key || first.apiKey,
        upstream_model: c.upstream_model || first.modelId,
        upstream_protocol: first.protocol === 'anthropic' ? 'anthropic' : 'openai',
      }));
    }
  }, [refreshStatus, modelCards]);

  // 托盘菜单可以直接开关服务，这里订阅状态变更事件，保证两边显示一致
  useEffect(() => {
    let alive = true;
    let un: (() => void) | undefined;
    void listen('server://changed', () => {
      if (!alive) return;
      // 记一条日志：排查"两边显示不一致"时，能直接在日志页看到
      // 事件有没有到达、到达了几次。
      logInfo('server', '收到服务状态变更事件，已刷新本地状态');
      void refreshStatus();
    }).then((fn) => {
      un = fn;
      if (!alive) fn();
    });
    return () => {
      alive = false;
      un?.();
    };
  }, [refreshStatus]);

  /** 本机局域网地址（开启「绑定全部网卡」时展示给用户） */
  const [lanIps, setLanIps] = useState<string[]>([]);

  // 两个功能放两个标签页：它们除了"都要开个端口"之外没有共同点，
  // 堆在一页里既长又容易改错对象（之前就把在线服务的令牌当成 API 的）
  const [tab, setTab] = useState<'api' | 'online'>('api');

  /** 白名单里手动输入的模型 id */
  const [newModelId, setNewModelId] = useState('');

  const addModelId = async () => {
    const id = newModelId.trim();
    if (!id) return;
    if (cfg.allowed_model_ids.includes(id)) {
      setNewModelId('');
      return;
    }
    const next = [...cfg.allowed_model_ids, id];
    set('allowed_model_ids', next);
    setNewModelId('');
    await persist({ ...cfg, allowed_model_ids: next }, onlineCfg);
  };

  const set = <K extends keyof ApiConfig>(k: K, v: ApiConfig[K]) =>
    setCfg((c) => ({ ...c, [k]: v }));

  const start = async () => {
    if (!cfg.token.trim()) {
      toast('error', t('server.needToken'));
      return;
    }
    setBusy(true);
    try {
      // 先把配置存下来，托盘与下次启动都用这一份
      await persist(cfg, onlineCfg);
      const st = await call<ServerStatus>('api_server_start', { config: cfg });
      setStatus(st);
      toast('success', t('server.running', { port: st.port }));
    } catch (e) {
      toast('error', e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const stop = async () => {
    setBusy(true);
    try {
      const st = await call<ServerStatus>('api_server_stop');
      setStatus(st);
      toast('info', t('server.stopped'));
    } catch (e) {
      toast('error', e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const startOnline = async () => {
    if (!onlineToken.trim()) {
      toast('error', t('server.needToken'));
      return;
    }
    setOnlineBusy(true);
    try {
      // 保留已有的访客白名单！
      //
      // 原来这里传的是 allowlist: []，于是每次点「启动」都会把
      // server_cfg.json 里的白名单冲掉 —— 已分配的令牌全没了，
      // 访客下一次打开就是 invalid token。
      let allowlist: unknown[] = [];
      let localNoToken = false;
      try {
        const raw = await call<string>('store_read', { key: 'server_cfg' });
        const saved = raw
          ? (JSON.parse(raw) as { online?: { allowlist?: unknown[]; local_no_token?: boolean } })
          : {};
        allowlist = saved?.online?.allowlist ?? [];
        localNoToken = saved?.online?.local_no_token ?? false;
      } catch {
        // 读不到就按空处理，不影响启动
      }
      await persist(cfg, {
        enabled: true,
        port: onlinePort,
        token: onlineToken,
        allowlist,
        local_no_token: localNoToken,
      });
      const st = await call<OnlineStatus>('online_start', {
        // 在线访问不需要上游配置：Agent 在桌面端跑，用的是同一套模型卡与工具
        // 沙盒目录由后端从数据根推导，页面不参与决定
        // 白名单由访客卡片自己维护（online_set_allowlist），这里不覆盖
        config: {
          enabled: true,
          port: onlinePort,
          token: onlineToken,
          allowlist: [],
          local_no_token: onlineCfg.local_no_token,
        },
      });
      setOnlineStatus(st);
      toast('success', t('server.running', { port: st.port }));
    } catch (e) {
      toast('error', e instanceof Error ? e.message : String(e));
    } finally {
      setOnlineBusy(false);
    }
  };

  const stopOnline = async () => {
    setOnlineBusy(true);
    try {
      const st = await call<OnlineStatus>('online_stop');
      setOnlineStatus(st);
      toast('info', t('server.stopped'));
    } catch (e) {
      toast('error', e instanceof Error ? e.message : String(e));
    } finally {
      setOnlineBusy(false);
    }
  };

  const genToken = (apply: (v: string) => void) => {
    const bytes = new Uint8Array(24);
    crypto.getRandomValues(bytes);
    const hex = [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
    apply(`rk_${hex}`);
  };

  const copyToken = async (value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      toast('error', t('common.copied'));
    }
  };

  /** 点一下 /health，确认服务真的活着（而不是只看开关状态） */
  const testHealth = async () => {
    const url = `${base}/health`;
    try {
      const res = await call<{ status: number; body: string }>('http_request', {
        method: 'GET',
        url,
        headers: {},
        body: '',
        timeoutSecs: 5,
      });
      if (res.status >= 200 && res.status < 300) {
        toast('success', `HTTP ${res.status} · ${res.body.slice(0, 120)}`);
      } else {
        toast('error', `HTTP ${res.status} · ${res.body.slice(0, 120)}`);
      }
    } catch (e) {
      toast('error', e instanceof Error ? e.message : String(e));
    }
  };

  const base = `http://127.0.0.1:${status.running ? status.port : cfg.port}`;
  const onlineUrl = `http://127.0.0.1:${onlineStatus.running ? onlineStatus.port : onlinePort}/`;

  return (
    <div className="page">
      <div className="page-inner">
        <h1>{t('server.title')}</h1>
        <div className="sub">{t('server.sub')}</div>

        <div className="tabs">
          <button className={`tab${tab === 'api' ? ' on' : ''}`} onClick={() => setTab('api')}>
            <Server size={13} style={{ verticalAlign: -2, marginRight: 5 }} />
            {t('server.apiService')}
          </button>
          <button
            className={`tab${tab === 'online' ? ' on' : ''}`}
            onClick={() => setTab('online')}
          >
            <Globe size={13} style={{ verticalAlign: -2, marginRight: 5 }} />
            {t('server.onlineService')}
          </button>
        </div>

        {tab === 'api' && (
          <>
        <section className="section">
          <h3>{t('server.status')}</h3>
          <div className="list-card">
            <Server size={15} style={{ opacity: 0.6 }} />
            <div className="grow">
              <div>
                {status.running ? (
                  <span style={{ color: 'var(--ok)' }}>
                    {t('server.running', { port: status.port })}
                  </span>
                ) : (
                  <span style={{ color: 'var(--text-faint)' }}>{t('server.stopped')}</span>
                )}
                {status.running && status.bind_all && (
                  <span className="badge" style={{ marginLeft: 8, color: 'var(--warn)' }}>
                    {t('server.bindAll')}
                  </span>
                )}
              </div>
              <div className="mono">{base}</div>
            </div>
            <button onClick={() => void refreshStatus()} title={t('common.refresh')}>
              <RefreshCw size={13} />
            </button>
            {status.running ? (
              <button className="danger" onClick={() => void stop()} disabled={busy}>
                <Square size={13} style={{ verticalAlign: -2, marginRight: 4 }} />
                {t('server.stop')}
              </button>
            ) : (
              <button className="primary" onClick={() => void start()} disabled={busy}>
                <Play size={13} style={{ verticalAlign: -2, marginRight: 4 }} />
                {t('server.start')}
              </button>
            )}
          </div>
        </section>

        <section className="section">
          <h3>{t('server.port')}</h3>
          <div className="field">
            <div className="label">{t('server.port')}</div>
            <div className="control">
              <input
                type="number"
                value={cfg.port}
                onChange={(e) => set('port', Number(e.target.value))}
              />
            </div>
          </div>
          <div className="field">
            <div>
              <div className="label">{t('server.bindAll')}</div>
              <div className="desc">{t('server.bindAllHint')}</div>
            </div>
            <div className="control">
              <button
                className={`switch ${cfg.bind_all ? 'on' : ''}`}
                onClick={() => {
                  // 关闭是安全的，直接生效；打开要二次确认
                  if (cfg.bind_all) {
                    set('bind_all', false);
                  } else {
                    setConfirmBindAll(true);
                  }
                }}
              />
            </div>
          </div>
          {cfg.bind_all && lanIps.length > 0 && (
            <div className="field">
              <div>
                <div className="label">{t('server.lanAddress')}</div>
                <div className="desc">{t('server.lanAddressHint')}</div>
              </div>
              <div className="control">
                <div className="section-hint" style={{ textAlign: 'left' }}>
                  {lanIps.map((ip) => (
                    <div key={ip} className="mono">
                      http://{ip}:{cfg.port}
                    </div>
                  ))}
                </div>
              </div>
            </div>
          )}
          <div className="field">
            <div>
              <div className="label">{t('server.autoStart')}</div>
              <div className="desc">{t('server.apiAutoStartHint')}</div>
            </div>
            <div className="control">
              <button
                className={`switch ${apiAutoStart ? 'on' : ''}`}
                onClick={() => {
                  const next = !apiAutoStart;
                  setApiAutoStart(next);
                  void call<boolean>('store_write', {
                    key: 'server_cfg',
                    value: JSON.stringify({
                      api: { ...cfg, auto_start: next },
                      online: onlineCfg,
                    }),
                  });
                }}
              />
            </div>
          </div>

          <div className="field">
            <div>
              <div className="label">{t('server.token')}</div>
              <div className="desc">{t('server.tokenHint')}</div>
            </div>
            <div className="control" style={{ display: 'flex', gap: 6 }}>
              <input
                value={cfg.token}
                onChange={(e) => set('token', e.target.value)}
                placeholder="rk_..."
              />
              <button onClick={() => genToken((v) => set('token', v))} title={t('server.generate')}>
                {t('server.generate')}
              </button>
              <button onClick={() => void copyToken(cfg.token)} title={t('common.copy')}>
                {copied ? <Check size={13} /> : <Copy size={13} />}
              </button>
            </div>
          </div>
        </section>

        <section className="section">
          <h3>{t('server.endpoints')}</h3>
          <div className="field">
            <div>
              <div className="label">OpenAI</div>
              <div className="desc">POST {base}/v1/chat/completions</div>
            </div>
            <div className="control">
              <button
                className={`switch ${cfg.enable_openai ? 'on' : ''}`}
                onClick={() => set('enable_openai', !cfg.enable_openai)}
              />
            </div>
          </div>
          <div className="field">
            <div>
              <div className="label">Anthropic</div>
              <div className="desc">POST {base}/v1/messages</div>
            </div>
            <div className="control">
              <button
                className={`switch ${cfg.enable_anthropic ? 'on' : ''}`}
                onClick={() => set('enable_anthropic', !cfg.enable_anthropic)}
              />
            </div>
          </div>
          <div className="field">
            <div className="label">{t('common.test')}</div>
            <div className="desc">GET {base}/health</div>
            <div className="control">
              <button className="ghost" onClick={() => void testHealth()}>
                <RefreshCw size={13} style={{ verticalAlign: -2, marginRight: 4 }} />
                {t('common.test')}
              </button>
            </div>
          </div>
        </section>

          </>
        )}

        {tab === 'online' && (
          <>
        <section className="section">
          <h3>
            <Globe size={13} style={{ verticalAlign: -2, marginRight: 4 }} />
            {t('online.title')}
          </h3>
          <div className="sub" style={{ marginTop: -6, marginBottom: 12 }}>
            {t('online.sub')}
          </div>

          <div className="list-card">
            <Globe size={15} style={{ opacity: 0.6 }} />
            <div className="grow">
              <div>
                {onlineStatus.running ? (
                  <span style={{ color: 'var(--ok)' }}>
                    {t('server.running', { port: onlineStatus.port })}
                  </span>
                ) : (
                  <span style={{ color: 'var(--text-faint)' }}>{t('server.stopped')}</span>
                )}
              </div>
              <div className="mono">{onlineUrl}</div>
            </div>
            {onlineStatus.running ? (
              <button className="danger" onClick={() => void stopOnline()} disabled={onlineBusy}>
                <Square size={13} style={{ verticalAlign: -2, marginRight: 4 }} />
                {t('server.stop')}
              </button>
            ) : (
              <button className="primary" onClick={() => void startOnline()} disabled={onlineBusy}>
                <Play size={13} style={{ verticalAlign: -2, marginRight: 4 }} />
                {t('server.start')}
              </button>
            )}
            {/* 一键在浏览器打开：自动带上令牌，不用手动粘贴 */}
            <button
              className="ghost"
              title={t('server.openInBrowser')}
              onClick={() => {
                void (async () => {
                  // 白名单里如果给 127.0.0.1 分配了专属令牌，就得用它 ——
                  // 用全局令牌开出来会被判 invalid token（已实测踩到）
                  let tok = onlineToken;
                  try {
                    const raw = await call<string>('store_read', { key: 'server_cfg' });
                    const saved = raw
                      ? (JSON.parse(raw) as {
                          online?: { allowlist?: Array<{ ip?: string; token?: string }> };
                        })
                      : {};
                    const mine = (saved?.online?.allowlist ?? []).find(
                      (v) => v.ip === '127.0.0.1',
                    );
                    if (mine?.token) tok = mine.token;
                  } catch {
                    // 读不到就用输入框里的
                  }
                  const port = onlineStatus.running ? onlineStatus.port : onlinePort;
                  const url = `http://127.0.0.1:${port}/#token=${encodeURIComponent(tok)}`;
                  await call('open_url_external', { url });
                })().catch((e: unknown) =>
                  toast('error', e instanceof Error ? e.message : String(e)),
                );
              }}
              disabled={!onlineToken.trim()}
            >
              <Globe size={13} style={{ verticalAlign: -2, marginRight: 4 }} />
              {t('server.open')}
            </button>
          </div>

          <div className="field">
            <div className="label">{t('server.port')}</div>
            <div className="control">
              <input
                type="number"
                value={onlinePort}
                onChange={(e) => setOnlinePort(Number(e.target.value))}
              />
            </div>
          </div>
          <div className="field">
            <div>
              <div className="label">{t('server.localNoToken')}</div>
              <div className="desc">
                {t('server.localNoTokenHint')}
              </div>
            </div>
            <div className="control">
              <button
                className={`switch ${onlineCfg.local_no_token ? 'on' : ''}`}
                onClick={() => {
                  const next = { ...onlineCfg, local_no_token: !onlineCfg.local_no_token };
                  setOnlineCfg(next);
                  void persist(cfg, {
                    enabled: onlineStatus.running,
                    port: onlinePort,
                    token: onlineToken,
                    allowlist: (next.allowlist ?? []) as unknown[],
                    local_no_token: next.local_no_token,
                  });
                }}
              />
            </div>
          </div>

          <div className="field">
            <div>
              <div className="label">{t('server.autoStart')}</div>
              <div className="desc">{t('server.onlineAutoStartHint')}</div>
            </div>
            <div className="control">
              <button
                className={`switch ${onlineCfg.auto_start ? 'on' : ''}`}
                onClick={() => {
                  const next = { ...onlineCfg, auto_start: !onlineCfg.auto_start };
                  setOnlineCfg(next);
                  void persist(cfg, {
                    enabled: onlineStatus.running,
                    port: onlinePort,
                    token: onlineToken,
                    allowlist: (next.allowlist ?? []) as unknown[],
                    local_no_token: next.local_no_token,
                    auto_start: next.auto_start,
                  });
                }}
              />
            </div>
          </div>

          <div className="field">
            <div>
              <div className="label">{t('server.token')}</div>
              <div className="desc">{t('online.tokenHint')}</div>
            </div>
            <div className="control" style={{ display: 'flex', gap: 6 }}>
              <input
                value={onlineToken}
                onChange={(e) => setOnlineToken(e.target.value)}
                placeholder="rk_..."
              />
              <button onClick={() => genToken(setOnlineToken)} title={t('server.generate')}>
                {t('server.generate')}
              </button>
            </div>
          </div>
        

          <OnlineSection />

          <div className="section-hint" style={{ marginTop: 10 }}>
            {t('server.onlineUsesCards')}
          </div>
        </section>
          </>
        )}



        {tab === 'api' && (
          <>
        <section className="section">
          <h3>{t('server.agentMode')}</h3>
          <div className="sub" style={{ marginTop: -6, marginBottom: 12 }}>
            {t('server.agentModeHint')}
          </div>

          <div className="field">
            <div>
              <div className="label">{t('server.useAgent')}</div>
              <div className="desc">{t('server.useAgentHint')}</div>
            </div>
            <div className="control">
              <button
                className={`switch ${cfg.use_agent ? 'on' : ''}`}
                onClick={() => set('use_agent', !cfg.use_agent)}
              />
            </div>
          </div>

          {!cfg.use_agent ? (
            <div className="empty-inline">{t('server.agentOff')}</div>
          ) : (
            <>
              <div className="field">
                <div>
                  <div className="label">{t('server.memoryMode')}</div>
                  <div className="desc">{t('server.memoryModeHint')}</div>
                </div>
                <div className="control">
                  <select
                    value={cfg.memory_mode}
                    onChange={(e) =>
                      set('memory_mode', e.target.value as 'none' | 'isolated' | 'shared')
                    }
                    style={{ width: 200 }}
                  >
                    <option value="none">{t('server.memoryNone')}</option>
                    <option value="isolated">{t('server.memoryIsolated')}</option>
                    <option value="shared">{t('server.memoryShared')}</option>
                  </select>
                </div>
              </div>

              <div className="field">
                <div>
                  <div className="label">{t('server.agentSearch')}</div>
                  <div className="desc">{t('server.agentSearchHint')}</div>
                </div>
                <div className="control">
                  <button
                    className={`switch ${cfg.enable_search ? 'on' : ''}`}
                    onClick={() => set('enable_search', !cfg.enable_search)}
                  />
                </div>
              </div>

              <div className="field" style={{ alignItems: 'flex-start' }}>
                <div>
                  <div className="label">{t('server.agentSkills')}</div>
                  <div className="desc">{t('server.agentSkillsHint')}</div>
                </div>
                <div className="control" style={{ flex: 1 }}>
                  {workspaceSkills.length === 0 ? (
                    <span className="section-hint">{t('server.noSkills')}</span>
                  ) : (
                    <div className="chip-multi" style={{ justifyContent: 'flex-end' }}>
                      {workspaceSkills.map((sk) => {
                        const on = cfg.skill_names.includes(sk.name);
                        return (
                          <button
                            key={sk.name}
                            className={`chip-toggle${on ? ' on' : ''}`}
                            onClick={() =>
                              set(
                                'skill_names',
                                on
                                  ? cfg.skill_names.filter((x) => x !== sk.name)
                                  : [...cfg.skill_names, sk.name],
                              )
                            }
                          >
                            <span className="chip-dot" />
                            {sk.name}
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>
              </div>

              <div className="field" style={{ alignItems: 'flex-start' }}>
                <div>
                  <div className="label">{t('server.agentMcp')}</div>
                  <div className="desc">{t('server.agentMcpHint')}</div>
                </div>
                <div className="control" style={{ flex: 1 }}>
                  {settings.mcpServers.length === 0 ? (
                    <span className="section-hint">{t('server.noMcp')}</span>
                  ) : (
                    <div className="chip-multi" style={{ justifyContent: 'flex-end' }}>
                      {settings.mcpServers.map((m) => {
                        const on = cfg.mcp_server_ids.includes(m.id);
                        return (
                          <button
                            key={m.id}
                            className={`chip-toggle${on ? ' on' : ''}`}
                            onClick={() =>
                              set(
                                'mcp_server_ids',
                                on
                                  ? cfg.mcp_server_ids.filter((x) => x !== m.id)
                                  : [...cfg.mcp_server_ids, m.id],
                              )
                            }
                            title={m.transport}
                          >
                            <span className="chip-dot" />
                            {m.name || m.id}
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>
              </div>
            </>
          )}
        </section>

        <section className="section">
          <h3>{t('server.whitelist')}</h3>
          <div className="sub" style={{ marginTop: -6, marginBottom: 12 }}>
            {t('server.whitelistHint')}
          </div>

          {/* 已加入的模型：自由输入，不限来源 —— 上游模型 id 常常不等于
              模型卡里的 id，只能从卡片里挑会漏掉真正想放开的那一个 */}
          <div className="wl-list">
            {cfg.allowed_model_ids.length === 0 ? (
              <div className="section-hint">{t('server.whitelistOpen')}</div>
            ) : (
              cfg.allowed_model_ids.map((id) => (
                <div key={id} className="wl-row">
                  <span className="mono grow">{id}</span>
                  <button
                    className="ghost danger"
                    title={t('common.delete')}
                    onClick={() => {
                      const next = cfg.allowed_model_ids.filter((x) => x !== id);
                      set('allowed_model_ids', next);
                      void persist({ ...cfg, allowed_model_ids: next }, onlineCfg);
                    }}
                  >
                    <Trash2 size={12} />
                  </button>
                </div>
              ))
            )}

            <div className="wl-add">
              <input
                className="mono"
                value={newModelId}
                onChange={(e) => setNewModelId(e.target.value)}
                placeholder="deepseek-v4.1-flash"
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void addModelId();
                }}
              />
              <button
                className="ghost"
                onClick={() => void addModelId()}
                disabled={!newModelId.trim()}
                title={t('server.whitelistAdd')}
              >
                <Plus size={13} />
              </button>
            </div>

            {/* 模型卡里有的 id 一键加入，省得手打 */}
            {modelCards.length > 0 && (
              <div className="wl-suggest">
                {modelCards
                  .filter((c) => !cfg.allowed_model_ids.includes(c.modelId))
                  .map((c) => (
                    <button
                      key={c.id}
                      className="mini-tag"
                      title={c.modelId}
                      onClick={() => {
                        const next = [...cfg.allowed_model_ids, c.modelId];
                        set('allowed_model_ids', next);
                        void persist({ ...cfg, allowed_model_ids: next }, onlineCfg);
                      }}
                    >
                      + {c.modelId}
                    </button>
                  ))}
              </div>
            )}
          </div>

          <div className="section-hint" style={{ marginTop: 8 }}>
            {cfg.allowed_model_ids.length === 0
              ? t('server.whitelistOpen')
              : t('server.whitelistCount', { n: cfg.allowed_model_ids.length })}
          </div>

          {/* 上游不再由这里配置：请求按 model 命中模型卡，各自转发到卡自己的上游 */}
          <div className="section-hint" style={{ marginTop: 6 }}>
            {t('server.modelsFromCards')}
          </div>
        </section>

          </>
        )}
      </div>
      {confirmBindAll && (
        <div className="modal-mask" onClick={() => setConfirmBindAll(false)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <h3 style={{ color: 'var(--err)' }}>{t('server.bindAllWarnTitle')}</h3>
            <div className="modal-desc">{t('server.bindAllWarnBody')}</div>
            <div className="modal-actions">
              <button onClick={() => setConfirmBindAll(false)}>{t('common.cancel')}</button>
              <button
                className="danger"
                onClick={() => {
                  set('bind_all', true);
                  setConfirmBindAll(false);
                }}
              >
                {t('server.bindAllConfirm')}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
