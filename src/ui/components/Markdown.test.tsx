import { describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

// 渲染层不依赖真实 Tauri：opener 在 Node 下会碰 window，替换掉即可
vi.mock('@tauri-apps/plugin-opener', () => ({
  openUrl: async () => undefined,
  openPath: async () => undefined,
}));

const { Markdown } = await import('./Markdown');

const md = (content: string): string =>
  renderToStaticMarkup(createElement(Markdown, { content }));

describe('Markdown 渲染', () => {
  it('标题渲染成 h2/h3 而不是原样井号', () => {
    const html = md('## 二级标题\n\n### 三级标题');
    expect(html).toContain('<h2>二级标题</h2>');
    expect(html).toContain('<h3>三级标题</h3>');
    expect(html).not.toContain('## 二级标题');
  });

  it('GFM 表格渲染成真正的 table', () => {
    const html = md('| 名称 | 状态 |\n| --- | --- |\n| Markdown | 完成 |');
    expect(html).toContain('<table>');
    expect(html).toContain('<th>名称</th>');
    expect(html).toContain('<td>完成</td>');
    expect(html).toContain('md-table-wrap');
  });

  it('流式输出时表格也成表（不是竖线原文）', () => {
    // 以前 streaming 时候把 remark-gfm 整个关了 → 跑任务时满屏 `| a | b |`，
    // 等跑完才变回表格。GFM 流式也要跑，只有公式（KaTeX）才延后。
    const html = renderToStaticMarkup(
      createElement(Markdown, {
        content: '| 名称 | 状态 |\n| --- | --- |\n| Markdown | 完成 |',
        streaming: true,
      }),
    );
    expect(html).toContain('<table>');
    expect(html).toContain('<th>名称</th>');
    expect(html).not.toContain('| --- |');
  });

  it('流式输出时公式仍然延后（半截 $ 不乱解析）', () => {
    const html = renderToStaticMarkup(
      createElement(Markdown, { content: '未闭合 $x^2', streaming: true }),
    );
    expect(html).not.toContain('katex');
  });

  it('代码块带语言标签和操作按钮', () => {
    const html = md('```ts\nconst a = 1;\n```');
    expect(html).toContain('code-block');
    expect(html).toContain('code-lang');
    expect(html).toContain('ts');
    expect(html).toContain('<pre>');
    expect(html).toContain('const a = 1;');
  });

  it('行内代码不会被当成代码块', () => {
    const html = md('这是 `inline` 代码');
    expect(html).toContain('md-inline-code');
    expect(html).not.toContain('code-block');
  });

  it('HTML 代码块出现预览按钮', () => {
    const html = md('```html\n<div>x</div>\n```');
    expect(html).toContain('code-block');
    // 预览/复制两个按钮
    expect((html.match(/code-btn/g) ?? []).length).toBeGreaterThanOrEqual(2);
  });

  it('无序列表与有序列表', () => {
    const html = md('- a\n- b\n\n1. c\n2. d');
    expect(html).toContain('<ul>');
    expect(html).toContain('<ol>');
    expect(html).toContain('<li>a</li>');
  });

  it('引用块', () => {
    const html = md('> 引用内容');
    expect(html).toContain('<blockquote>');
    expect(html).toContain('引用内容');
  });

  it('链接渲染成 a 标签', () => {
    const html = md('[RemindAI](https://example.com)');
    expect(html).toContain('<a');
    expect(html).toContain('https://example.com');
  });

  it('加粗与删除线（GFM）', () => {
    const html = md('**粗体** 和 ~~删除~~');
    expect(html).toContain('<strong>粗体</strong>');
    expect(html).toContain('<del>删除</del>');
  });

  it('纯文本原样输出，不会崩', () => {
    const html = md('就是一句普通的话');
    expect(html).toContain('就是一句普通的话');
  });

  it('空内容不报错', () => {
    expect(() => md('')).not.toThrow();
  });
});
