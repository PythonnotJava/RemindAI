// 对话导出（前端侧）。
//
// 前端负责把消息拼成 Markdown——它才知道消息结构、角色、工具调用怎么归纳。
// 格式转换交给 Rust + pandoc（见 export.rs）。

import { invoke } from '@tauri-apps/api/core';
import { save } from '@tauri-apps/plugin-dialog';
import type { Message } from '@/core/types';

interface Env<T> {
  ok: boolean;
  data: T | null;
  error: string | null;
}

async function call<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  const res = await invoke<Env<T>>(cmd, args);
  if (!res.ok) throw new Error(res.error ?? `命令 ${cmd} 失败`);
  return res.data as T;
}

export type ExportFormat = 'md' | 'html' | 'docx' | 'pdf';

export const FORMAT_LABELS: Record<ExportFormat, string> = {
  md: 'Markdown (.md)',
  html: 'HTML (.html)',
  docx: 'Word (.docx)',
  pdf: 'PDF (.pdf)',
};

/**
 * 把消息拼成 Markdown。
 *
 * 工具调用折叠成一行摘要——展开成完整 JSON 会让导出文件不可读。
 */
export function buildMarkdown(
  title: string,
  workspaceName: string,
  messages: Message[],
): string {
  const lines: string[] = [];
  lines.push(`# ${title}`, '');
  lines.push(`- 工作区：${workspaceName}`);
  lines.push(`- 导出时间：${new Date().toLocaleString('zh-CN')}`);
  lines.push(`- 消息数：${messages.length}`, '');
  lines.push('---', '');

  for (const m of messages) {
    if (m.role === 'tool') continue; // 工具结果对读者无意义，丢掉
    const label = m.role === 'user' ? '你' : m.role === 'assistant' ? 'RemindAI' : '系统';

    lines.push(`## ${label}`, '');

    if (m.toolCalls?.length) {
      const names = [...new Set(m.toolCalls.map((t) => t.name))];
      lines.push(`> 调用工具：${names.join('、')}`, '');
    }
    if (m.reasoning) {
      lines.push('<details><summary>思考过程</summary>', '', m.reasoning, '', '</details>', '');
    }
    if (m.content) {
      lines.push(m.content, '');
    }
    if (m.interrupted) {
      lines.push('_（该条被用户中断）_', '');
    }
  }

  return lines.join('\n');
}

/** 导出对话：弹保存框 → 调 Rust 转换 */
export async function exportConversation(
  title: string,
  workspaceName: string,
  messages: Message[],
  format: ExportFormat,
  pandocPath?: string,
): Promise<{ path: string; format: string; bytes: number }> {
  const md = buildMarkdown(title, workspaceName, messages);

  const safeName = title.replace(/[\\/:*?"<>|]/g, '_').slice(0, 60) || '对话';
  const target = await save({
    defaultPath: `${safeName}.${format}`,
    filters: [{ name: FORMAT_LABELS[format], extensions: [format] }],
  });

  if (!target) throw new Error('已取消');

  return call<{ path: string; format: string; bytes: number }>(
    'export_conversation',
    {
      markdown: md,
      outPath: target,
      pandocPath: pandocPath ?? null,
    },
  );
}


export interface UpdateInfo {
  current: string;
  latest: string;
  has_update: boolean;
  changelog: string;
  url: string;
}

/** 检查更新（走 Rust，绕开 WebView 的 CORS） */
export async function checkUpdate(currentVersion: string): Promise<UpdateInfo> {
  return call<UpdateInfo>('check_update', { currentVersion });
}
