// 在线服务：白名单、在线用户、踢人、拉闸。
//
// 和「对外 API 服务」不同：那个是给程序用的 HTTP 端点，
// 这个是给人用的网页版入口（局域网里打开浏览器就能聊）。

import { useCallback, useEffect, useState } from 'react';
import { call } from '@/ui/api';
import { Ban, Copy, Play, Plus, RefreshCw, Trash2, UserX, Users } from 'lucide-react';
import { useT } from '@/ui/i18n';
import { useApp } from '@/state/store';

interface OnlineVisitor {
  ip: string;
  nickname: string;
  allow_mcp: boolean;
  allow_skills: boolean;
  model_ids: string[];
  /** 这个 IP 专属令牌 */
  token: string;
  /** 单独拉闸 */
  paused: boolean;
  /** 只读沙盒（默认开） */
  read_only: boolean;
}

/** 生成一个和桌面端风格一致的访客令牌 */
function newToken(): string {
  const buf = new Uint8Array(24);
  crypto.getRandomValues(buf);
  return 'rk_' + Array.from(buf).map((b) => b.toString(16).padStart(2, '0')).join('');
}

interface OnlineUser {
  id: string;
  ip: string;
  nickname: string;
  connected_at: number;
  messages: number;
  busy: boolean;
}

interface OnlineStatus {
  running: boolean;
  port: number;
  paused: boolean;
  users: number;
}

export function OnlineSection() {
  const t = useT();
  const toast = useApp((s) => s.toast);
  const [status, setStatus] = useState<OnlineStatus | null>(null);
  const [users, setUsers] = useState<OnlineUser[]>([]);
  const [list, setList] = useState<OnlineVisitor[]>([]);
  const [newIp, setNewIp] = useState('');
  const [newNick, setNewNick] = useState('');

  const refresh = useCallback(async () => {
    try {
      const st = await call<OnlineStatus>('online_status');
      setStatus(st);
      if (st.running) {
        setUsers(await call<OnlineUser[]>('online_users'));
      } else {
        setUsers([]);
      }
    } catch {
      setStatus(null);
    }
  }, []);

  // 挂载时把上次保存的访客列表读回来，并同步到运行中的服务，
  // 否则重启应用后卡片会「消失」，而服务里其实还有旧令牌在生效。
  useEffect(() => {
    void (async () => {
      try {
        const raw = await call<string>('store_read', { key: 'server_cfg' });
        const saved = raw ? JSON.parse(raw) : {};
        const list: OnlineVisitor[] = saved?.online?.allowlist ?? [];
        if (Array.isArray(list) && list.length) {
          setList(list);
          await call('online_set_allowlist', { list });
        }
      } catch {
        // 读不回来不影响页面使用
      }
    })();
  }, []);

  useEffect(() => {
    void refresh();
    const timer = window.setInterval(() => void refresh(), 4000);
    return () => window.clearInterval(timer);
  }, [refresh]);

  const togglePause = async () => {
    if (!status) return;
    try {
      const st = await call<OnlineStatus>('online_set_paused', { paused: !status.paused });
      setStatus(st);
      toast('success', st.paused ? t('online.paused') : t('online.resumed'));
    } catch (e) {
      toast('error', e instanceof Error ? e.message : String(e));
    }
  };

  const kick = async (id: string) => {
    try {
      await call('online_kick', { id });
      await refresh();
      toast('success', t('online.kicked'));
    } catch (e) {
      toast('error', e instanceof Error ? e.message : String(e));
    }
  };

  const saveList = async (next: OnlineVisitor[]) => {
    setList(next);
    try {
      await call('online_set_allowlist', { list: next });
    } catch (e) {
      toast('error', e instanceof Error ? e.message : String(e));
    }
    // 写回配置，重启后卡片还在（令牌也跟着留存）
    try {
      const raw = await call<string>('store_read', { key: 'server_cfg' });
      const saved = raw ? JSON.parse(raw) : {};
      saved.online = { ...(saved.online ?? {}), allowlist: next };
      await call('store_write', { key: 'server_cfg', value: JSON.stringify(saved) });
    } catch {
      // 持久化失败不打断操作
    }
  };

  const addVisitor = async () => {
    const ip = newIp.trim();
    if (!ip) return;
    if (list.some((v) => v.ip === ip)) {
      toast('info', t('online.dupIp'));
      return;
    }
    await saveList([
      ...list,
      {
        ip,
        nickname: newNick.trim(),
        allow_mcp: false,
        allow_skills: false,
        model_ids: [],
        // 每个 IP 独立令牌：新增即生成，可复制给那台设备
        token: newToken(),
        paused: false,
        // 默认只读，要写再单独打开
        read_only: true,
      },
    ]);
    setNewIp('');
    setNewNick('');
  };

  const uptime = (ts: number) => {
    const s = Math.max(0, Math.floor((Date.now() - ts) / 1000));
    if (s < 60) return `${s}s`;
    if (s < 3600) return `${Math.floor(s / 60)}m`;
    return `${Math.floor(s / 3600)}h${Math.floor((s % 3600) / 60)}m`;
  };

  return (
    <>
      {/* 拉闸：接在已有「在线访问」区块里，不重复标题 */}
      <div className="field">
        <div>
          <div className="label">{t('online.pauseTitle')}</div>
          <div className="desc">
            {!status || !status.running
              ? t('online.stopped')
              : status.paused
                ? t('online.pausedDesc', { n: status.users })
                : t('online.runningDesc', { n: status.users })}
          </div>
        </div>
        <div className="control">
          <button
            className={status?.paused ? 'primary' : 'danger'}
            onClick={() => void togglePause()}
            disabled={!status?.running}
          >
            {status?.paused ? (
              <Play size={13} style={{ verticalAlign: -2, marginRight: 4 }} />
            ) : (
              <Ban size={13} style={{ verticalAlign: -2, marginRight: 4 }} />
            )}
            {status?.paused ? t('online.resume') : t('online.pause')}
          </button>
        </div>
      </div>

      {/* 在线用户 */}
      <div className="field" style={{ alignItems: 'flex-start' }}>
        <div>
          <div className="label">
            <Users size={13} style={{ verticalAlign: -2, marginRight: 5 }} />
            {t('online.users')}
          </div>
          <div className="desc">{t('online.usersHint')}</div>
        </div>
        <div className="control" style={{ flex: 1 }}>
          {users.length === 0 ? (
            <div className="section-hint" style={{ textAlign: 'right' }}>
              {t('online.noUsers')}
            </div>
          ) : (
            <div className="online-user-list">
              {users.map((u) => {
                const visitor = list.find((v) => v.ip === u.ip);
                return (
                  <div key={u.id} className={`online-user-card${u.busy ? ' is-busy' : ''}`}>
                    <div className="online-user-head">
                      <span className={`mcp-dot${u.busy ? ' on' : ''}`} />
                      <span className="online-nick">{u.nickname || t('online.anonymous')}</span>
                      <span className="online-meta mono">{uptime(u.connected_at)}</span>
                    </div>
                    <div className="online-user-body">
                      <span className="mono online-ip">{u.ip}</span>
                      <span className="online-meta">{t('online.msgs', { n: u.messages })}</span>
                      {u.busy && <span className="mini-tag on">{t('online.runningTag')}</span>}
                    </div>
                    <div className="online-user-actions">
                      {visitor && (
                        <button
                          className={`ghost${visitor.paused ? ' danger' : ''}`}
                          onClick={() =>
                            void saveList(
                              list.map((v) =>
                                v.ip === u.ip ? { ...v, paused: !v.paused } : v,
                              ),
                            )
                          }
                        >
                          <Ban size={12} style={{ verticalAlign: -2, marginRight: 3 }} />
                          {visitor.paused ? t('online.resume') : t('online.cutOff')}
                        </button>
                      )}
                      <button className="ghost danger" onClick={() => void kick(u.id)}>
                        <UserX size={12} style={{ verticalAlign: -2, marginRight: 3 }} />
                        {t('online.kick')}
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>

      {/* 访客：一个 IP 一张卡片 */}
      <div className="field" style={{ alignItems: 'flex-start' }}>
        <div>
          <div className="label">{t('online.allowlist')}</div>
          <div className="desc">{t('online.allowlistHint')}</div>
        </div>
        <div className="control" style={{ flex: 1 }}>
          {list.length === 0 ? (
            <div className="section-hint" style={{ textAlign: 'right' }}>
              {t('online.allowlistEmpty')}
            </div>
          ) : (
            <div className="visitor-list">
              {list.map((v) => (
                <div key={v.ip} className={`visitor-card${v.paused ? ' is-paused' : ''}`}>
                  <div className="visitor-head">
                    <span className="mono visitor-ip">{v.ip}</span>
                    <span className="visitor-nick">{v.nickname || '—'}</span>
                    {v.paused && <span className="mini-tag danger">{t('online.cutOffTag')}</span>}
                    <button
                      className="ghost danger"
                      style={{ marginLeft: 'auto' }}
                      onClick={() => void saveList(list.filter((x) => x.ip !== v.ip))}
                      title={t('common.delete')}
                    >
                      <Trash2 size={12} />
                    </button>
                  </div>

                  <div className="visitor-token">
                    <code title={v.token}>{v.token || t('online.unassigned')}</code>
                    <button
                      className="ghost"
                      onClick={() => {
                        void navigator.clipboard.writeText(v.token);
                        toast('success', t('online.tokenCopied'));
                      }}
                      title={t('online.copyToken')}
                    >
                      <Copy size={12} />
                    </button>
                    <button
                      className="ghost"
                      onClick={() =>
                        void saveList(
                          list.map((x) => (x.ip === v.ip ? { ...x, token: newToken() } : x)),
                        )
                      }
                      title={t('online.regenToken')}
                    >
                      <RefreshCw size={12} />
                    </button>
                  </div>

                  <div className="visitor-toggles">
                    {/* 给了 MCP 也只开放只读工具：远程会话没有审批环节 */}
                    <button
                      className={`mini-tag${v.allow_mcp ? ' on' : ''}`}
                      title={t('online.shareMcpReadonly')}
                      onClick={() =>
                        void saveList(
                          list.map((x) =>
                            x.ip === v.ip ? { ...x, allow_mcp: !x.allow_mcp } : x,
                          ),
                        )
                      }
                    >
                      MCP
                    </button>
                    <button
                      className={`mini-tag${v.allow_skills ? ' on' : ''}`}
                      onClick={() =>
                        void saveList(
                          list.map((x) =>
                            x.ip === v.ip ? { ...x, allow_skills: !x.allow_skills } : x,
                          ),
                        )
                      }
                    >
                      {t('online.skills')}
                    </button>
                    <button
                      className={`mini-tag${v.read_only ? ' on' : ''}`}
                      onClick={() =>
                        void saveList(
                          list.map((x) =>
                            x.ip === v.ip ? { ...x, read_only: !x.read_only } : x,
                          ),
                        )
                      }
                      title={t('online.readonlySandbox')}
                    >
                      {t('online.readonly')}
                    </button>
                    <button
                      className={`mini-tag${v.paused ? ' danger' : ''}`}
                      onClick={() =>
                        void saveList(
                          list.map((x) => (x.ip === v.ip ? { ...x, paused: !x.paused } : x)),
                        )
                      }
                    >
                      {v.paused ? t('online.resume') : t('online.cutOff')}
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}

          <div className="online-wl-add" style={{ marginTop: 8 }}>
            <input
              value={newIp}
              onChange={(e) => setNewIp(e.target.value)}
              placeholder="192.168.1.100"
              className="mono"
              style={{ width: 150 }}
            />
            <input
              value={newNick}
              onChange={(e) => setNewNick(e.target.value)}
              placeholder={t('online.nickname')}
              style={{ width: 120 }}
            />
            <button className="ghost" onClick={() => void addVisitor()} disabled={!newIp.trim()}>
              <Plus size={13} style={{ verticalAlign: -2, marginRight: 3 }} />
              {t('online.add')}
            </button>
          </div>
          <div className="section-hint" style={{ marginTop: 6 }}>
            {t('online.tokenHint')}
          </div>
        </div>
      </div>
    </>
  );
}
