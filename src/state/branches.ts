import type { Message, Session } from '@/core/types';

type History = Record<string, Message[]>;
export const archiveKey = (sid: string) => '@fork/' + sid;
export const versionOf = (m: Message) => m.forkVersion ?? m.id;

const sourceOf = (s: Session) => s.forkSourceId ?? s.parentId;

/** 侧栏归属和快照来源分开。兼容旧版已有多层分支的会话。 */
export function branchPlacement(sessions: Session[], source: Session) {
  const byId = new Map(sessions.map(s => [s.id, s]));
  const seen = new Set<string>();
  let root = source;
  while (root.parentId) {
    const parent = byId.get(root.parentId);
    if (!parent || parent.workspaceId !== source.workspaceId || seen.has(root.id)) {
      throw new Error('分支所属的原对话缺失或无效');
    }
    seen.add(root.id);
    root = parent;
  }
  const highest = sessionTree(sessions, root.id).reduce(
    (n, row) => Math.max(n, row.session.branchIndex ?? 0), 0,
  );
  return { parentId: root.id, branchIndex: highest + 1 };
}

/** 只有已被引用的消息被替换或移除时，才把旧版本写入共享档案。 */
export function replaceHistory(
  sessions: Session[], history: History, sid: string, next: Message[], uid: () => string,
): History {
  const used = new Set<string>();
  for (const child of sessions) {
    if (sourceOf(child) === sid) for (const ref of child.forkRefs ?? []) used.add(ref);
  }
  const result = { ...history, [sid]: next };
  if (!used.size) return result;
  const key = archiveKey(sid);
  const archive = history[key] ?? [];
  const retained = new Set(next);
  const removed = (history[sid] ?? []).filter(m => used.has(versionOf(m)) && !retained.has(m));
  if (removed.length) result[key] = [...archive, ...removed];
  // 编辑、撤销或重新插入同 ID 的消息都不得覆盖历史快照。
  if (result[key]?.length) {
    const frozen = new Set(result[key].map(versionOf));
    result[sid] = next.map(m => frozen.has(versionOf(m)) ? { ...m, forkVersion: uid() } : m);
  }
  return result;
}

/** 从最近的摘要分支或根会话开始，按创建时的版本还原隐藏前缀。 */
export function inheritedHistory(sessions: Session[], history: History, sid: string) {
  const byId = new Map(sessions.map(s => [s.id, s]));
  let current = byId.get(sid);
  const seen = new Set<string>();
  const segments: Message[][] = [];
  while (current?.forkRefs) {
    const sourceId = sourceOf(current);
    const parent: Session | undefined = sourceId ? byId.get(sourceId) : undefined;
    if (!parent || parent.workspaceId !== current.workspaceId || seen.has(current.id)) {
      throw new Error('分支来源缺失或无效，无法还原上下文');
    }
    seen.add(current.id);
    const versions = new Map<string, Message>();
    for (const m of history[parent.id] ?? []) versions.set(versionOf(m), m);
    for (const m of history[archiveKey(parent.id)] ?? []) versions.set(versionOf(m), m);
    segments.push(current.forkRefs.map(ref => {
      const message = versions.get(ref);
      if (!message) throw new Error('分支历史版本缺失，请检查工作区备份');
      return message;
    }));
    current = parent;
  }
  return { messages: segments.reverse().flat(), summary: current?.inheritedSummary };
}

/** 侧栏和级联删除共用同一棵树，兼容任意深度及旧版摘要分支。 */
export function sessionTree(sessions: Session[], rootId?: string) {
  const children = new Map<string, Session[]>();
  for (const s of sessions) {
    const key = s.parentId ?? '';
    const group = children.get(key) ?? [];
    group.push(s);
    children.set(key, group);
  }
  for (const [key, group] of children) {
    if (key) group.sort((a, b) => (a.branchIndex ?? 0) - (b.branchIndex ?? 0));
  }
  const seen = new Set<string>();
  const rows: { session: Session; depth: number }[] = [];
  const stack = (rootId ? sessions.filter(s => s.id === rootId) : children.get('') ?? [])
    .map(session => ({ session, depth: 0 })).reverse();
  while (stack.length) {
    const row = stack.pop()!;
    if (seen.has(row.session.id)) continue;
    seen.add(row.session.id);
    rows.push(row);
    const group = children.get(row.session.id) ?? [];
    for (let i = group.length - 1; i >= 0; i--) {
      stack.push({ session: group[i]!, depth: row.depth + 1 });
    }
  }
  return rows;
}
