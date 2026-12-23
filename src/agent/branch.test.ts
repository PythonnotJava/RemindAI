// 分叉分支的会话转写：有界、保留目标与最近进展。
import { describe, expect, it } from 'vitest';
import { renderBranchTranscript, BRANCH_TRANSCRIPT_LIMIT } from './branch';
import type { Message } from '@/core/types';

const msg = (over: Partial<Message>): Message =>
  ({ id: 'm', sessionId: 's', role: 'assistant', content: '', createdAt: '', ...over }) as Message;

describe('分支上下文转写', () => {
  it('保留用户与助手正文，工具只留名字与次数（不带参数/结果）', () => {
    const text = renderBranchTranscript([
      msg({ role: 'user', content: '把按钮宽度改成 42' }),
      msg({
        content: '好的，先看一下文件。',
        toolCalls: [
          { id: 'c1', name: 'fs_read', arguments: { path: 'a.candle' }, result: 'x'.repeat(5000) },
          { id: 'c2', name: 'fs_read', arguments: { path: 'b.candle' }, result: 'y'.repeat(5000) },
          { id: 'c3', name: 'fs_write', arguments: { path: 'a.candle', content: 'z'.repeat(5000) } },
        ],
      }),
    ]);
    expect(text).toContain('【用户】把按钮宽度改成 42');
    expect(text).toContain('【助手】好的，先看一下文件。');
    expect(text).toContain('【工具调用】fs_read×2、fs_write（共 3 次）');
    // 参数、结果不进转写（否则一次长会话就是几百 MB）
    expect(text).not.toContain('a.candle');
    expect(text).not.toContain('zzzzz');
  });

  it('正文过长会截断单个块', () => {
    const text = renderBranchTranscript([msg({ role: 'user', content: 'x'.repeat(5000) })]);
    expect(text.length).toBeLessThan(3100);
    expect(text.endsWith('…')).toBe(true);
  });

  it('整份转写超过上限时保留头部目标与尾部进展，中间省略', () => {
    const list: Message[] = [];
    for (let i = 0; i < 60; i++) {
      list.push(msg({ role: 'user', content: `第 ${i} 步：${'内容'.repeat(900)}` }));
    }
    const text = renderBranchTranscript(list, 20_000);
    expect(text.length).toBeLessThanOrEqual(20_100);
    expect(text).toContain('【用户】第 0 步');
    expect(text).toContain('【用户】第 59 步');
    expect(text).toContain('中间省略');
  });

  it('没有消息时返回空串', () => {
    expect(renderBranchTranscript([])).toBe('');
    // 默认上限足够大：正常会话不会触发省略
    expect(BRANCH_TRANSCRIPT_LIMIT).toBeGreaterThan(100_000);
  });
});
