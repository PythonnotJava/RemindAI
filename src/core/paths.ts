/** 路径判断工具：Markdown 渲染本地图片时用得到。 */

/**
 * 是不是本地文件路径。
 *
 * 只认两种：
 * - Windows 盘符：`C:\...` 或 `C:/...`
 * - 类 Unix 绝对路径：`/...`（但排除 `//host` 这种协议相对 URL）
 *
 * 为什么单独拎出来：ReactMarkdown 默认的 URL 清洗会把 `C:` 当成未知协议
 * 整段剥掉，必须靠这个判断把它放行；判断错了图片就是空白。
 */
export function isLocalPath(s: string): boolean {
  if (!s) return false;
  if (/^[a-zA-Z]:[\\/]/.test(s)) return true;
  if (s.startsWith('//')) return false;
  return s.startsWith('/');
}


/**
 * 去掉 Windows 的扩展长度前缀 `\\?\`。
 *
 * Tauri 的工作区路径由 Rust 侧 canonicalize 得来，带 `\\?\C:\...`。
 * 这个前缀喂给 asset 协议会解析失败（图片直接不显示）。
 */
export function stripExtendedPrefix(p: string): string {
  // 真实的扩展前缀是 \\?\，但历史数据/手写路径里可能只剩 \?\，
  // 两种都去掉——留着都会让 asset 协议解析失败
  const m = /^\\{1,2}\?\\/.exec(p);
  if (m) return p.slice(m[0].length);
  return p;
}

/**
 * 把 Markdown 里的图片地址解析成可以直接交给 convertFileSrc 的绝对路径。
 *
 * 为什么需要：模型写字时用的是**工作区相对路径**（`![](chart.png)`），
 * 而 asset 协议只认绝对路径。以前 `isLocalPath('chart.png')` 返回 false，
 * 于是原样塞进 <img>，浏览器按应用自身的 origin 去请求 → 404 → 图片空白。
 *
 * 处理顺序：绝对路径 → file:// 去前缀 → 带协议的（http/data/asset）原样返回
 * → 其余按工作区根目录拼接。
 */
export function resolveLocalImagePath(
  raw: string,
  workspacePath?: string | null,
): string {
  const text = (raw ?? '').trim();
  if (!text) return '';

  // Markdown 里的空格常被编码成 %20，先解回原字符
  let decoded = text;
  try {
    decoded = decodeURI(text);
  } catch {
    decoded = text;
  }

  if (isLocalPath(decoded)) return stripExtendedPrefix(decoded);

  // file:///C:/x/y.png → C:/x/y.png
  if (/^file:\/\//i.test(decoded)) {
    let rest = decoded.replace(/^file:\/\//i, '');
    // 三斜杠形式会留下前导 /，盘符场景要去掉（UNC 共享路径保留）
    if (/^\/[a-zA-Z]:[\\/]/.test(rest)) rest = rest.slice(1);
    return stripExtendedPrefix(rest);
  }

  // 其它带协议的（http:、https:、data:、asset:、blob:）不要动
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(decoded)) return decoded;

  if (!workspacePath) return decoded;

  const base = stripExtendedPrefix(workspacePath).replace(/[\\/]+$/, '');
  const rel = decoded.replace(/^[.\\/]+/, '');
  const sep = base.includes('\\') ? '\\' : '/';
  return `${base}${sep}${rel.split(/[\\/]/).filter(Boolean).join(sep)}`;
}

/**
 * 在工作区里算一个「产物文件」的绝对路径。
 *
 * 语义：
 * - `requested` 不填 → 工作区根目录 + 自动文件名
 * - `requested` 是目录（不带扩展名，或以分隔符结尾）→ 放进该目录，文件名自动生成
 * - `requested` 带扩展名 → 当文件名用
 *
 * 两件必须做的事：
 * 1. **不许写工作区外**。`save_base64_file` / `debug_capture_window` 这些内部命令
 *    不做边界校验，模型给的路径要在这里挡住（`..`、盘符路径、UNC）。
 * 2. **分隔符与 `\\?\` 前缀归一**，否则 verbatim 工作区路径 + `/` 会报 os error 123。
 */
export function outputPathIn(o: {
  workspacePath: string;
  requested?: string;
  /** 自动文件名（不含扩展名） */
  baseName: string;
  ext: string;
}): string {
  const raw = (o.requested ?? '').trim();
  if (/^[A-Za-z]:/.test(raw) || raw.startsWith('\\\\')) {
    throw new Error('保存位置必须是工作区内的相对路径');
  }
  if (raw.split(/[\\/]/).some((seg) => seg === '..')) {
    throw new Error('保存位置不能包含 ..（不允许写到工作区之外）');
  }

  const clean = raw
    .replace(/^[\\/]+/, '')
    .replace(/[\\/]+$/, '')
    .replace(/^\.\//, '');

  // 不带扩展名 → 当目录用
  const isFile = /\.[A-Za-z0-9]{1,5}$/.test(clean);
  if (isFile) return resolveLocalImagePath(clean, o.workspacePath);

  const name = `${o.baseName}.${o.ext}`;
  return resolveLocalImagePath(clean ? `${clean}/${name}` : name, o.workspacePath);
}
