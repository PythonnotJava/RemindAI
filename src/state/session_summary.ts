import type { Message, Session } from '@/core/types';
import { api } from '@/ui/api';
import { log } from '@/core/log';

type Memo = NonNullable<Session['forkMemo']>;
type RecordV1 = {
  memo?: Memo & { fingerprint: string };
  parts: Record<string, string>;
};

// 每个会话独立写入。清空后，仍在运行的旧任务不得把已删除的摘要写回来。
const versions = new Map<string, number>();
const writes = new Map<string, Promise<void>>();
const slot = (id: string) => 'summary_v1_' + encodeURIComponent(id).replace(/\./g, '%2E');

function write(id: string, value: string) {
  const next = (writes.get(id) ?? Promise.resolve())
    .then(async () => { await api.storeWrite(slot(id), value); })
    .catch(() => { log('warn', 'agent', '摘要缓存未能落盘，保留原始记录'); });
  writes.set(id, next);
  void next.then(() => { if (writes.get(id) === next) writes.delete(id); });
  return next;
}

export function clearSummary(id: string) {
  versions.set(id, (versions.get(id) ?? 0) + 1);
  return write(id, '');
}

async function digest(value: string): Promise<string> {
  const data = new TextEncoder().encode(value);
  const hash = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, '0')).join('');
}

// 新消息追加不改变旧前缀。相同 ID 的编辑、重排、工具结果变化均需失效。
const fingerprints = new WeakMap<Message, Promise<string>>();
async function fingerprint(history: Message[], memo: Memo) {
  const ids = new Set(memo.droppedIds);
  if (!ids.size) return '';
  const prefix: string[] = [];
  for (const m of history) {
    let hash = fingerprints.get(m);
    if (!hash) {
      hash = digest(JSON.stringify([m.sessionId, m.id, m.role, m.content, m.toolCallId, m.toolCalls, m.attachments]));
      fingerprints.set(m, hash);
    }
    prefix.push(await hash);
    ids.delete(m.id);
    if (!ids.size) break;
  }
  if (ids.size) return '';
  return digest(JSON.stringify([prefix, memo.droppedIds, memo.fidelity, memo.summary]));
}

export async function openSummary(id: string, history: Message[], fidelity: string) {
  const version = versions.get(id) ?? 0;
  const current = () => (versions.get(id) ?? 0) === version;
  const data: RecordV1 = { parts: {} };
  try {
    await writes.get(id);
    const raw = await api.storeRead(slot(id));
    const saved: RecordV1 | null = raw ? JSON.parse(raw) : null;
    const m = saved?.memo;
    if (m && m.fidelity === fidelity && m.summary.startsWith('[上下文摘要') &&
        Array.isArray(m.droppedIds) && m.fingerprint && m.fingerprint === await fingerprint(history, m)) {
      data.memo = m;
    }
    if (saved?.parts && typeof saved.parts === 'object') {
      for (const [key, text] of Object.entries(saved.parts)) {
        if (/^[a-f0-9]{64}$/.test(key) && typeof text === 'string' && text.trim()) data.parts[key] = text;
      }
    }
  } catch {
    log('warn', 'agent', '摘要缓存不可用，按原始历史继续');
  }
  const persist = () => current() ? write(id, JSON.stringify(data)) : Promise.resolve();
  return {
    get memo(): Memo | undefined { return current() ? data.memo : undefined; },
    async partKey(input: string) {
      try { return await digest(input); } catch { return ''; }
    },
    readPart(key: string) { return current() && key ? data.parts[key] : undefined; },
    async savePart(key: string, text: string) {
      if (!current() || !key || !text.trim()) return;
      data.parts[key] = text;
      const keys = Object.keys(data.parts);
      if (keys.length > 128) delete data.parts[keys[0]!];
      await persist();
    },
    async commit(memo: Memo) {
      if (!current()) return;
      const hash = await fingerprint(history, memo).catch(() => '');
      if (!hash || !current()) return;
      data.memo = { ...memo, fingerprint: hash };
      data.parts = {};
      await persist();
    },
  };
}
