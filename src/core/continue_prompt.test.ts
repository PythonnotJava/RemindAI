import { describe, expect, it } from 'vitest';
import { buildContinuePrompt } from './continue_prompt';

describe('「继续」提示词', () => {
  it('明确说清上下文还在、从断点接着做', () => {
    const p = buildContinuePrompt('429 Too Many Requests');
    expect(p).toContain('继续');
    expect(p).toContain('上下文都在');
    expect(p).toContain('从断点接着做');
    expect(p).toContain('不要重头再来');
    expect(p).toContain('429 Too Many Requests');
  });

  it('没有错误信息也能用（不出现空的"出错信息：")', () => {
    const p = buildContinuePrompt();
    expect(p).not.toContain('出错信息');
    expect(p).toContain('从断点接着做');
  });

  it('错误信息过长/带换行会被压成一行并截断（别把整页堆栈塞进提示词）', () => {
    const long = `boom\n${'x'.repeat(500)}`;
    const p = buildContinuePrompt(long);
    const line = p.split('\n').find((l) => l.startsWith('出错信息：')) ?? '';
    expect(line.length).toBeLessThanOrEqual(320);
    expect(line.startsWith('出错信息：boom x')).toBe(true);
  });
});
