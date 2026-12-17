import { describe, expect, it } from 'vitest';
import { autoTitle } from './title';

describe('autoTitle', () => {
  it('去掉开头客套，留下真正要做的事', () => {
    expect(autoTitle('帮我写一份会议通知')).toBe('写一份会议通知');
    expect(autoTitle('麻烦你帮我分析下这个表格')).toBe('分析下这个表格');
    expect(autoTitle('请帮我做一个柱状图')).toBe('做一个柱状图');
    expect(autoTitle('我想看一下销售数据')).toBe('看一下销售数据');
  });

  it('只取第一句，不要整段', () => {
    expect(autoTitle('帮我做个销售同比表。顺便画个柱状图')).toBe('做个销售同比表');
  });

  it('超长截断加省略号', () => {
    const t = autoTitle('把这份两万字的年度总结压缩成五百字以内的要点清单并列出来');
    expect([...t].length).toBeLessThanOrEqual(19); // 18 + 省略号
    expect(t.endsWith('…')).toBe(true);
  });

  it('斜杠命令取描述，没描述就用命令名', () => {
    expect(autoTitle('/skill-cti 写一份请假条')).toBe('写一份请假条');
    expect(autoTitle('/archify-draw')).toBe('/archify-draw');
  });

  it('剥掉 markdown 噪音与链接', () => {
    expect(autoTitle('## 帮我看看 `config.ts` 这个文件')).toBe('看看 config.ts 这个文件');
    expect(autoTitle('总结 https://example.com/a/b 这一页')).toBe('总结 这一页');
  });

  it('空输入回落到兜底值', () => {
    expect(autoTitle('')).toBe('新对话');
    expect(autoTitle('   ')).toBe('新对话');
    expect(autoTitle('帮我')).toBe('新对话');
    expect(autoTitle('', { fallback: 'New chat' })).toBe('New chat');
  });

  it('中英混排按字符数截断，不切坏代理对', () => {
    const t = autoTitle('请把 RemindAI 的这篇英文 README 翻译成中文并保持格式');
    expect(t.length).toBeGreaterThan(0);
    expect(t).not.toContain('\uFFFD');
  });

  it('不改动已经是好标题的短句', () => {
    expect(autoTitle('查杭州天气')).toBe('查杭州天气');
  });
});
