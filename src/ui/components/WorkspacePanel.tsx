// 工作区侧栏 —— V2 的核心 UI 变更
//
// 相比 V1：
//   1. 从「单一工作目录」变成「可导入多个工作区」
//   2. 从独立的「历史标签页」变成「工作区 → 会话」两级树
//   3. 提供删除与重命名，删除有二次确认防误删

import { Fragment, useEffect, useState, useRef } from 'react';
import { autoExpandFor, expand, isOpen, toggle as toggleFold } from '../workspaceFold';
import { useApp, selectWorkspaceSessions } from '@/state/store';
import { api } from '@/ui/api';
import { open } from '@tauri-apps/plugin-dialog';
import { useT } from '@/ui/i18n';
import {
  FolderPlus,
  Folder,
  ChevronRight,
  ChevronDown,
  MessageSquarePlus,
  Pencil,
  Trash2,
  Check,
  X,
  Download,
  Upload,
  PanelLeftClose,
  PanelLeftOpen,
  FolderOpen,
  MessageSquare,
  Loader2,
  GitBranch,
} from 'lucide-react';
import type { Session } from '@/core/types';

/** 路径比较：Windows 下大小写不敏感，忽略 \\?\ 前缀与尾部斜杠 */
function samePath(a: string, b: string): boolean {
  const norm = (p: string) =>
    p.replace(/^\\\\\?\\/, '').replace(/[\\/]+$/, '').toLowerCase();
  return norm(a) === norm(b);
}

export function WorkspacePanel() {
  const collapsed = useApp((s) => s.settings.workspacePanelCollapsed);
  const updateSettings = useApp((s) => s.updateSettings);

  // Ctrl+B 折叠/展开，和常见编辑器保持一致
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && (e.key === 'b' || e.key === 'B')) {
        e.preventDefault();
        const st = useApp.getState();
        updateSettings({ workspacePanelCollapsed: !st.settings.workspacePanelCollapsed });
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [updateSettings]);

  const workspaces = useApp((s) => s.workspaces);
  const sessions = useApp((s) => s.sessions);
  const activeWs = useApp((s) => s.activeWorkspaceId);
  const activeSession = useApp((s) => s.activeSessionId);
  const importWorkspace = useApp((s) => s.importWorkspace);
  const renameWorkspace = useApp((s) => s.renameWorkspace);
  const removeWorkspace = useApp((s) => s.removeWorkspace);
  const selectWorkspace = useApp((s) => s.selectWorkspace);
  const createSession = useApp((s) => s.createSession);
  const selectSession = useApp((s) => s.selectSession);
  const renameSession = useApp((s) => s.renameSession);
  const deleteSession = useApp((s) => s.deleteSession);
  const backupWorkspace = useApp((s) => s.backupWorkspace);
  const restoreWorkspace = useApp((s) => s.restoreWorkspace);
  const toast = useApp((s) => s.toast);

  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const runs = useApp((s) => s.runs);
  const activeWorkspaceId = useApp((s) => s.activeWorkspaceId);

  // 切到另一个工作区时把它展开（否则用户看到一棵折叠的树，还得自己点开）。
  //
  // 只在「活动工作区真的换了」时展开：以前依赖里还带了 activeSessionId，
  // 而 selectWorkspace 会把 activeSessionId 置空 —— 于是点一下折叠，
  // 同一个动作又把展开状态改回 true，表现为「怎么点都折叠不了」。
  const prevActiveWs = useRef<string | null>(null);
  useEffect(() => {
    const target = autoExpandFor(prevActiveWs.current, activeWorkspaceId ?? null);
    if (target) setExpanded((e) => expand(e, target));
    prevActiveWs.current = activeWorkspaceId ?? null;
  }, [activeWorkspaceId]);
  const t = useT();
  const [editingWs, setEditingWs] = useState<string | null>(null);
  const [editingSession, setEditingSession] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const [confirm, setConfirm] = useState<
    { kind: 'ws' | 'session'; id: string; label: string } | null
  >(null);
  const [backupPicker, setBackupPicker] = useState<{
    wsId: string;
    files: string[];
  } | null>(null);

  const pickFolder = async () => {
    const picked = await open({ directory: true, multiple: false });
    if (typeof picked === 'string') {
      await importWorkspace(picked);
      // 展开要用 ws.id 做 key（渲染时读的是 expanded[ws.id]）。
      // 之前这里把路径当 key 写进去，导入后永远不展开。
      const added = useApp
        .getState()
        .workspaces.find((w) => samePath(w.path, picked));
      if (added) {
        setExpanded((e) => expand(e, added.id));
      }
    }
  };

  // 折叠判定统一走纯函数（见 workspaceFold.ts 里的说明）
  const toggle = (id: string) =>
    setExpanded((e) => toggleFold(e, id, activeWs));

  const startRenameWs = (id: string, name: string) => {
    setEditingWs(id);
    setDraft(name);
  };
  const commitRenameWs = async (id: string) => {
    const v = draft.trim();
    if (v) await renameWorkspace(id, v);
    setEditingWs(null);
  };

  const startRenameSession = (id: string, title: string) => {
    setEditingSession(id);
    setDraft(title);
  };
  const commitRenameSession = async (id: string) => {
    const v = draft.trim();
    if (v) await renameSession(id, v);
    setEditingSession(null);
  };

  const doConfirm = async () => {
    if (!confirm) return;
    if (confirm.kind === 'ws') await removeWorkspace(confirm.id);
    else await deleteSession(confirm.id);
    setConfirm(null);
  };

  /**
   * 选择备份文件来恢复。
   *
   * 备份文件直接落在工作区根目录，所以这里列出该目录下的 .json 让用户挑，
   * 而不是弹系统文件框——用户不需要理解路径，也不会选到别的地方去。
   */
  const pickBackup = async (wsId: string, wsPath: string) => {
    try {
      const entries = await api.fsList(wsPath, '.');
      const candidates = entries.filter(
        (e) => !e.is_dir && e.name.startsWith('RemindAI-') && e.name.endsWith('.json'),
      );
      if (candidates.length === 0) {
        toast('info', t('ws.noBackup'));
        return;
      }
      setBackupPicker({ wsId, files: candidates.map((c) => c.name) });
    } catch (e) {
      toast('error', t('ws.readDirFailed', { err: e instanceof Error ? e.message : String(e) }));
    }
  };

  /**
   * 侧栏里的一条会话 / 分支行。
   * 分支：缩进在父会话下面 + GitBranch 图标 + 没有改名也没有删除（store 里也禁删）。
   */
  const renderSessionRow = (s: Session, wsId: string) => {
    const busy = runs[s.id]?.running ?? false;
    const isBranch = Boolean(s.parentId);
    return (
      <div
        key={s.id}
        className={`session-row ${s.id === activeSession ? 'active' : ''}${busy ? ' busy' : ''}${
          isBranch ? ' branch' : ''
        }`}
        onClick={() => {
          void selectWorkspace(wsId).then(() => selectSession(s.id));
        }}
      >
        <span
          className={`session-dot${s.id === activeSession ? ' active' : ''}${busy ? ' busy' : ''}`}
          aria-hidden
          title={busy ? t('ws.sessionBusy') : isBranch ? t('ws.branchLocked') : undefined}
        >
          {busy ? (
            <Loader2 size={12} className="spin" />
          ) : isBranch ? (
            <GitBranch size={12} />
          ) : (
            <MessageSquare size={12} />
          )}
        </span>
        {editingSession === s.id && !isBranch ? (
          <input
            autoFocus
            value={draft}
            onClick={(e) => e.stopPropagation()}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') void commitRenameSession(s.id);
              if (e.key === 'Escape') setEditingSession(null);
            }}
            style={{ height: 22, padding: '0 6px' }}
          />
        ) : (
          <span className={`title${isBranch ? ' branch-title' : ''}`} title={isBranch ? t('ws.branchLocked') : undefined}>
            {s.title}
          </span>
        )}
        {!isBranch && (
          <span className="row-actions" onClick={(e) => e.stopPropagation()}>
            <button
              className="icon-btn"
              title={t('ws.rename')}
              onClick={() => startRenameSession(s.id, s.title)}
            >
              <Pencil size={12} />
            </button>
            <button
              className="icon-btn"
              title={t('common.delete')}
              onClick={() => setConfirm({ kind: 'session', id: s.id, label: s.title })}
            >
              <Trash2 size={12} />
            </button>
          </span>
        )}
      </div>
    );
  };

  // 收起：只留一条窄栏，点一下或 Ctrl+B 回来
  if (collapsed) {
    return (
      <aside className="ws-panel ws-collapsed">
        <button
          className="icon-btn ws-toggle"
          onClick={() => updateSettings({ workspacePanelCollapsed: false })}
          title={t('ws.expand')}
        >
          <PanelLeftOpen size={15} />
        </button>
        <div className="ws-rail-label">{t('ws.title')}</div>
      </aside>
    );
  }

  return (
    <>
      <aside className="ws-panel">
        <div className="ws-head">
          <h2>{t('ws.title')}</h2>
          <button
            className="icon-btn"
            onClick={() => updateSettings({ workspacePanelCollapsed: true })}
            title={t('ws.collapse')}
          >
            <PanelLeftClose size={15} />
          </button>
          <button className="icon-btn" onClick={pickFolder} title={t('ws.import')}>
            <FolderPlus size={16} />
          </button>
        </div>

        <div className="ws-tree">
          {workspaces.length === 0 && (
            <div style={{ padding: '24px 12px', color: 'var(--text-faint)', fontSize: 13 }}>
              {t('ws.empty')}
            </div>
          )}

          {workspaces.map((ws) => {
            const wsSessions = sessions
              .filter((s) => s.workspaceId === ws.id)
              .sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1));
            const open = isOpen(expanded, ws.id, activeWs ?? null);

            return (
              <div className="ws-group" key={ws.id}>
                <div
                  className={`ws-row ${ws.id === activeWs ? 'active' : ''}`}
                  onClick={() => {
                    if (ws.id === activeWs) {
                      // 已经是当前工作区：这一击就是纯折叠/展开，不重复 select
                      toggle(ws.id);
                      return;
                    }
                    setExpanded((e) => expand(e, ws.id));
                    void selectWorkspace(ws.id);
                  }}
                >
                  <span
                    className="ws-chevron"
                    aria-hidden
                    onClick={(e) => {
                      // 只折叠/展开，不切换工作区：想收起当前工作区时不用被迫切走
                      e.stopPropagation();
                      toggle(ws.id);
                    }}
                  >
                    {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                  </span>
                  {/* 展开时用开盖图标，收起用合盖 —— 一眼能看出这层有没有展开 */}
                  <span
                    className={`ws-folder${ws.id === activeWs ? ' active' : ''}`}
                    aria-hidden
                  >
                    {open ? <FolderOpen size={15} /> : <Folder size={15} />}
                  </span>
                  {editingWs === ws.id ? (
                    <input
                      autoFocus
                      value={draft}
                      onClick={(e) => e.stopPropagation()}
                      onChange={(e) => setDraft(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') void commitRenameWs(ws.id);
                        if (e.key === 'Escape') setEditingWs(null);
                      }}
                      style={{ height: 24, padding: '0 6px' }}
                    />
                  ) : (
                    <span className="name" title={ws.path}>
                      {ws.name}
                    </span>
                  )}
                  <span className="count">{wsSessions.length}</span>

                  <span className="row-actions" onClick={(e) => e.stopPropagation()}>
                    {editingWs === ws.id ? (
                      <>
                        <button className="icon-btn" onClick={() => void commitRenameWs(ws.id)}>
                          <Check size={13} />
                        </button>
                        <button className="icon-btn" onClick={() => setEditingWs(null)}>
                          <X size={13} />
                        </button>
                      </>
                    ) : (
                      <>
                        <button
                          className="icon-btn"
                          title={t('ws.newSession')}
                          onClick={() => {
                            void selectWorkspace(ws.id).then(() => createSession(ws.id));
                            setExpanded((e) => ({ ...e, [ws.id]: true }));
                          }}
                        >
                          <MessageSquarePlus size={13} />
                        </button>
                        <button
                          className="icon-btn"
                          title={t('ws.rename')}
                          onClick={() => startRenameWs(ws.id, ws.name)}
                        >
                          <Pencil size={13} />
                        </button>
                        <button
                          className="icon-btn"
                          title={t('ws.backup')}
                          onClick={() => void backupWorkspace(ws.id)}
                        >
                          <Download size={13} />
                        </button>
                        <button
                          className="icon-btn"
                          title={t('ws.restore')}
                          onClick={() => void pickBackup(ws.id, ws.path)}
                        >
                          <Upload size={13} />
                        </button>
                        <button
                          className="icon-btn"
                          title={t('ws.remove')}
                          onClick={() =>
                            setConfirm({ kind: 'ws', id: ws.id, label: ws.name })
                          }
                        >
                          <Trash2 size={13} />
                        </button>
                      </>
                    )}
                  </span>
                </div>

                {open && (
                  <div className="ws-sessions">
                    {wsSessions.length === 0 && (
                      <div
                        className="session-row"
                        style={{ color: 'var(--text-faint)', cursor: 'default' }}
                      >
                        {t('ws.noSessions')}
                      </div>
                    )}
                    {wsSessions
                      .filter((s) => !s.parentId)
                      .map((s) => {
                        // 分支挂在原对话下面，成一棵子树（按分支序号升序）
                        const branches = wsSessions
                          .filter((b) => b.parentId === s.id)
                          .sort((a, b) => (a.branchIndex ?? 0) - (b.branchIndex ?? 0));
                        return (
                          <Fragment key={s.id}>
                            {renderSessionRow(s, ws.id)}
                            {branches.map((b) => renderSessionRow(b, ws.id))}
                          </Fragment>
                        );
                      })}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </aside>

      {confirm && (
        <div className="modal-mask" onClick={() => setConfirm(null)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <h3>{confirm.kind === 'ws' ? t('ws.confirmRemoveTitle') : t('ws.confirmDeleteSessionTitle')}</h3>
            <div className="modal-desc">
              {confirm.kind === 'ws' ? (
                <>
                  {t('ws.confirmRemoveBody', { name: confirm.label })}
                </>
              ) : (
                <>
                  {(() => {
                    // 删除父对话会把其下的分支一起带走 —— 明确告诉用户会删几个分支
                    const n = sessions.filter((x) => x.parentId === confirm.id).length;
                    return n > 0
                      ? t('ws.confirmDeleteSessionBodyBranches', { name: confirm.label, n })
                      : t('ws.confirmDeleteSessionBody', { name: confirm.label });
                  })()}
                </>
              )}
            </div>
            <div className="modal-actions">
              <button onClick={() => setConfirm(null)}>{t('common.cancel')}</button>
              <button className="danger" onClick={() => void doConfirm()}>
                {confirm.kind === 'ws' ? t('common.remove') : t('common.delete')}
              </button>
            </div>
          </div>
        </div>
      )}

      {backupPicker && (
        <div className="modal-mask" onClick={() => setBackupPicker(null)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <h3>{t('ws.pickBackup')}</h3>
            <div className="modal-desc">
              {t('ws.restoreNote')}
            </div>
            <div style={{ maxHeight: 280, overflowY: 'auto' }}>
              {backupPicker.files.map((f) => (
                <div
                  key={f}
                  className="list-card"
                  style={{ cursor: 'pointer' }}
                  onClick={() => {
                    const target = backupPicker.wsId;
                    setBackupPicker(null);
                    void restoreWorkspace(target, f);
                  }}
                >
                  <div className="grow">
                    <div className="mono">{f}</div>
                  </div>
                </div>
              ))}
            </div>
            <div className="modal-actions">
              <button onClick={() => setBackupPicker(null)}>{t('common.cancel')}</button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}

export { selectWorkspaceSessions };
