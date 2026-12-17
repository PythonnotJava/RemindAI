import { useCallback, useEffect, useState } from 'react';
import { useApp } from '@/state/store';
import {
  addMemory,
  deleteMemory,
  listMemories,
  memoryScope,
  type MemoryHit,
} from '@/memory/memory_api';
import { embeddingConfigFrom } from '@/memory/embedding_card';
import { Trash2, RefreshCw, Brain, Plus } from 'lucide-react';

import { useT } from '@/ui/i18n';
import { clearMemories } from '@/memory/memory_api';
export function MemoryPage() {
  const activeWorkspaceId = useApp((s) => s.activeWorkspaceId);
  const workspaces = useApp((s) => s.workspaces);
  const modelCards = useApp((s) => s.modelCards);
  const settings = useApp((s) => s.settings);
  const toast = useApp((s) => s.toast);

  const [items, setItems] = useState<MemoryHit[]>([]);
  const [confirmClear, setConfirmClear] = useState(false);
  /** 手动记一条：不想等 Agent 自己判断时，直接写一条进去 */
  const [draft, setDraft] = useState('');
  const [adding, setAdding] = useState(false);
  const t = useT();
  const [loading, setLoading] = useState(false);

  const workspace = workspaces.find((w) => w.id === activeWorkspaceId);

  const load = useCallback(async () => {
    if (!activeWorkspaceId) {
      setItems([]);
      return;
    }
    setLoading(true);
    try {
      const list = await listMemories(memoryScope(activeWorkspaceId), 300);
      setItems(list);
    } catch (e) {
      toast('error', e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, [activeWorkspaceId, toast]);

  useEffect(() => {
    void load();
  }, [load]);

  const remove = async (id: number) => {
    try {
      await deleteMemory(id);
      setItems((prev) => prev.filter((i) => i.id !== id));
      toast('success', t('memory.deleted'));
    } catch (e) {
      toast('error', e instanceof Error ? e.message : String(e));
    }
  };

  const clearAll = async () => {
    if (!activeWorkspaceId) return;
    try {
      const n = await clearMemories(memoryScope(activeWorkspaceId));
      setConfirmClear(false);
      toast('success', t('memory.cleared', { n }));
      await load();
    } catch (e) {
      toast('error', e instanceof Error ? e.message : String(e));
    }
  };

  const addOne = async () => {
    const text = draft.trim();
    if (!text) {
      toast('error', t('memory.addEmpty'));
      return;
    }
    if (!activeWorkspaceId || adding) return;
    setAdding(true);
    try {
      // 没配嵌入模型也能存：向量为空，召回时会走关键词匹配
      const cfg = embeddingConfigFrom(modelCards, settings.embedding.embeddingCardId);
      await addMemory(
        memoryScope(activeWorkspaceId),
        text,
        cfg,
        { kind: 'manual', source: '手动添加' },
        [],
        settings.embedding.memoryQuotaMB ?? 2048,
      );
      setDraft('');
      toast('success', t('memory.added'));
      await load();
    } catch (e) {
      toast('error', e instanceof Error ? e.message : String(e));
    } finally {
      setAdding(false);
    }
  };

  return (
    <div className="page">
      <div className="page-inner">
        <h1>{t('memory.title')}</h1>
        <div className="sub">
          {t('memory.sub')}
          {workspace ? ` · ${workspace.name}` : ''}
        </div>

        <div style={{ display: 'flex', gap: 8, marginBottom: 16 }}>
          <button onClick={() => void load()} disabled={loading || !activeWorkspaceId}>
            <RefreshCw size={13} className={loading ? 'spin' : ''} style={{ verticalAlign: -2, marginRight: 4 }} />
            {t('common.refresh')}
          </button>
          <span style={{ color: 'var(--text-faint)', fontSize: 13, alignSelf: 'center' }}>
            {t('memory.count', { n: items.length })}
          </span>
          <span style={{ flex: 1 }} />
          {items.length > 0 && (
            <button className="danger" onClick={() => setConfirmClear(true)}>
              <Trash2 size={13} style={{ verticalAlign: -2, marginRight: 4 }} />
              {t('memory.clearAll')}
            </button>
          )}
        </div>

        {activeWorkspaceId && (
          <div style={{ display: 'flex', gap: 8, marginBottom: 16 }}>
            <input
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.nativeEvent.isComposing) void addOne();
              }}
              placeholder={t('memory.addPlaceholder')}
              style={{ flex: 1 }}
              disabled={adding}
            />
            <button onClick={() => void addOne()} disabled={adding || !draft.trim()}>
              <Plus size={13} style={{ verticalAlign: -2, marginRight: 4 }} />
              {t('memory.add')}
            </button>
          </div>
        )}

        {!activeWorkspaceId && (
          <div style={{ color: 'var(--text-faint)' }}>{t('memory.needWorkspace')}</div>
        )}

        {activeWorkspaceId && items.length === 0 && !loading && (
          <div className="empty" style={{ minHeight: 200 }}>
            <div>
              <Brain size={28} style={{ opacity: 0.35, marginBottom: 12 }} />
              <div>{t('memory.empty')}</div>
              <div style={{ fontSize: 12, marginTop: 6 }}>
                {t('memory.emptyHint')}
              </div>
            </div>
          </div>
        )}

        {items.map((m) => (
          <div className="list-card" key={m.id}>
            <div className="grow">
              <div style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>{m.text}</div>
              <div className="mem-meta">
                <span className="mono">{formatTime(m.created_at)}</span>
                {metaOf(m.metadata).kind && (
                  <span className="mem-kind">{metaOf(m.metadata).kind}</span>
                )}
                {m.source === 'keyword' && (
                  <span className="mem-kind warn">{t('memory.keywordHit')}</span>
                )}
              </div>
              {metaOf(m.metadata).source && (
                <div className="mem-source" title={metaOf(m.metadata).source}>
                  {t('memory.fromQuestion', { q: metaOf(m.metadata).source ?? '' })}
                </div>
              )}
            </div>
            <button className="ghost danger" onClick={() => void remove(m.id)} title={t('memory.deleteTitle')}>
              <Trash2 size={14} />
            </button>
          </div>
        ))}
      </div>
      {confirmClear && (
        <div className="modal-mask" onClick={() => setConfirmClear(false)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <h3>{t('memory.confirmClearTitle')}</h3>
            <div className="modal-desc">
              {t('memory.confirmClearBody', { n: items.length })}
            </div>
            <div className="modal-actions">
              <button onClick={() => setConfirmClear(false)}>{t('common.cancel')}</button>
              <button className="danger" onClick={() => void clearAll()}>
                {t('memory.clearAll')}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

/** 解析 metadata JSON，拿到 kind 与来源提问 */
function metaOf(raw: string | undefined): { kind?: string; source?: string } {
  if (!raw || raw === '{}') return {};
  try {
    const obj = JSON.parse(raw) as Record<string, unknown>;
    return {
      kind: typeof obj.kind === 'string' ? obj.kind : undefined,
      source: typeof obj.source === 'string' ? obj.source : undefined,
    };
  } catch {
    return {};
  }
}

function formatTime(iso: string): string {
  if (!iso) return '';
  try {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return iso;
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  } catch {
    return iso;
  }
}
