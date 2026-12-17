import { describe, expect, it } from 'vitest';
import {
  activate,
  buildToolToServer,
  pruneIdleServers,
  touchServer,
  DEFAULT_MCP_IDLE_TURNS,
  type ActivationMap,
} from './mcp_activation';

describe('MCP 会话级激活 + 闲置超时', () => {
  it('激活记下轮次，重复激活不刷新激活时间', () => {
    let m: ActivationMap = {};
    m = activate(m, 'amap', 3);
    m = activate(m, 'amap', 9);
    expect(m.amap!.activatedTurn).toBe(3);
    expect(m.amap!.lastUsedTurn).toBe(3);
  });

  it('用一次就续命', () => {
    let m: ActivationMap = {};
    m = activate(m, 'amap', 1);
    m = touchServer(m, 'amap', 7);
    expect(m.amap!.lastUsedTurn).toBe(7);
  });

  it('闲置到阈值就卸下，未到的不动', () => {
    let m: ActivationMap = {};
    m = activate(m, 'old', 1);
    m = activate(m, 'fresh', 8);
    const r = pruneIdleServers(m, 9, DEFAULT_MCP_IDLE_TURNS);
    expect(r.released).toEqual(['old']);
    expect(Object.keys(r.map)).toEqual(['fresh']);
    expect(r.savedTurns.old).toBe(8);
  });

  it('ttl=0 表示永不超时', () => {
    let m: ActivationMap = activate({}, 'x', 1);
    const r = pruneIdleServers(m, 999, 0);
    expect(r.released).toEqual([]);
    expect(Object.keys(r.map)).toEqual(['x']);
  });

  it('工具名反查：原名和命名空间名都能反查到服务器', () => {
    const map = buildToolToServer(
      [{ serverId: 's1', tools: [{ name: 'weather_query' }] }],
      new Map([['mcp__s1__weather_query', { serverId: 's1', toolName: 'weather_query' }]]),
    );
    expect(map.weather_query).toBe('s1');
    expect(map['mcp__s1__weather_query']).toBe('s1');
  });
});
