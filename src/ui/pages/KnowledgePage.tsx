import { useCallback, useEffect, useState } from 'react';
import { useApp } from '@/state/store';
import { log as logInfo } from '@/core/log';
import { open } from '@tauri-apps/plugin-dialog';
import {
  createKb,
  deleteKb,
  deleteKbDocument,
  importDocument,
  listKbDocuments,
  listKbs,
  type KbDocument,
  type KbSummary,
} from '@/memory/memory_api';
import { api, call } from '@/ui/api';
import type { EmbeddingConfig } from '@/memory/embedding';
import { embeddingConfigFrom } from '@/memory/embedding_card';
import { Plus, Pencil, Trash2, RefreshCw, BookOpen, Upload,
  FolderPlus,
  CheckCircle2,
  AlertCircle,
  Loader2,
  Clock,
  RotateCw,
} from 'lucide-react';

import { useT } from '@/ui/i18n';
/** 可导入的扩展名。Office/PDF 走 Rust 抽取，其余按纯文本读。 */
const TEXT_EXTENSIONS = [
  '.txt', '.md', '.markdown', '.json', '.yaml', '.yml', '.csv',
  '.ts', '.tsx', '.js', '.jsx', '.py', '.rs', '.go', '.java',
  '.c', '.h', '.cpp', '.hpp', '.cs', '.rb', '.php', '.sh',
  '.html', '.css', '.sql', '.toml', '.ini',
];

const DOC_EXTENSIONS = ['.pdf', '.docx', '.doc', '.odt', '.rtf', '.xlsx', '.xls', '.ods'];

function isSupported(name: string): boolean {
  const lower = name.toLowerCase();
  const dot = lower.lastIndexOf('.');
  if (dot < 0) return false;
  const ext = lower.slice(dot);
  return TEXT_EXTENSIONS.includes(ext) || DOC_EXTENSIONS.includes(ext);
}

export function KnowledgePage() {
  const toast = useApp((s) => s.toast);

  const [kbs, setKbs] = useState<KbSummary[]>([]);
  const t = useT();
  const [activeKb, setActiveKb] = useState<string | null>(null);
  const [docs, setDocs] = useState<KbDocument[]>([]);
  const [busy, setBusy] = useState(false);
  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState('');
  /** 新建时的描述（可留空） */
  const [newDesc, setNewDesc] = useState('');
  /** 正在编辑的知识库（null = 没在编辑） */
  const [editingKb, setEditingKb] = useState<KbSummary | null>(null);
  const [editName, setEditName] = useState('');
  const [editDesc, setEditDesc] = useState('');

  /** 目录导入：扫描结果（null = 没在导入） */
  const [scan, setScan] = useState<ScanEntry[] | null>(null);
  /** 索引进度 */
  const [progress, setProgress] = useState<{
    total: number;
    done: number;
    current: string;
    failed: number;
  } | null>(null);

  const modelCards = useApp((s) => s.modelCards);
  const settings = useApp((s) => s.settings);

  // 向量化用模型卡里那张嵌入卡（设置页不再单独配）
  const embedding: EmbeddingConfig | null = embeddingConfigFrom(
    modelCards,
    settings.embedding.embeddingCardId,
  );

  const loadKbs = useCallback(async () => {
    try {
      setKbs(await listKbs());
    } catch (e) {
      toast('error', e instanceof Error ? e.message : String(e));
    }
  }, [toast]);

  const loadDocs = useCallback(
    async (kbId: string) => {
      try {
        setDocs(await listKbDocuments(kbId));
      } catch (e) {
        toast('error', e instanceof Error ? e.message : String(e));
      }
    },
    [toast],
  );

  useEffect(() => {
    void loadKbs();
  }, [loadKbs]);

  useEffect(() => {
    if (activeKb) void loadDocs(activeKb);
  }, [activeKb, loadDocs]);

  const create = async () => {
    const name = newName.trim();
    if (!name) return;
    if (!embedding) {
      toast('error', t('kb.needEmbedding'));
      return;
    }
    try {
      const id = await createKb(name, newDesc.trim(), embedding);
      setNewName('');
      setNewDesc('');
      setCreating(false);
      await loadKbs();
      setActiveKb(id);
      toast('success', t('kb.created', { name }));
    } catch (e) {
      toast('error', e instanceof Error ? e.message : String(e));
    }
  };

  /** 保存知识库的名字 / 描述 */
  const saveEdit = async () => {
    if (!editingKb) return;
    const name = editName.trim();
    if (!name) {
      toast('error', t('kb.nameRequired'));
      return;
    }
    try {
      await call<boolean>('kb_update', {
        id: editingKb.id,
        name,
        description: editDesc.trim(),
      });
      setEditingKb(null);
      await loadKbs();
      toast('success', t('kb.updated'));
    } catch (e) {
      toast('error', e instanceof Error ? e.message : String(e));
    }
  };

  const removeKb = async (id: string) => {
    try {
      await deleteKb(id);
      if (activeKb === id) {
        setActiveKb(null);
        setDocs([]);
      }
      await loadKbs();
      toast('success', t('kb.deleted'));
    } catch (e) {
      toast('error', e instanceof Error ? e.message : String(e));
    }
  };

  /** 选目录 → 扫描 → 进入预览（不立刻索引，先让用户看清有什么） */
  const pickDir = async () => {
    if (!activeKb || !embedding) return;
    const picked = await open({ directory: true, multiple: false });
    if (typeof picked !== 'string') return;
    try {
      const entries = await call<ScanEntry[]>('kb_scan_dir', { path: picked });
      setScan(entries);
      if (entries.length === 0) toast('info', t('kb.scanEmpty'));
    } catch (e) {
      toast('error', e instanceof Error ? e.message : String(e));
    }
  };

  /** 把一个文件索引进库；失败就落一条 failed 记录，供之后重试 */
  const indexOne = async (kbId: string, path: string, name: string) => {
    try {
      const raw = await api.extractDocumentText(path);
      if (!raw.trim()) {
        await call('kb_record_failure', {
          kbId,
          filename: name,
          sourcePath: path,
          error: t('kb.emptyTextShort'),
        });
        return false;
      }
      await importDocument(kbId, name, path, raw, embedding!);
      return true;
    } catch (e) {
      await call('kb_record_failure', {
        kbId,
        filename: name,
        sourcePath: path,
        error: e instanceof Error ? e.message : String(e),
      }).catch(() => undefined);
      return false;
    }
  };

  /** 开始索引扫描结果 */
  const startIndex = async () => {
    if (!activeKb || !scan) return;
    const todo = scan.filter((x) => x.supported);
    if (todo.length === 0) {
      toast('error', t('kb.noSupported'));
      return;
    }

    setBusy(true);
    setProgress({ total: todo.length, done: 0, current: '', failed: 0 });
    let failed = 0;

    for (let i = 0; i < todo.length; i++) {
      const f = todo[i];
      if (!f) continue;
      setProgress({ total: todo.length, done: i, current: f.relative, failed });
      const okOne = await indexOne(activeKb, f.path, f.name);
      if (!okOne) failed++;
    }

    setProgress({ total: todo.length, done: todo.length, current: '', failed });
    setScan(null);
    setBusy(false);
    await loadDocs(activeKb);
    if (failed === 0) {
      toast('success', t('kb.indexedAll', { n: todo.length }));
    } else {
      toast('error', t('kb.indexedSome', { ok: todo.length - failed, failed }));
    }
  };

  /** 重试一条失败文档 */
  const retryDoc = async (doc: KbDocument) => {
    if (!activeKb) return;
    if (!doc.source_path) {
      toast('error', t('kb.noSourcePath'));
      return;
    }
    setBusy(true);
    try {
      await call('kb_set_document_status', { id: doc.id, status: 'indexing' });
      await loadDocs(activeKb);
      const okOne = await indexOne(activeKb, doc.source_path, doc.filename);
      if (okOne) {
        // 成功后删掉那条 failed 记录（新记录已由 importDocument 写入）
        await call('kb_delete_document', { id: doc.id }).catch(() => undefined);
        toast('success', t('kb.retryOk', { name: doc.filename }));
      } else {
        await call('kb_set_document_status', { id: doc.id, status: 'failed' });
        toast('error', t('kb.retryFail', { name: doc.filename }));
      }
    } finally {
      await loadDocs(activeKb);
      setBusy(false);
    }
  };

  const importFiles = async () => {
    if (!activeKb || !embedding) return;
    const picked = await open({ multiple: true, directory: false });
    const files = Array.isArray(picked) ? picked : picked ? [picked] : [];
    if (files.length === 0) return;

    setBusy(true);
    let ok = 0;
    let failed = 0;

    for (const path of files) {
      const name = path.split(/[\\/]/).pop() ?? path;
      if (!isSupported(name)) {
        toast('error', t('kb.unsupported', { name }));
        failed++;
        continue;
      }
      try {
        // 统一走 Rust 的抽取：纯文本直接读，docx/xlsx 转 markdown，pdf 走 pdftotext
        const raw = await api.extractDocumentText(path);
        if (!raw.trim()) {
          toast('error', t('kb.emptyText', { name }));
          failed++;
          continue;
        }
        await importDocument(activeKb, name, path, raw, embedding, (done, total) => {
          // 大文件要跑几百批嵌入，没进度条会让人以为卡死
          setProgress({ total, done, current: name, failed: 0 });
        });
        ok++;
      } catch (e) {
        failed++;
        const msg = e instanceof Error ? e.message : String(e);
        // 一闪而过的 toast 没法排查，落一条日志
        logInfo('error', 'kb', `导入 ${name} 失败：${msg}`);
        toast('error', `${name}：${msg}`);
      }
    }

    setProgress(null);
    setBusy(false);
    await loadDocs(activeKb);
    await loadKbs();
    if (ok > 0)
      toast(
        'success',
        t('kb.imported', {
          ok,
          failed: failed > 0 ? t('kb.importedFailedSuffix', { n: failed }) : '',
        }),
      );
  };

  const removeDoc = async (id: string) => {
    try {
      await deleteKbDocument(id);
      if (activeKb) await loadDocs(activeKb);
      await loadKbs();
      toast('success', t('kb.docRemoved'));
    } catch (e) {
      toast('error', e instanceof Error ? e.message : String(e));
    }
  };

  const current = kbs.find((k) => k.id === activeKb);

  return (
    <div className="page">
      <div className="page-inner">
        <h1>{t('kb.title')}</h1>
        <div className="sub">
          {t('kb.sub')}
        </div>

        {!embedding && (
          <div
            className="list-card"
            style={{ borderColor: 'color-mix(in srgb, var(--warn) 50%, transparent)' }}
          >
            <div className="grow">
              <div style={{ color: 'var(--warn)' }}>{t('kb.noEmbedding')}</div>
              <div className="mono">{t('kb.noEmbeddingHint')}</div>
            </div>
          </div>
        )}

        <div style={{ display: 'flex', gap: 8, marginBottom: 16 }}>
          <button className="primary" onClick={() => setCreating(true)} disabled={!embedding}>
            <Plus size={13} style={{ verticalAlign: -2, marginRight: 4 }} />
            {t('kb.create')}
          </button>
          <button onClick={() => void loadKbs()}>
            <RefreshCw size={13} style={{ verticalAlign: -2, marginRight: 4 }} />
            {t('common.refresh')}
          </button>
        </div>

        {kbs.length === 0 && (
          <div className="empty" style={{ minHeight: 180 }}>
            <div>
              <BookOpen size={28} style={{ opacity: 0.35, marginBottom: 12 }} />
              <div>{t('kb.empty')}</div>
            </div>
          </div>
        )}

        {kbs.map((kb) => (
          <div
            className="list-card"
            key={kb.id}
            style={{
              borderColor: kb.id === activeKb ? 'var(--accent)' : undefined,
              cursor: 'pointer',
            }}
            onClick={() => setActiveKb(kb.id)}
          >
            <BookOpen size={15} style={{ opacity: 0.6 }} />
            <div className="grow">
              <div>
                <strong>{kb.name}</strong>
                <span className="badge" style={{ marginLeft: 8 }}>
                  {t('kb.docCount', { n: kb.document_count })}
                </span>
              </div>
              {/* 描述：知识库多了以后光看名字分不清是干什么的 */}
              {kb.description ? (
                <div className="kb-desc">{kb.description}</div>
              ) : (
                <div className="kb-desc kb-desc-null">{t('kb.noDesc')}</div>
              )}
              <div className="mono kb-meta">
                {kb.embed_model || t('kb.noModelRecorded')}
                {kb.embed_dim > 0 ? ` · ${t('kb.dim', { n: kb.embed_dim })}` : ''}
              </div>
            </div>
            <button
              className="ghost"
              onClick={(e) => {
                e.stopPropagation();
                setEditingKb(kb);
                setEditName(kb.name);
                setEditDesc(kb.description ?? '');
              }}
              title={t('kb.editTitle')}
            >
              <Pencil size={13} />
            </button>
            <button
              className="ghost danger"
              onClick={(e) => {
                e.stopPropagation();
                void removeKb(kb.id);
              }}
              title={t('kb.deleteTitle')}
            >
              <Trash2 size={14} />
            </button>
          </div>
        ))}

        {current && (
          <section className="section" style={{ marginTop: 28 }}>
            <h3>{current.name} · {t('kb.docs')}</h3>
            <div style={{ display: 'flex', gap: 8, marginBottom: 12 }}>
              <button onClick={() => void importFiles()} disabled={busy || !current}>
                <Upload size={13} style={{ verticalAlign: -2, marginRight: 4 }} />
                {busy ? t('kb.importing') : t('kb.importFiles')}
              </button>
              <button onClick={() => void pickDir()} disabled={busy || !current}>
                <FolderPlus size={13} style={{ verticalAlign: -2, marginRight: 4 }} />
                {t('kb.importDir')}
              </button>
              <span style={{ color: 'var(--text-faint)', fontSize: 12, alignSelf: 'center' }}>
                {t('kb.supported')}
              </span>
            </div>

            {/* 索引进度 */}
            {progress && (
              <div className="kb-progress">
                <div className="kb-progress-head">
                  <span>
                    {t('kb.progress', { done: progress.done, total: progress.total })}
                    {progress.failed > 0 ? ` · ${t('kb.progressFailed', { n: progress.failed })}` : ''}
                  </span>
                  <span className="mono kb-progress-current">{progress.current}</span>
                </div>
                <div className="kb-progress-track">
                  <div
                    className="kb-progress-fill"
                    style={{
                      width: `${progress.total ? Math.round((progress.done / progress.total) * 100) : 0}%`,
                    }}
                  />
                </div>
                <div className="kb-progress-bar-hint">{t('kb.progressHint')}</div>
              </div>
            )}

            {docs.length === 0 && (
              <div style={{ color: 'var(--text-faint)', fontSize: 13 }}>{t('kb.noDocs')}</div>
            )}

            {docs.map((d) => (
              <div className={`list-card doc-${docState(d)}`} key={d.id}>
                {docState(d) === 'done' && (
                  <CheckCircle2 size={14} style={{ color: 'var(--ok)', flexShrink: 0 }} />
                )}
                {docState(d) === 'failed' && (
                  <AlertCircle size={14} style={{ color: 'var(--err)', flexShrink: 0 }} />
                )}
                {docState(d) === 'indexing' && (
                  <Loader2 size={14} className="spin" style={{ flexShrink: 0 }} />
                )}
                {docState(d) === 'pending' && (
                  <Clock size={14} style={{ opacity: 0.5, flexShrink: 0 }} />
                )}
                <div className="grow" style={{ minWidth: 0 }}>
                  <div className="doc-name">{d.filename}</div>
                  {d.source_path && d.source_path !== d.filename && (
                    <div className="doc-path mono" title={d.source_path}>
                      {d.source_path}
                    </div>
                  )}
                  <div className="mono doc-meta">
                    {t('kb.chunkInfo', { chunks: d.chunk_count, chars: d.char_count, status: d.status })}
                    {d.error ? ` · ${d.error}` : ''}
                  </div>
                </div>
                {docState(d) === 'failed' && (
                  <button
                    className="ghost"
                    onClick={() => void retryDoc(d)}
                    disabled={busy}
                    title={t('kb.retry')}
                  >
                    <RotateCw size={13} />
                  </button>
                )}
                <button className="ghost danger" onClick={() => void removeDoc(d.id)}>
                  <Trash2 size={14} />
                </button>
              </div>
            ))}
          </section>
        )}
      </div>

      {(creating || editingKb) && (
        <div
          className="modal-mask"
          onClick={() => {
            setCreating(false);
            setEditingKb(null);
          }}
        >
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <h3>{editingKb ? t('kb.editTitle') : t('kb.create')}</h3>
            <div className="modal-desc">
              {editingKb ? t('kb.editDesc') : t('kb.embedHint', { model: embedding?.model ?? '' })}
            </div>

            <div className="field" style={{ marginBottom: 10 }}>
              <div className="label">{t('kb.nameLabel')}</div>
              <div className="control">
                <input
                  autoFocus
                  value={editingKb ? editName : newName}
                  placeholder={t('kb.namePlaceholder')}
                  onChange={(e) =>
                    editingKb ? setEditName(e.target.value) : setNewName(e.target.value)
                  }
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') editingKb ? void saveEdit() : void create();
                    if (e.key === 'Escape') {
                      setCreating(false);
                      setEditingKb(null);
                    }
                  }}
                />
              </div>
            </div>

            <div className="field">
              <div className="label">{t('kb.descLabel')}</div>
              <div className="control">
                <textarea
                  rows={2}
                  value={editingKb ? editDesc : newDesc}
                  placeholder={t('kb.descPlaceholder')}
                  onChange={(e) =>
                    editingKb ? setEditDesc(e.target.value) : setNewDesc(e.target.value)
                  }
                  style={{ resize: 'vertical' }}
                />
              </div>
            </div>
            <div className="section-hint" style={{ marginTop: -4 }}>
              {t('kb.descHint')}
            </div>

            <div className="modal-actions">
              <button
                onClick={() => {
                  setCreating(false);
                  setEditingKb(null);
                }}
              >
                {t('common.cancel')}
              </button>
              <button
                className="primary"
                onClick={() => (editingKb ? void saveEdit() : void create())}
                disabled={editingKb ? !editName.trim() : !newName.trim()}
              >
                {editingKb ? t('common.save') : t('kb.createAction')}
              </button>
            </div>
          </div>
        </div>
      )}
      {scan && (
        <div className="modal-mask" onClick={() => setScan(null)}>
          <div className="modal wide" onClick={(e) => e.stopPropagation()}>
            <h3>{t('kb.scanTitle', { n: scan.filter((x) => x.supported).length })}</h3>
            <div className="modal-desc">{t('kb.scanHint')}</div>
            <div className="kb-tree">
              {buildTree(scan).map((node) => (
                <div key={node.path} className="kb-tree-row">
                  <span className="kb-tree-dir">{node.dir}</span>
                  <span className={`kb-tree-name${node.supported ? '' : ' unsupported'}`}>
                    {node.name}
                    {!node.supported && <span className="kb-tree-skip">{t('kb.skip')}</span>}
                  </span>
                </div>
              ))}
            </div>
            <div className="modal-actions">
              <button onClick={() => setScan(null)}>{t('common.cancel')}</button>
              <button
                className="primary"
                onClick={() => void startIndex()}
                disabled={scan.filter((x) => x.supported).length === 0}
              >
                {t('kb.startIndex', { n: scan.filter((x) => x.supported).length })}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}


interface ScanEntry {
  path: string;
  name: string;
  relative: string;
  size: number;
  supported: boolean;
}

/** 文档的 4 种状态，决定图标与配色 */
function docState(d: KbDocument): 'pending' | 'indexing' | 'done' | 'failed' {
  if (d.status === 'failed') return 'failed';
  if (d.status === 'indexing') return 'indexing';
  if (d.chunk_count > 0) return 'done';
  return 'pending';
}

/** 把扫描结果摊平成「目录 + 文件名」，够用且不用真建树 */
function buildTree(entries: ScanEntry[]): Array<{
  path: string;
  dir: string;
  name: string;
  supported: boolean;
}> {
  return entries.map((e) => {
    const parts = e.relative.split('/');
    const name = parts.pop() ?? e.relative;
    return {
      path: e.path,
      dir: parts.length ? parts.join('/') + '/' : '',
      name,
      supported: e.supported,
    };
  });
}
