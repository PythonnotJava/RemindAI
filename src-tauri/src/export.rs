//! 对话导出。
//!
//! V1 用 pandoc 做格式转换：先拼 Markdown，再 `pandoc in.md -o out.ext`。
//! V2 沿用同一条链路——pandoc 能覆盖 md/html/docx/pdf 四种目标格式，
//! 自己实现任何一种都不划算。
//!
//! PDF 需要中文字体，走 xelatex + 系统中文字体，否则中文会变成空白方框。

use crate::proc::Quiet;
use serde::Serialize;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

#[derive(Serialize, Clone, Debug)]
pub struct ExportResult {
    pub path: String,
    pub format: String,
    pub bytes: u64,
}

#[derive(Debug, thiserror::Error)]
pub enum ExportError {
    #[error("未找到 pandoc。请在设置里指定 pandoc 路径，或把它加入 PATH。")]
    PandocMissing,
    #[error("写文件失败：{0}")]
    Io(String),
    #[error("pandoc 转换失败：{0}")]
    Pandoc(String),
    #[error("不支持的格式：{0}")]
    UnsupportedFormat(String),
}

impl Serialize for ExportError {
    fn serialize<S: serde::Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        s.serialize_str(&self.to_string())
    }
}

/// 找一个可用的 pandoc：优先用户指定，其次 PATH。
fn locate_pandoc(explicit: Option<&str>) -> Option<PathBuf> {
    if let Some(p) = explicit {
        if !p.trim().is_empty() {
            let pb = PathBuf::from(p);
            if pb.is_file() {
                return Some(pb);
            }
        }
    }
    // 试运行一次 pandoc --version，能跑通就用
    let probe = Command::new("pandoc").quiet()
        .arg("--version")
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
    if matches!(probe, Ok(s) if s.success()) {
        return Some(PathBuf::from("pandoc"));
    }
    None
}

/// 导出。
///
/// `markdown` 是已经拼好的正文；`out_path` 由用户通过系统保存框选定。
pub fn export(
    markdown: &str,
    out_path: &str,
    pandoc_path: Option<&str>,
) -> Result<ExportResult, ExportError> {
    let out = PathBuf::from(out_path);
    let ext = out
        .extension()
        .map(|e| e.to_string_lossy().to_lowercase())
        .unwrap_or_default();

    if ext == "md" || ext == "markdown" {
        // Markdown 不需要 pandoc
        std::fs::write(&out, markdown).map_err(|e| ExportError::Io(e.to_string()))?;
        let bytes = std::fs::metadata(&out).map(|m| m.len()).unwrap_or(0);
        return Ok(ExportResult {
            path: out.to_string_lossy().to_string(),
            format: "markdown".into(),
            bytes,
        });
    }

    if !matches!(ext.as_str(), "html" | "docx" | "pdf") {
        return Err(ExportError::UnsupportedFormat(ext));
    }

    let pandoc = locate_pandoc(pandoc_path).ok_or(ExportError::PandocMissing)?;

    // 中间 Markdown 放临时目录，导出后删掉
    let tmp_dir = std::env::temp_dir();
    let tmp_md = tmp_dir.join(format!(
        "remindai_export_{}.md",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0)
    ));
    std::fs::write(&tmp_md, markdown).map_err(|e| ExportError::Io(e.to_string()))?;

    let mut cmd = Command::new(&pandoc);
    cmd.quiet();
    cmd.arg(&tmp_md).arg("-o").arg(&out);

    match ext.as_str() {
        "html" => {
            // 自包含：把样式内联进去，单独一个文件就能看
            cmd.arg("--standalone").arg("--metadata").arg("title=RemindAI 对话导出");
        }
        "docx" => {
            cmd.arg("--metadata").arg("title=RemindAI 对话导出");
        }
        "pdf" => {
            // 中文字体是必须的，否则 PDF 里中文全是方块
            cmd.arg("--pdf-engine=xelatex")
                .arg("-V")
                .arg("CJKmainfont=Microsoft YaHei")
                .arg("-V")
                .arg("geometry:margin=1in")
                .arg("--metadata")
                .arg("title=RemindAI 对话导出");
        }
        _ => {}
    }

    let output = cmd
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .output()
        .map_err(|e| ExportError::Pandoc(format!("启动 pandoc 失败：{e}")))?;

    let _ = std::fs::remove_file(&tmp_md);

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(ExportError::Pandoc(truncate(stderr.trim(), 600)));
    }

    if !out.exists() {
        return Err(ExportError::Pandoc("pandoc 报告成功但没有产出文件".into()));
    }

    let bytes = std::fs::metadata(&out).map(|m| m.len()).unwrap_or(0);
    Ok(ExportResult {
        path: out.to_string_lossy().to_string(),
        format: ext,
        bytes,
    })
}

fn truncate(s: &str, n: usize) -> String {
    let chars: Vec<char> = s.chars().collect();
    if chars.len() <= n {
        s.to_string()
    } else {
        chars[..n].iter().collect::<String>() + "…"
    }
}

/// 探测 pandoc 是否可用，供设置页展示状态
/// 确保输出目录存在（用户可能选了还不存在的深层路径）
pub fn ensure_parent(out_path: &str) -> Result<(), ExportError> {
    if let Some(parent) = Path::new(out_path).parent() {
        if !parent.as_os_str().is_empty() && !parent.exists() {
            std::fs::create_dir_all(parent).map_err(|e| ExportError::Io(e.to_string()))?;
        }
    }
    Ok(())
}
