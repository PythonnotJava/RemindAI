// MCP 服务器的「激活状态」—— 会话级持有，带闲置超时。
//
// 为什么需要超时：MCP 工具 schema 是上下文里最贵的一块（一台 15 工具的
// 服务器约 4–5k tok，而且每轮请求都要重发）。会话级激活解决了「每轮重新
// 激活」的抖动，但如果不超时，用户一小时前提过的服务器会一直占着不放。
//
// 这里只放纯函数，状态由调用方（ChatPage，按会话存）持有。

export interface ServerActivation {
  /** 激活发生在第几轮（绝对轮次，跨消息累计） */
  activatedTurn: number;
  /** 最后一次真正用到它的工具是在第几轮 */
  lastUsedTurn: number;
}

export type ActivationMap = Record<string, ServerActivation>;

/** 默认闲置多少轮后自动卸下（0 = 不超时） */
export const DEFAULT_MCP_IDLE_TURNS = 6;

export function activate(
  map: ActivationMap,
  serverId: string,
  turn: number,
): ActivationMap {
  const prev = map[serverId];
  return {
    ...map,
    [serverId]: {
      activatedTurn: prev?.activatedTurn ?? turn,
      lastUsedTurn: prev?.lastUsedTurn ?? turn,
    },
  };
}

/** 某个服务器的工具被调用了 —— 续命 */
export function touchServer(
  map: ActivationMap,
  serverId: string,
  turn: number,
): ActivationMap {
  const prev = map[serverId];
  if (!prev) return map;
  return { ...map, [serverId]: { ...prev, lastUsedTurn: turn } };
}

/**
 * 找出闲得太久的服务器，并从激活表里摘掉。
 *
 * 返回要卸下的 id 列表和新的激活表；调用方据此从 activeServers 里删掉，
 * 下一轮请求里那些工具的 schema 自然就不发了。
 */
export function pruneIdleServers(
  map: ActivationMap,
  turn: number,
  idleTurns = DEFAULT_MCP_IDLE_TURNS,
): { released: string[]; map: ActivationMap; savedTurns: Record<string, number> } {
  if (idleTurns <= 0) return { released: [], map, savedTurns: {} };
  const released: string[] = [];
  const next: ActivationMap = {};
  const savedTurns: Record<string, number> = {};
  for (const [id, st] of Object.entries(map)) {
    const idle = turn - st.lastUsedTurn;
    if (idle >= idleTurns) {
      released.push(id);
      savedTurns[id] = idle;
    } else {
      next[id] = st;
    }
  }
  return { released, map: next, savedTurns };
}

/** 工具名 → 服务器 id 的反查表（支持命名空间化后的名字） */
export function buildToolToServer(
  conns: Array<{ serverId: string; tools: Array<{ name: string }> }>,
  exposed: Map<string, { serverId: string; toolName: string }>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const c of conns) {
    for (const t of c.tools) out[t.name] = c.serverId;
  }
  for (const [name, route] of exposed.entries()) {
    out[name] = route.serverId;
  }
  return out;
}
