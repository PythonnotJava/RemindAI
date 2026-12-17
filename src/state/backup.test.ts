import { describe, it, expect } from 'vitest';
import {
  buildBackup,
  planRestore,
  isValidBackup,
  suggestBackupFileName,
  BACKUP_FORMAT,
  BACKUP_VERSION,
  type WorkspaceBackup,
} from './backup';
import type { Message, Session } from '@/core/types';

function sess(id: string, wsId: string, title = 't'): Session {
  return {
    id,
    workspaceId: wsId,
    title,
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
    modelCardId: 'm1',
  };
}

function msg(id: string, sid: string): Message {
  return {
    id,
    sessionId: sid,
    role: 'user',
    content: 'hi',
    createdAt: '2026-01-01T00:00:00Z',
  };
}

describe('buildBackup', () => {
  const ws = { id: 'w1', name: 'proj', path: '/p' };

  it('只打包目标工作区的会话', () => {
    const sessions = [sess('s1', 'w1'), sess('s2', 'w2')];
    const b = buildBackup(ws, sessions, {});
    expect(b.sessions).toHaveLength(1);
    expect(b.sessions[0]?.id).toBe('s1');
  });

  it('带上对应消息', () => {
    const sessions = [sess('s1', 'w1')];
    const b = buildBackup(ws, sessions, { s1: [msg('m1', 's1')] });
    expect(b.messages.s1).toHaveLength(1);
  });

  it('缺失的消息补为空数组而不是 undefined', () => {
    const b = buildBackup(ws, [sess('s1', 'w1')], {});
    expect(b.messages.s1).toEqual([]);
  });

  it('写入格式与版本号', () => {
    const b = buildBackup(ws, [], {});
    expect(b.format).toBe(BACKUP_FORMAT);
    expect(b.version).toBe(BACKUP_VERSION);
  });

  it('无会话时也能正常产出', () => {
    const b = buildBackup(ws, [], {});
    expect(b.sessions).toEqual([]);
    expect(b.messages).toEqual({});
  });
});

describe('isValidBackup', () => {
  const valid: WorkspaceBackup = {
    format: BACKUP_FORMAT,
    version: 1,
    createdAt: '2026-01-01T00:00:00Z',
    workspace: { id: 'w1', name: 'p', path: '/p' },
    sessions: [],
    messages: {},
  };

  it('接受合法备份', () => {
    expect(isValidBackup(valid)).toBe(true);
  });

  it('拒绝 null / 非对象', () => {
    expect(isValidBackup(null)).toBe(false);
    expect(isValidBackup('str')).toBe(false);
    expect(isValidBackup(42)).toBe(false);
  });

  it('拒绝格式不符', () => {
    expect(isValidBackup({ ...valid, format: 'other' })).toBe(false);
  });

  it('拒绝缺字段', () => {
    expect(isValidBackup({ ...valid, sessions: undefined })).toBe(false);
    expect(isValidBackup({ ...valid, messages: undefined })).toBe(false);
    expect(isValidBackup({ ...valid, version: undefined })).toBe(false);
  });
});

describe('planRestore', () => {
  const backup: WorkspaceBackup = {
    format: BACKUP_FORMAT,
    version: 1,
    createdAt: '2026-01-01T00:00:00Z',
    workspace: { id: 'w1', name: 'p', path: '/p' },
    sessions: [sess('s1', 'w1'), sess('s2', 'w1')],
    messages: { s1: [msg('m1', 's1')], s2: [msg('m2', 's2')] },
  };

  it('全部新增时都恢复', () => {
    const plan = planRestore(backup, [], 'w9');
    expect(plan.newSessions).toHaveLength(2);
    expect(plan.skippedCount).toBe(0);
  });

  it('已存在的会话被跳过，不覆盖', () => {
    const plan = planRestore(backup, [sess('s1', 'w9')], 'w9');
    expect(plan.newSessions).toHaveLength(1);
    expect(plan.newSessions[0]?.id).toBe('s2');
    expect(plan.skippedCount).toBe(1);
  });

  it('恢复的会话挂到目标工作区', () => {
    const plan = planRestore(backup, [], 'target-ws');
    expect(plan.newSessions.every((s) => s.workspaceId === 'target-ws')).toBe(true);
  });

  it('只为主新增的会话带消息', () => {
    const plan = planRestore(backup, [sess('s1', 'w9')], 'w9');
    expect(plan.newMessages.s1).toBeUndefined();
    expect(plan.newMessages.s2).toHaveLength(1);
  });

  it('全部已存在时不产生任何新增', () => {
    const plan = planRestore(backup, [sess('s1', 'w9'), sess('s2', 'w9')], 'w9');
    expect(plan.newSessions).toHaveLength(0);
    expect(plan.skippedCount).toBe(2);
  });
});

describe('suggestBackupFileName', () => {
  it('包含工作区名与时间戳', () => {
    const name = suggestBackupFileName('myproj', new Date(2026, 11, 1, 20, 13));
    expect(name).toBe('RemindAI-myproj-20261201-2013.json');
  });

  it('过滤文件名非法字符', () => {
    const name = suggestBackupFileName('a/b:c*d?', new Date(2026, 0, 1, 0, 0));
    expect(name).not.toMatch(/[\\/:*?"<>|]/);
    expect(name).toContain('RemindAI-');
  });

  it('超长名称被截断', () => {
    const name = suggestBackupFileName('x'.repeat(100), new Date(2026, 0, 1, 0, 0));
    expect(name.length).toBeLessThan(90);
  });
});
