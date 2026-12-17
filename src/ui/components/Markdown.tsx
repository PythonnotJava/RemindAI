// Markdown 渲染。
//
// V1 用 flutter_markdown + 一堆自定义 block，能做的事这里都要有：
//   - 代码块 Copy code
//   - HTML 代码块 源码/预览 切换
//   - 链接点击用系统浏览器打开（不在应用内导航）
//   - 内联图片点击全屏 → 另存为 / 系统打开
//
// 为什么不接 shiki：语法高亮不是 V1 的功能点，而 shiki 要加载
// 语法与 wasm，会把首屏拖慢好几百毫秒。这里用等宽字体 + 主题色，
// 观感够用，代价几乎为零。将来要加高亮再替换 CodeBlock 即可。

import { memo, useRef, useState, useEffect } from 'react';
import { api } from '@/ui/api';
import ReactMarkdown, { defaultUrlTransform } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import rehypeKatex from 'rehype-katex';
// KaTeX 的样式与字体由 Vite 一起打包，不依赖 CDN
import 'katex/dist/katex.min.css';
import { openUrl } from '@tauri-apps/plugin-opener';
import { call } from '@/ui/api';
import { ImageViewer } from '@/ui/components/ImageViewer';
import { LocalImage } from '@/ui/components/LocalImage';
import { isLocalPath, resolveLocalImagePath } from '@/core/paths';
import { useApp } from '@/state/store';
import {
  Check,
  Copy,
  Code2,
  Eye,
  ExternalLink,
  X,
  FileDown,
  Film,
  Play, CircleAlert } from 'lucide-react';
import { saveImageAs } from '@/core/longshot';
import { useT } from '@/ui/i18n';

export interface MarkdownProps {
  content: string;
  /** 流式输出时不做重活，避免每帧重建 */
  streaming?: boolean;
}

export const Markdown = memo(function Markdown({ content, streaming }: MarkdownProps) {
  // 图片若是相对路径，要按当前工作区根目录解析成绝对路径
  const workspacePath = useApp(
    (s) => s.workspaces.find((w) => w.id === s.activeWorkspaceId)?.path ?? null,
  );
  const [preview, setPreview] = useState<{ url: string; path: string } | null>(null);
  const [html, setHtml] = useState<string | null>(null);

  return (
    <>
      <div className="md">
        <ReactMarkdown
          /*
           * 默认的 URL 清洗会把 `C:/...` 当成未知协议整段剥掉，
           * 导致工具生成的本地图片渲染成空 src。
           * 这里只对「图片 src 且看起来是本地路径」放行，
           * 其余（尤其是 href）继续走默认清洗，避免引入 XSS 面。
           */
          urlTransform={(url, key) =>
            key === 'src' && isLocalPath(url) ? url : defaultUrlTransform(url)
          }
          /*
           * 流式输出时：GFM 照跑，公式先不跑。
           *
           * 表格/任务列表/删除线要边流边成表 —— 关掉 GFM 的话，跑任务时
           * 满屏都是 `| 列 | 列 |` 的竖线原文，等跑完才变回来，读起来像坏了。
           * 公式（remark-math + KaTeX）才是贵的那部分：半截 `$...` 还没闭合就
           * 解析失败，整段文本每 150ms 全量走一遍 KaTeX 是思考时卡顿的主因，
           * 所以流式期间继续跳过它；流结束后 streaming 变 false 会完整解析一次。
           */
          remarkPlugins={streaming ? [remarkGfm] : [remarkGfm, remarkMath]}
          rehypePlugins={streaming ? [] : [rehypeKatex]}
          components={{
            // 代码块：pre 里包着 code，在这里统一接管
            pre({ children }) {
              const el = children as
                | { props?: { className?: string; children?: unknown } }
                | undefined;
              const className = el?.props?.className ?? '';
              const lang = /language-([\w+-]+)/.exec(className)?.[1] ?? '';
              const text = extractText(el?.props?.children);
              return (
                <CodeBlock lang={lang} code={text} onPreviewHtml={setHtml} />
              );
            },
            // 行内代码
            code({ children, className }) {
              return <code className={className ?? 'md-inline-code'}>{children}</code>;
            },
            a({ href, children }) {
              // 视频文件渲染成卡片而不是普通链接：
              // 直接内联播放会让长对话变得很吵，先给个占位卡更克制。
              if (href && VIDEO_RE.test(href)) {
                return <VideoCard src={href} label={String(children)} />;
              }
              return (
                <a
                  href={href}
                  onClick={(e) => {
                    e.preventDefault();
                    if (href) void openUrl(href).catch(() => undefined);
                  }}
                  title={href}
                >
                  {children}
                  <ExternalLink size={10} style={{ verticalAlign: 0, marginLeft: 2, opacity: 0.5 }} />
                </a>
              );
            },
            img({ src, alt }) {
              const raw = typeof src === 'string' ? src : '';
              if (!raw) return null;

              // data: / http(s): 这类地址直接交给 <img>
              if (/^(data|https?|blob):/i.test(raw)) {
                return (
                  <img
                    className="md-img"
                    src={raw}
                    alt={alt ?? ''}
                    loading="lazy"
                    decoding="async"
                    onClick={() => setPreview({ url: raw, path: '' })}
                  />
                );
              }

              // 本地文件：解析成绝对路径，再让 Rust 读成 data URL。
              // 不走 asset 协议——那台 WebView2 加载不了 asset.localhost。
              const abs = resolveLocalImagePath(raw, workspacePath);
              return (
                <LocalImage
                  path={abs}
                  alt={alt}
                  onOpen={(dataUrl) => setPreview({ url: dataUrl, path: abs })}
                  // 右键：用系统默认看图程序打开这张本地图片。
                  // 之前是 preventDefault + openUrl('')，等于右键没反应。
                  onContextMenu={(e) => {
                    e.preventDefault();
                    void api
                      .openPathExternal(abs)
                      .catch((err: unknown) =>
                        console.warn('打开图片失败', err),
                      );
                  }}
                  onBroken={() => undefined}
                />
              );
            },
            table({ children }) {
              return <TableBlock>{children}</TableBlock>;
            },
          }}
        >
          {content}
        </ReactMarkdown>
      </div>

      {preview && (
        <ImageViewer
          src={preview.url}
          path={preview.path || undefined}
          onClose={() => setPreview(null)}
        />
      )}
      {html && <HtmlPreview html={html} onClose={() => setHtml(null)} />}
    </>
  );
});

/** 从 React 节点树里提取纯文本 */
function extractText(node: unknown): string {
  if (node == null) return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(extractText).join('');
  if (typeof node === 'object' && 'props' in (node as Record<string, unknown>)) {
    const props = (node as { props?: { children?: unknown } }).props;
    return extractText(props?.children);
  }
  return '';
}

/** 代码块：语言标签 + 复制 + （HTML 时）源码/预览切换 */
function CodeBlock({
  lang,
  code,
  onPreviewHtml,
}: {
  lang: string;
  code: string;
  onPreviewHtml: (html: string) => void;
}) {
  const t = useT();
  const [copied, setCopied] = useState(false);
  const isHtml = lang === 'html' || lang === 'htm';
  const isSvg = lang === 'svg' || /^\s*<svg/i.test(code);
  const looksLikeHtml = /^\s*<(!doctype|html|div|span|p|svg)/i.test(code);

  /** 把代码块内容当作文件下载（HTML 卡片 / SVG 矢量图都走这里） */
  const saveCard = (content: string, ext: 'html' | 'svg') => {
    const mime = ext === 'svg' ? 'image/svg+xml' : 'text/html';
    const blob = new Blob([content], { type: `${mime};charset=utf-8` });
    void saveImageAs(URL.createObjectURL(blob), `card-${Date.now()}.${ext}`, ext).catch(
        () => undefined,
      );
  };

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      // 剪贴板不可用时静默失败，不打断阅读
    }
  };

  return (
    <div className="code-block">
      <div className="code-head">
        <span className="code-lang">{lang || 'text'}</span>
        <div className="code-actions">
          {(isHtml || looksLikeHtml) && (
            <>
              <button
                className="code-btn"
                onClick={() => onPreviewHtml(code)}
                title={t('md.previewHtml')}
              >
                <Eye size={12} />
              </button>
              <button
                className="code-btn"
                onClick={() => saveCard(code, isSvg ? 'svg' : 'html')}
                title={t('md.saveCard')}
              >
                <FileDown size={12} />
              </button>
            </>
          )}
          <button className="code-btn" onClick={() => void copy()} title={t('common.copy')}>
            {copied ? <Check size={12} /> : <Copy size={12} />}
            <span>{copied ? t('md.copied') : t('md.copyCode')}</span>
          </button>
        </div>
      </div>
      <pre>
        <code>{code}</code>
      </pre>
    </div>
  );
}

/**
 * 表格：右上角一个复制按钮，复制成 TSV。
 *
 * 为什么是 TSV 而不是 Markdown：粘进 Excel / 飞书表格能直接分列，
 * 而 Markdown 表格粘过去是一坨竖线。需要原样 Markdown 的话，
 * 复制整条消息比复制单个表格更合适。
 *
 * 用 DOM 取单元格文本而不是从 React 节点里挖：表格里可能有行内代码、
 * 链接、加粗，DOM 的 textContent 能一次性拍平，不用为每种节点写分支。
 */
function TableBlock({ children }: { children: React.ReactNode }) {
  const t = useT();
  const ref = useRef<HTMLTableElement | null>(null);
  const [copied, setCopied] = useState(false);

  const copy = async () => {
    const table = ref.current;
    if (!table) return;
    const rows = Array.from(table.rows).map((row) =>
      Array.from(row.cells)
        .map((cell) => (cell.textContent ?? '').replace(/\s+/g, ' ').trim())
        .join('\t'),
    );
    try {
      await navigator.clipboard.writeText(rows.join('\n'));
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      // 剪贴板不可用时静默失败，不打断阅读
    }
  };

  return (
    <div className="md-table-wrap">
      <button className="table-copy" onClick={() => void copy()} title={t('md.copyTable')}>
        {copied ? <Check size={11} /> : <Copy size={11} />}
        <span>{copied ? t('md.copied') : t('md.copyTable')}</span>
      </button>
      <table ref={ref}>{children}</table>
    </div>
  );
}

/** 图片全屏预览 */

/** HTML 预览：用 sandbox iframe 隔离，避免页面脚本影响应用 */
/**
 * 给预览内容补一个 <base>。
 *
 * 参考 Cherry Studio 的 HtmlPreviewFrame：srcdoc 文档的基准 URL 是 about:srcdoc，
 * 相对路径的图片/字体/样式都会解析失败。补上 <base href="about:srcdoc">
 * 至少能让相对路径按预期解析，而不是悄悄变成 404。
 */
function prepareSrcDoc(html: string): string {
  if (!html.trim()) return '';
  if (/<base[\s>]/i.test(html)) return html;

  const baseTag = '<base href="about:srcdoc">';
  const headMatch = html.match(/<head(?:\s[^>]*)?>/i);
  if (headMatch?.index !== undefined) {
    const at = headMatch.index + headMatch[0].length;
    return html.slice(0, at) + baseTag + html.slice(at);
  }
  const htmlMatch = html.match(/<html(?:\s[^>]*)?>/i);
  if (htmlMatch?.index !== undefined) {
    const at = htmlMatch.index + htmlMatch[0].length;
    return html.slice(0, at) + '<head>' + baseTag + '</head>' + html.slice(at);
  }
  return baseTag + html;
}
export function HtmlPreview({ html, onClose }: { html: string; onClose: () => void }) {
  const t = useT();
  const [showSource, setShowSource] = useState(false);
  const [err, setErr] = useState('');
  const [diskPath, setDiskPath] = useState('');

  // 预览内容落盘再用 asset 协议装进 iframe。
  // 直接 srcDoc 会被主窗口 CSP 的 default-src 'self' 拦掉（空白），
  // 而且父窗口的 script-src 'self' 会挡死预览里的内联脚本 ——
  // 图表之类的 HTML 一律跑不起来。落成文件就是独立文档，有自己的 CSP。
  useEffect(() => {
    let alive = true;
    setErr('');

    // 落盘只服务于「用浏览器打开」这个兜底；内嵌预览直接走 srcDoc。
    // 落盘失败也不影响预览，所以错误只记不弹。
    void api
      .writePreviewHtml(html)
      .then((path) => {
        if (alive) setDiskPath(path);
      })
      .catch(() => undefined);

    return () => {
      alive = false;
    };
  }, [html]);

  return (
    <div className="modal-mask" onClick={onClose} style={{ zIndex: 1500 }}>
      <div
        className="modal"
        style={{ width: '80vw', maxWidth: 1000, height: '76vh', display: 'flex', flexDirection: 'column' }}
        onClick={(e) => e.stopPropagation()}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 10 }}>
          <strong style={{ flex: 1 }}>{t('md.htmlPreview')}</strong>
          <button className="ghost" onClick={() => setShowSource((v) => !v)}>
            {showSource ? <Eye size={13} /> : <Code2 size={13} />}
            <span style={{ marginLeft: 4 }}>{showSource ? t('md.preview') : t('md.source')}</span>
          </button>
          <button
            className="ghost"
            title={t('md.openInBrowser')}
            onClick={() => {
              if (diskPath) void call('open_path_external', { path: diskPath }).catch(() => undefined);
            }}
          >
            <ExternalLink size={13} />
          </button>
          <button className="ghost" onClick={onClose}>
            <X size={13} />
          </button>
        </div>

        {showSource ? (
          <pre
            style={{
              flex: 1,
              overflow: 'auto',
              margin: 0,
              padding: 12,
              background: 'var(--bg)',
              borderRadius: 6,
              fontFamily: 'ui-monospace, monospace',
              fontSize: 12,
            }}
          >
            <code>{html}</code>
          </pre>
        ) : html.trim() ? (
          <>
            {err && (
              <div className="html-preview-warn">
                <CircleAlert size={12} />
                <span>{err}</span>
              </div>
            )}
            <iframe
              title="html-preview"
              // 交互式预览：允许脚本和表单。
              // 不给 allow-same-origin —— 内容拿不到父窗口的 DOM 和 IPC。
              sandbox="allow-scripts allow-forms allow-popups"
              srcDoc={prepareSrcDoc(html)}
              style={{
                flex: 1,
                border: '1px solid var(--border)',
                borderRadius: 6,
                background: '#fff',
              }}
            />
            <div className="html-preview-tip">
              {t('md.sandboxHint')}
            </div>
          </>
        ) : err ? (
          <div className="html-preview-err">
            <span>{t('md.htmlPreviewFailed')}</span>
            <code>{err}</code>
          </div>
        ) : (
          <div className="html-preview-err">
            <span>{t('md.htmlPreviewLoading')}</span>
          </div>
        )}
      </div>
    </div>
  );
}


const VIDEO_RE = /\.(mp4|webm|mov|m4v|ogv)(\?|#|$)/i;

/** 视频占位卡：显示来源，点播放才真正加载 */
function VideoCard({ src, label }: { src: string; label: string }) {
  const t = useT();
  const [playing, setPlaying] = useState(false);

  return (
    <div className="video-card">
      <div className="video-head">
        <Film size={13} style={{ opacity: 0.7 }} />
        <span className="video-label" title={src}>
          {label && label !== src ? label : src.split('/').pop()}
        </span>
        <button
          className="ghost"
          onClick={() => void openUrl(src).catch(() => undefined)}
          title={t('md.openExternal')}
        >
          <ExternalLink size={12} />
        </button>
      </div>
      {playing ? (
        <video className="video-player" src={src} controls autoPlay />
      ) : (
        <button className="video-placeholder" onClick={() => setPlaying(true)}>
          <Play size={26} />
          <span>{t('md.playVideo')}</span>
        </button>
      )}
    </div>
  );
}
