import io

# ── 1. Rust：自定义协议 rpreview ──
p = 'src-tauri/src/lib.rs'
s = io.open(p, encoding='utf-8').read()

if 'rpreview' not in s:
    # 找 builder 链，注册协议
    old_b = "        .invoke_handler(tauri::generate_handler!["
    new_b = """        // 预览用的自定义协议。
        //
        // 为什么不用 asset:// ：asset 的响应带了拒绝被内嵌的头，
        // iframe 加载它只会得到一个 🚫（frame-src 放宽到 * 也没用，
        // 说明拦截来自响应而不是父窗口 CSP）。
        // 自定义协议由我们自己造响应头，可以放行内嵌。
        .register_uri_scheme_protocol("rpreview", |ctx, request| {
            use tauri::Manager;
            let path = request.uri().path().trim_start_matches('/');
            let name = path.rsplit('/').next().unwrap_or("");

            // 只允许读 preview 目录下的 preview-*.html，防目录穿越
            let ok_name = name.starts_with("preview-") && name.ends_with(".html")
                && !name.contains("..");

            if !ok_name {
                return tauri::http::Response::builder()
                    .status(404)
                    .header("Content-Type", "text/plain; charset=utf-8")
                    .body(b"not found".to_vec())
                    .unwrap();
            }

            let root = ctx
                .app_handle()
                .state::<AppState>()
                .root
                .lock()
                .map(|g| g.clone())
                .unwrap_or_default();
            let file = root.join("preview").join(name);

            match std::fs::read(&file) {
                Ok(bytes) => tauri::http::Response::builder()
                    .status(200)
                    .header("Content-Type", "text/html; charset=utf-8")
                    .header("Cache-Control", "no-store")
                    .body(bytes)
                    .unwrap(),
                Err(_) => tauri::http::Response::builder()
                    .status(404)
                    .header("Content-Type", "text/plain; charset=utf-8")
                    .body(b"missing".to_vec())
                    .unwrap(),
            }
        })
        .invoke_handler(tauri::generate_handler!["""
    assert old_b in s, 'builder anchor missing'
    s = s.replace(old_b, new_b, 1)
    io.open(p, 'w', encoding='utf-8', newline='\n').write(s)
    print('rust: rpreview 协议')

# ── 2. CSP 放行 rpreview ──
p2 = 'src-tauri/tauri.conf.json'
j = io.open(p2, encoding='utf-8').read()
if 'rpreview' not in j:
    j = j.replace(
        "frame-src *;",
        "frame-src * http://rpreview.localhost rpreview:;",
        1,
    )
    io.open(p2, 'w', encoding='utf-8', newline='\n').write(j)
    print('csp: rpreview')

# ── 3. 前端：用 rpreview 地址 + 浏览器打开兜底 ──
p3 = 'src/ui/components/Markdown.tsx'
m = io.open(p3, encoding='utf-8').read()

old_e = """        const path = await api.writePreviewHtml(html);"""
new_e = """        const path = await api.writePreviewHtml(html);
        const name = path.split(/[\\\\/]/).pop() ?? '';"""
assert old_e in m, 'path anchor missing'
m = m.replace(old_e, new_e, 1)

old_s = """        if (alive) setSrc(convertFileSrc(path));"""
new_s = """        // Windows 上自定义协议映射为 http://rpreview.localhost
        if (alive) setSrc(`http://rpreview.localhost/${encodeURIComponent(name)}`);"""
assert old_s in m, 'setSrc anchor missing'
m = m.replace(old_s, new_s, 1)

# 记住磁盘路径，用于「在浏览器打开」
old_st = "  const [err, setErr] = useState('');"
new_st = ("  const [err, setErr] = useState('');\n"
          "  const [diskPath, setDiskPath] = useState('');")
assert old_st in m
m = m.replace(old_st, new_st, 1)

m = m.replace(
    "        const name = path.split(/[\\\\/]/).pop() ?? '';",
    "        const name = path.split(/[\\\\/]/).pop() ?? '';\n        if (alive) setDiskPath(path);",
    1,
)

# 头部加「浏览器打开」按钮
old_hdr = """          <button className="ghost" onClick={onClose}>
            <X size={13} />
          </button>"""
new_hdr = """          <button
            className="ghost"
            title={t('md.openInBrowser')}
            onClick={() => {
              // 内嵌 frame 万一还是被拦，浏览器这条路一定通
              if (diskPath) void api.revealPath?.(diskPath);
            }}
          >
            <ExternalLink size={13} />
          </button>
          <button className="ghost" onClick={onClose}>
            <X size={13} />
          </button>"""
if old_hdr in m:
    m = m.replace(old_hdr, new_hdr, 1)
    if 'ExternalLink' not in m.split('export function HtmlPreview')[0]:
        import re
        mm = re.search(r"import \{([^}]*)\} from 'lucide-react';", m)
        if mm:
            m = m.replace(
                mm.group(0),
                "import {%s, ExternalLink } from 'lucide-react';" % mm.group(1).rstrip().rstrip(','),
                1,
            )

io.open(p3, 'w', encoding='utf-8', newline='\n').write(m)
print('frontend: rpreview + 浏览器打开')

# ── 4. i18n ──
p4 = 'src/core/i18n.ts'
i = io.open(p4, encoding='utf-8').read()
if "'md.openInBrowser'" not in i:
    a = "  'md.previewHtmlHtml':"
    if a not in i:
        a = "  'md.previewHtml':"
    i = i.replace(a, "  'md.openInBrowser': { zh: '在资源管理器中显示', en: 'Reveal file' },\n" + a, 1)
    io.open(p4, 'w', encoding='utf-8', newline='\n').write(i)
    print('i18n ok')
