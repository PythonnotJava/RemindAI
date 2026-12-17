//! 文件系统命令：读写、搜索、列举、删除。
//!
//! 所有路径都经过统一的工作区边界校验，防止模型用 `..` 越界。

use serde::Serialize;
use std::path::{Component, Path, PathBuf};

/// 受保护的路径段：即使在工作区内也拒绝写入/删除，避免模型手滑毁掉版本库。
const PROTECTED: &[&str] = &[".git", "node_modules", ".env", ".env.local"];

#[derive(Debug, thiserror::Error)]
pub enum FsError {
    #[error("路径越界：{0} 不在工作区 {1} 内")]
    OutsideRoot(String, String),
    #[error("路径受保护，拒绝操作：{0}")]
    Protected(String),
    #[error("IO 错误：{0}")]
    Io(#[from] std::io::Error),
}

impl Serialize for FsError {
    fn serialize<S: serde::Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        s.serialize_str(&self.to_string())
    }
}

/// 把用户/模型给的相对路径解析成绝对路径，并校验没有逃出工作区。
pub fn resolve(root: &Path, rel: &str) -> Result<PathBuf, FsError> {
    let raw = Path::new(rel);

    // 拒绝显式的父级跳转，不依赖 canonicalize（目标可能不存在）
    for comp in raw.components() {
        if matches!(comp, Component::ParentDir) {
            return Err(FsError::OutsideRoot(rel.to_string(), root.display().to_string()));
        }
    }

    let joined = if raw.is_absolute() {
        raw.to_path_buf()
    } else {
        root.join(raw)
    };

    // 归一化（不触碰磁盘）
    let normalized = normalize(&joined);
    let root_norm = normalize(root);

    if !normalized.starts_with(&root_norm) {
        return Err(FsError::OutsideRoot(
            normalized.display().to_string(),
            root_norm.display().to_string(),
        ));
    }
    Ok(normalized)
}

fn normalize(p: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for comp in p.components() {
        match comp {
            Component::ParentDir => {
                out.pop();
            }
            Component::CurDir => {}
            other => out.push(other.as_os_str()),
        }
    }
    out
}

fn is_protected(path: &Path) -> bool {
    path.components().any(|c| {
        if let Component::Normal(name) = c {
            let s = name.to_string_lossy();
            PROTECTED.iter().any(|p| *p == s)
        } else {
            false
        }
    })
}

#[derive(Serialize)]
pub struct ReadOut {
    pub content: String,
    pub total_lines: usize,
    pub size: u64,
    pub truncated: bool,
}

/// 读文件。支持按行切片，避免一次吐出几十 MB 把上下文撑爆。
pub fn read_file(
    root: &Path,
    rel: &str,
    start_line: Option<usize>,
    end_line: Option<usize>,
) -> Result<ReadOut, FsError> {
    let path = resolve(root, rel)?;
    let meta = std::fs::metadata(&path)?;
    let size = meta.len();

    // 超过 2MB 的文本文件只读前面一部分
    let max_bytes: u64 = 2 * 1024 * 1024;
    let content = if size > max_bytes {
        let bytes = std::fs::read(&path)?;
        let slice = &bytes[..max_bytes as usize];
        String::from_utf8_lossy(slice).to_string()
    } else {
        std::fs::read_to_string(&path)?
    };

    let all_lines: Vec<&str> = content.lines().collect();
    let total_lines = all_lines.len();

    let start = start_line.unwrap_or(1).max(1) - 1;
    let end = end_line.unwrap_or(total_lines).min(total_lines);

    let truncated = size > max_bytes || start > 0 || end < total_lines;
    let body = if start < end && start < total_lines {
        all_lines[start..end].join("\n")
    } else {
        String::new()
    };

    Ok(ReadOut {
        content: body,
        total_lines,
        size,
        truncated,
    })
}

/// 写文件。mode: create | overwrite | append
pub fn write_file(root: &Path, rel: &str, content: &str, mode: &str) -> Result<u64, FsError> {
    let path = resolve(root, rel)?;
    if is_protected(&path) {
        return Err(FsError::Protected(path.display().to_string()));
    }
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }

    match mode {
        "create" => {
            if path.exists() {
                return Err(FsError::Io(std::io::Error::new(
                    std::io::ErrorKind::AlreadyExists,
                    format!("文件已存在：{}", path.display()),
                )));
            }
            std::fs::write(&path, content)?;
        }
        "append" => {
            use std::io::Write;
            let mut f = std::fs::OpenOptions::new()
                .create(true)
                .append(true)
                .open(&path)?;
            f.write_all(content.as_bytes())?;
        }
        _ => {
            std::fs::write(&path, content)?;
        }
    }
    Ok(std::fs::metadata(&path)?.len())
}

pub fn delete_path(root: &Path, rel: &str) -> Result<(), FsError> {
    let path = resolve(root, rel)?;
    if is_protected(&path) {
        return Err(FsError::Protected(path.display().to_string()));
    }
    if path.is_dir() {
        std::fs::remove_dir_all(&path)?;
    } else if path.exists() {
        std::fs::remove_file(&path)?;
    }
    Ok(())
}

#[derive(Serialize)]
pub struct Entry {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
    pub size: u64,
}

pub fn list_dir(root: &Path, rel: &str) -> Result<Vec<Entry>, FsError> {
    let path = resolve(root, rel)?;
    let mut out = Vec::new();
    for entry in std::fs::read_dir(&path)? {
        let entry = entry?;
        let meta = entry.metadata()?;
        let name = entry.file_name().to_string_lossy().to_string();
        // 隐藏目录不展示，避免淹没列表
        if name == ".toolshell" || name == "node_modules" {
            continue;
        }
        out.push(Entry {
            name,
            path: entry.path().to_string_lossy().to_string(),
            is_dir: meta.is_dir(),
            size: meta.len(),
        });
    }
    out.sort_by(|a, b| b.is_dir.cmp(&a.is_dir).then(a.name.cmp(&b.name)));
    Ok(out)
}

#[derive(Serialize)]
pub struct SearchHit {
    pub path: String,
    pub line: usize,
    pub text: String,
}

/// 纯 Rust 的文本搜索（不依赖外部 ripgrep，保证一定能用）。
/// 文件名匹配 + 内容正则，跳过二进制与超大文件。
pub fn search(
    root: &Path,
    pattern: &str,
    glob: Option<&str>,
    max_results: usize,
) -> Result<Vec<SearchHit>, FsError> {
    let re = regex_lite(pattern)?;
    let mut hits = Vec::new();
    walk(root, root, &mut |path| {
        if hits.len() >= max_results {
            return false;
        }
        let name = path.file_name().map(|s| s.to_string_lossy().to_string()).unwrap_or_default();
        if name == ".toolshell" || path.components().any(|c| c.as_os_str() == "node_modules") {
            return true;
        }
        if let Some(g) = glob {
            if !wildcard_match(g, &name) {
                return true;
            }
        }
        let Ok(meta) = path.metadata() else { return true };
        if meta.len() > 1024 * 1024 || !meta.is_file() {
            return true;
        }
        let Ok(text) = std::fs::read_to_string(path) else { return true };
        for (i, line) in text.lines().enumerate() {
            if re(line) {
                hits.push(SearchHit {
                    path: path.strip_prefix(root).unwrap_or(path).to_string_lossy().to_string(),
                    line: i + 1,
                    text: line.chars().take(200).collect(),
                });
                if hits.len() >= max_results {
                    break;
                }
            }
        }
        true
    });
    Ok(hits)
}

/// 极简正则：只支持子串与 `|` 或，避免引入 regex crate 增加编译体积。
fn regex_lite(pattern: &str) -> Result<Box<dyn Fn(&str) -> bool>, FsError> {
    let alts: Vec<String> = pattern.split('|').map(|s| s.to_string()).collect();
    Ok(Box::new(move |line: &str| alts.iter().any(|a| line.contains(a.as_str()))))
}

fn wildcard_match(pattern: &str, name: &str) -> bool {
    if pattern == "*" || pattern.is_empty() {
        return true;
    }
    if let Some(ext) = pattern.strip_prefix("*.") {
        return name.ends_with(&format!(".{ext}"));
    }
    name.contains(pattern)
}

/// 递归遍历，跳过 .git 等噪声目录。回调返回 false 表示提前终止。
fn walk(root: &Path, dir: &Path, f: &mut impl FnMut(&Path) -> bool) -> bool {
    let Ok(entries) = std::fs::read_dir(dir) else { return true };
    for entry in entries.flatten() {
        let path = entry.path();
        let name = entry.file_name().to_string_lossy().to_string();
        if name == ".git" || name == "node_modules" || name == ".toolshell" {
            continue;
        }
        if path.is_dir() {
            if !walk(root, &path, f) {
                return false;
            }
        } else if !f(&path) {
            return false;
        }
    }
    true
}

// fs_ops 的单元测试。
//
// 重点覆盖两类最容易出事的地方：
// 1. 路径越界防护（安全边界，漏一条就是任意文件读写）
// 2. 写入模式与读取切片的语义（错一处就是静默数据损坏）

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn tmp_root(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("remindai_test_{name}_{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    // ── 路径越界防护 ──

    #[test]
    fn resolve_rejects_parent_dir_escape() {
        let root = tmp_root("escape");
        let err = resolve(&root, "../outside.txt").unwrap_err();
        assert!(matches!(err, FsError::OutsideRoot(_, _)));
    }

    #[test]
    fn resolve_rejects_nested_escape() {
        let root = tmp_root("escape2");
        let err = resolve(&root, "a/b/../../../etc/passwd").unwrap_err();
        assert!(matches!(err, FsError::OutsideRoot(_, _)));
    }

    #[test]
    fn resolve_rejects_absolute_outside() {
        let root = tmp_root("escape3");
        let outside = std::env::temp_dir().join("remindai_outside.txt");
        let err = resolve(&root, outside.to_str().unwrap()).unwrap_err();
        assert!(matches!(err, FsError::OutsideRoot(_, _)));
    }

    #[test]
    fn resolve_allows_inside() {
        let root = tmp_root("inside");
        let p = resolve(&root, "sub/file.txt").unwrap();
        assert!(p.starts_with(&root));
    }

    // ── 受保护路径 ──

    #[test]
    fn write_rejects_git_dir() {
        let root = tmp_root("protected");
        let err = write_file(&root, ".git/config", "x", "overwrite").unwrap_err();
        assert!(matches!(err, FsError::Protected(_)));
    }

    #[test]
    fn write_rejects_env() {
        let root = tmp_root("protected2");
        let err = write_file(&root, ".env", "x", "overwrite").unwrap_err();
        assert!(matches!(err, FsError::Protected(_)));
    }

    // ── 写读往返 ──

    #[test]
    fn write_then_read_roundtrip() {
        let root = tmp_root("roundtrip");
        write_file(&root, "a/b.txt", "hello\nworld", "overwrite").unwrap();
        let out = read_file(&root, "a/b.txt", None, None).unwrap();
        assert_eq!(out.content, "hello\nworld");
        assert_eq!(out.total_lines, 2);
    }

    #[test]
    fn create_mode_rejects_existing() {
        let root = tmp_root("create");
        write_file(&root, "f.txt", "a", "create").unwrap();
        assert!(write_file(&root, "f.txt", "b", "create").is_err());
    }

    #[test]
    fn append_mode_adds() {
        let root = tmp_root("append");
        write_file(&root, "f.txt", "a", "create").unwrap();
        write_file(&root, "f.txt", "b", "append").unwrap();
        assert_eq!(read_file(&root, "f.txt", None, None).unwrap().content, "ab");
    }

    #[test]
    fn read_line_slice() {
        let root = tmp_root("slice");
        write_file(&root, "f.txt", "1\n2\n3\n4\n5", "overwrite").unwrap();
        let out = read_file(&root, "f.txt", Some(2), Some(4)).unwrap();
        assert_eq!(out.content, "2\n3\n4");
    }

    // ── 搜索 ──

    #[test]
    fn search_finds_and_filters() {
        let root = tmp_root("search");
        write_file(&root, "a.ts", "const foo = 1", "overwrite").unwrap();
        write_file(&root, "b.md", "foo in md", "overwrite").unwrap();

        let all = search(&root, "foo", None, 50).unwrap();
        assert_eq!(all.len(), 2);

        let only_ts = search(&root, "foo", Some("*.ts"), 50).unwrap();
        assert_eq!(only_ts.len(), 1);
        assert!(only_ts[0].path.ends_with("a.ts"));
    }

    #[test]
    fn search_respects_max_results() {
        let root = tmp_root("maxres");
        let mut body = String::new();
        for i in 0..30 {
            body.push_str(&format!("hit {i}\n"));
        }
        write_file(&root, "many.txt", &body, "overwrite").unwrap();
        let hits = search(&root, "hit", None, 5).unwrap();
        assert_eq!(hits.len(), 5);
    }

    #[test]
    fn search_ors_with_pipe() {
        let root = tmp_root("orpat");
        write_file(&root, "a.txt", "apple\nbanana", "overwrite").unwrap();
        let hits = search(&root, "apple|banana", None, 50).unwrap();
        assert_eq!(hits.len(), 2);
    }

    // ── 目录列举 ──

    #[test]
    fn list_dir_sorts_dirs_first_and_hides_noise() {
        let root = tmp_root("list");
        fs::create_dir_all(root.join("zdir")).unwrap();
        write_file(&root, "afile.txt", "x", "overwrite").unwrap();
        fs::create_dir_all(root.join("node_modules")).unwrap();

        let entries = list_dir(&root, ".").unwrap();
        assert!(entries[0].is_dir, "directories should sort before files");
        assert!(!entries.iter().any(|e| e.name == "node_modules"));
    }
}
