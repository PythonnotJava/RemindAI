import { archiveKey } from './branches';
// 会话备份 —— 对应需求里的「工作目录下面的对话切换和备份」。
//
// 设计取舍：
// - 备份的粒度为「整个工作区的全部会话 + 消息」，存成一个 JSON 文件
// - 走 Rust 侧的文件能力写盘，用户用系统对话框选位置
// - 恢复时按 id 去重合并，不覆盖已有的同名会话，避免误删数据
//
// 不引入 zip / sqlite 这样的重依赖：会话数据本身是纯 JSON，
// 单文件足够，也便于用户自己查看和版本管理（可以放进 git）。

import { api } from '@/ui/api';
import type { Message, Session } from '@/core/types';

import { t } from '@/core/i18n';
/** 备份文件的固定格式版本，将来格式变更时用于迁移 */
export const BACKUP_FORMAT = 'remindai.v2.workspace-backup';
export const BACKUP_VERSION = 1;

export interface WorkspaceBackup {
  format: typeof BACKUP_FORMAT;
  version: number;
  createdAt: string;
  workspace: {
    id: string;
    name: string;
    path: string;
  };
  sessions: Session[];
  /** sessionId -> 消息列表 */
  messages: Record<string, Message[]>;
}

/**
 * 组装一个工作区的备份对象（纯函数，便于测试）。
 */
export function buildBackup(
  workspace: { id: string; name: string; path: string },
  allSessions: Session[],
  allMessages: Record<string, Message[]>,
  now: string = new Date().toISOString(),
): WorkspaceBackup {
  const sessions = allSessions.filter((s) => s.workspaceId === workspace.id);
  const messages: Record<string, Message[]> = {};
  for (const s of sessions) {
    messages[s.id] = allMessages[s.id] ?? [];
    const key = archiveKey(s.id);
    if (allMessages[key]?.length) messages[key] = allMessages[key];
  }
  return {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    createdAt: now,
    workspace: {
      id: workspace.id,
      name: workspace.name,
      path: workspace.path,
    },
    sessions,
    messages,
  };
}

/** 校验一个解析出来的对象是否是合法备份 */
export function isValidBackup(value: unknown): value is WorkspaceBackup {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  if (v.format !== BACKUP_FORMAT) return false;
  if (typeof v.version !== 'number') return false;
  if (!Array.isArray(v.sessions)) return false;
  if (!v.messages || typeof v.messages !== 'object') return false;
  if (!v.workspace || typeof v.workspace !== 'object') return false;
  return true;
}

export interface RestorePlan {
  /** 需要新增的会话（已存在的 id 会被跳过） */
  newSessions: Session[];
  /** 需要新增的消息映射 */
  newMessages: Record<string, Message[]>;
  /** 被跳过（已存在）的会话数 */
  skippedCount: number;
}

/**
 * 计算恢复计划（纯函数）。
 *
 * 原则：**只增不删**。已存在的会话 id 一律跳过，绝不覆盖用户的现有数据。
 * 恢复的会话会被重新挂到目标工作区上（备份来自另一个工作区时也能用）。
 */
export function planRestore(
  backup: WorkspaceBackup,
  existingSessions: Session[],
  targetWorkspaceId: string,
): RestorePlan {
  const existingIds = new Set(existingSessions.map((s) => s.id));
  const newSessions: Session[] = [];
  const newMessages: Record<string, Message[]> = {};
  let skippedCount = 0;

  for (const s of backup.sessions) {
    if (existingIds.has(s.id)) {
      skippedCount++;
      continue;
    }
    newSessions.push({ ...s, workspaceId: targetWorkspaceId });
    newMessages[s.id] = backup.messages[s.id] ?? [];
    const key = archiveKey(s.id);
    if (backup.messages[key]?.length) newMessages[key] = backup.messages[key];
  }

  return { newSessions, newMessages, skippedCount };
}

/** 生成建议的文件名，如 RemindAI-myproject-20261201-2013.json */
export function suggestBackupFileName(workspaceName: string, now = new Date()): string {
  const safe = workspaceName.replace(/[\\/:*?"<>|]/g, '_').slice(0, 40);
  const pad = (n: number) => String(n).padStart(2, '0');
  const stamp =
    `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}` +
    `-${pad(now.getHours())}${pad(now.getMinutes())}`;
  return `RemindAI-${safe}-${stamp}.json`;
}

/** 把备份写到磁盘（走 Rust 的文件能力） */
export async function writeBackup(
  workspacePath: string,
  backup: WorkspaceBackup,
  fileName: string,
): Promise<void> {
  await api.fsWrite(workspacePath, fileName, JSON.stringify(backup, null, 2), 'overwrite');
}

/** 从磁盘读回备份并校验 */
export async function readBackup(
  workspacePath: string,
  fileName: string,
): Promise<WorkspaceBackup> {
  const out = await api.fsRead(workspacePath, fileName);
  let parsed: unknown;
  try {
    parsed = JSON.parse(out.content);
  } catch {
    throw new Error(t('store.notBackup'));
  }
  if (!isValidBackup(parsed)) {
    throw new Error(t('store.notBackup'));
  }
  return parsed;
}
