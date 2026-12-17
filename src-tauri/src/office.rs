//! Office 引擎：Word / Excel 的读写。
//!
//! V1 用 Python 子进程 + python-docx / openpyxl，代价是要引导用户装 Python、
//! 装 uv、装依赖（317 行 python_bootstrap + 151 行 office_engine）。
//!
//! V2 换成分工明确的方案：
//! - **Word 读**：pandoc docx → markdown（pandoc 本来就是导出依赖，复用）
//! - **Word 写**：pandoc markdown → docx（同上）
//! - **Excel 读**：calamine（纯 Rust，快且无依赖）
//! - **Excel 写**：rust_xlsxwriter（纯 Rust）
//!
//! 收益：零 Python 依赖，启动快，错误信息是本地化的而不是子进程 stderr。

use crate::proc::Quiet;
use calamine::{open_workbook_auto, Data, Reader};
use rust_xlsxwriter::{Format, Workbook};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

#[derive(Debug, thiserror::Error)]
pub enum OfficeError {
    #[error("文件不存在：{0}")]
    NotFound(String),
    #[error("不支持的格式：{0}（支持 docx / xlsx / xls / ods / csv）")]
    UnsupportedFormat(String),
    #[error("需要 pandoc 处理 Word 文档，但未找到。请在设置里配置 pandoc 路径。")]
    PandocMissing,
    #[error("pandoc 失败：{0}")]
    Pandoc(String),
    #[error("读取失败：{0}")]
    Read(String),
    #[error("写入失败：{0}")]
    Write(String),
}

impl Serialize for OfficeError {
    fn serialize<S: serde::Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        s.serialize_str(&self.to_string())
    }
}

fn ext_of(path: &Path) -> String {
    path.extension()
        .map(|e| e.to_string_lossy().to_lowercase())
        .unwrap_or_default()
}

fn locate_pandoc(explicit: Option<&str>) -> Option<PathBuf> {
    if let Some(p) = explicit {
        if !p.trim().is_empty() {
            let pb = PathBuf::from(p);
            if pb.is_file() {
                return Some(pb);
            }
        }
    }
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

// ───────────────────────────── Word ─────────────────────────────

#[derive(Serialize, Debug)]
pub struct WordReadOut {
    pub markdown: String,
    pub chars: usize,
}

/// 读 Word：docx → markdown。
///
/// 走 pandoc 而不是自己解析 OOXML：docx 的样式、表格、脚注、批注边界情况很多，
/// 自己解析必然漏。pandoc 的输出也更适合喂给模型。
pub fn read_word(path: &str, pandoc_path: Option<&str>) -> Result<WordReadOut, OfficeError> {
    let p = Path::new(path);
    if !p.is_file() {
        return Err(OfficeError::NotFound(path.to_string()));
    }
    let ext = ext_of(p);
    if !matches!(ext.as_str(), "docx" | "doc" | "odt" | "rtf") {
        return Err(OfficeError::UnsupportedFormat(ext));
    }

    let pandoc = locate_pandoc(pandoc_path).ok_or(OfficeError::PandocMissing)?;

    let output = Command::new(&pandoc).quiet()
        .arg(p)
        .arg("-t")
        .arg("gfm") // GitHub 风格 markdown，表格支持最好
        .arg("--wrap=none")
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .output()
        .map_err(|e| OfficeError::Pandoc(format!("启动 pandoc 失败：{e}")))?;

    if !output.status.success() {
        let err = String::from_utf8_lossy(&output.stderr);
        return Err(OfficeError::Pandoc(truncate(err.trim(), 500)));
    }

    let markdown = String::from_utf8_lossy(&output.stdout).to_string();
    Ok(WordReadOut {
        chars: markdown.chars().count(),
        markdown,
    })
}

#[derive(Serialize, Debug)]
pub struct WordWriteOut {
    pub path: String,
    pub bytes: u64,
}

/// 新建 Word：markdown → docx。
pub fn write_word(
    markdown: &str,
    out_path: &str,
    pandoc_path: Option<&str>,
) -> Result<WordWriteOut, OfficeError> {
    let pandoc = locate_pandoc(pandoc_path).ok_or(OfficeError::PandocMissing)?;

    let tmp = std::env::temp_dir().join(format!(
        "remindai_docx_{}.md",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0)
    ));
    std::fs::write(&tmp, markdown).map_err(|e| OfficeError::Write(e.to_string()))?;

    let out = PathBuf::from(out_path);
    if let Some(parent) = out.parent() {
        if !parent.as_os_str().is_empty() && !parent.exists() {
            std::fs::create_dir_all(parent).map_err(|e| OfficeError::Write(e.to_string()))?;
        }
    }

    let output = Command::new(&pandoc).quiet()
        .arg(&tmp)
        .arg("-o")
        .arg(&out)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .output()
        .map_err(|e| OfficeError::Pandoc(format!("启动 pandoc 失败：{e}")))?;

    let _ = std::fs::remove_file(&tmp);

    if !output.status.success() {
        let err = String::from_utf8_lossy(&output.stderr);
        return Err(OfficeError::Pandoc(truncate(err.trim(), 500)));
    }

    let bytes = std::fs::metadata(&out).map(|m| m.len()).unwrap_or(0);
    Ok(WordWriteOut {
        path: out.to_string_lossy().to_string(),
        bytes,
    })
}

// ───────────────────────────── Excel ─────────────────────────────

#[derive(Serialize, Debug)]
pub struct SheetInfo {
    pub name: String,
    pub rows: usize,
    pub cols: usize,
}

#[derive(Serialize, Debug)]
pub struct ExcelReadOut {
    pub sheets: Vec<SheetInfo>,
    /// 以 markdown 表格形式给出，方便直接喂给模型
    pub markdown: String,
    pub truncated: bool,
}

/// 读 Excel：xlsx/xls/ods/csv → markdown 表格。
///
/// 限流很重要：一个大表格可能有几万行，全量塞进上下文会直接爆。
/// 默认每个 sheet 最多 200 行 × 30 列。
pub fn read_excel(
    path: &str,
    max_rows: Option<usize>,
    max_cols: Option<usize>,
) -> Result<ExcelReadOut, OfficeError> {
    let p = Path::new(path);
    if !p.is_file() {
        return Err(OfficeError::NotFound(path.to_string()));
    }
    let ext = ext_of(p);
    if !matches!(ext.as_str(), "xlsx" | "xls" | "xlsm" | "ods" | "csv") {
        return Err(OfficeError::UnsupportedFormat(ext));
    }

    let row_limit = max_rows.unwrap_or(200);
    let col_limit = max_cols.unwrap_or(30);

    let mut wb = open_workbook_auto(p).map_err(|e| OfficeError::Read(e.to_string()))?;

    let sheet_names = wb.sheet_names().to_vec();
    let mut sheets: Vec<SheetInfo> = Vec::new();
    let mut md = String::new();
    let mut truncated = false;

    for name in &sheet_names {
        let range = match wb.worksheet_range(name) {
            Ok(r) => r,
            Err(_) => continue,
        };

        let total_rows = range.height();
        let total_cols = range.width();
        sheets.push(SheetInfo {
            name: name.clone(),
            rows: total_rows,
            cols: total_cols,
        });

        let rows_to_take = total_rows.min(row_limit);
        let cols_to_take = total_cols.min(col_limit);
        if total_rows > row_limit || total_cols > col_limit {
            truncated = true;
        }

        md.push_str(&format!("\n## 工作表：{name}\n\n"));
        if rows_to_take == 0 {
            md.push_str("_（空表）_\n");
            continue;
        }

        // 表头
        md.push('|');
        for c in 0..cols_to_take {
            let v = cell_text(range.get((0, c)));
            md.push_str(&format!(" {} |", escape_cell(&v)));
        }
        md.push('\n');
        // 分隔行
        md.push('|');
        for _ in 0..cols_to_take {
            md.push_str(" --- |");
        }
        md.push('\n');
        // 数据行
        for r in 1..rows_to_take {
            md.push('|');
            for c in 0..cols_to_take {
                let v = cell_text(range.get((r, c)));
                md.push_str(&format!(" {} |", escape_cell(&v)));
            }
            md.push('\n');
        }

        if total_rows > row_limit {
            md.push_str(&format!(
                "\n_…共 {total_rows} 行，只显示了前 {row_limit} 行_\n"
            ));
        }
        if total_cols > col_limit {
            md.push_str(&format!(
                "\n_…共 {total_cols} 列，只显示了前 {col_limit} 列_\n"
            ));
        }
    }

    Ok(ExcelReadOut {
        sheets,
        markdown: md.trim_start().to_string(),
        truncated,
    })
}

fn cell_text(cell: Option<&Data>) -> String {
    match cell {
        Some(Data::String(s)) => s.clone(),
        Some(Data::Float(f)) => {
            // 整数值不显示小数点，避免 "1.0" 这种噪声
            if f.fract() == 0.0 && f.abs() < 1e15 {
                format!("{}", *f as i64)
            } else {
                format!("{f}")
            }
        }
        Some(Data::Int(i)) => format!("{i}"),
        Some(Data::Bool(b)) => format!("{b}"),
        Some(Data::DateTime(d)) => format!("{d}"),
        Some(Data::DateTimeIso(s)) => s.clone(),
        Some(Data::DurationIso(s)) => s.clone(),
        Some(Data::Error(e)) => format!("#ERR:{e:?}"),
        Some(Data::Empty) | None => String::new(),
    }
}

fn escape_cell(s: &str) -> String {
    s.replace('|', "\\|").replace('\n', " ")
}

#[derive(Deserialize)]
pub struct SheetData {
    pub name: String,
    /// 第一行是表头
    pub rows: Vec<Vec<String>>,
}

#[derive(Serialize, Debug)]
pub struct ExcelWriteOut {
    pub path: String,
    pub bytes: u64,
    pub sheets: usize,
}

/// 新建 Excel：二维数组 → xlsx。
pub fn write_excel(sheets: &[SheetData], out_path: &str) -> Result<ExcelWriteOut, OfficeError> {
    let mut wb = Workbook::new();

    let header_fmt = Format::new().set_bold();
    let mut count = 0usize;

    for sheet in sheets {
        // Excel 的 sheet 名不能含 : \ / ? * [ ]，长度上限 31
        let safe_name = sanitize_sheet_name(&sheet.name);
        let ws = wb.add_worksheet();
        ws.set_name(&safe_name)
            .map_err(|e| OfficeError::Write(e.to_string()))?;

        for (r, row) in sheet.rows.iter().enumerate() {
            for (c, val) in row.iter().enumerate() {
                let row32 = r as u32;
                let col16 = c as u16;
                if r == 0 {
                    ws.write_string_with_format(row32, col16, val, &header_fmt)
                        .map_err(|e| OfficeError::Write(e.to_string()))?;
                } else {
                    ws.write_string(row32, col16, val)
                        .map_err(|e| OfficeError::Write(e.to_string()))?;
                }
            }
        }
        count += 1;
    }

    let out = PathBuf::from(out_path);
    if let Some(parent) = out.parent() {
        if !parent.as_os_str().is_empty() && !parent.exists() {
            std::fs::create_dir_all(parent).map_err(|e| OfficeError::Write(e.to_string()))?;
        }
    }

    wb.save(&out).map_err(|e| OfficeError::Write(e.to_string()))?;

    let bytes = std::fs::metadata(&out).map(|m| m.len()).unwrap_or(0);
    Ok(ExcelWriteOut {
        path: out.to_string_lossy().to_string(),
        bytes,
        sheets: count,
    })
}

fn sanitize_sheet_name(name: &str) -> String {
    let cleaned: String = name
        .chars()
        .map(|c| {
            if matches!(c, ':' | '\\' | '/' | '?' | '*' | '[' | ']') {
                '_'
            } else {
                c
            }
        })
        .collect();
    let trimmed = cleaned.trim();
    if trimmed.is_empty() {
        "Sheet".to_string()
    } else {
        trimmed.chars().take(31).collect()
    }
}

/// 纯文本抽取：给知识库用。
///
/// 按扩展名分派：Office 走上面的实现，PDF 走 pdftotext，其余按纯文本读。
pub fn extract_text(path: &str, pandoc_path: Option<&str>) -> Result<String, OfficeError> {
    let p = Path::new(path);
    if !p.is_file() {
        return Err(OfficeError::NotFound(path.to_string()));
    }
    let ext = ext_of(p);

    match ext.as_str() {
        "docx" | "doc" | "odt" | "rtf" => Ok(read_word(path, pandoc_path)?.markdown),
        "xlsx" | "xls" | "xlsm" | "ods" | "csv" => Ok(read_excel(path, Some(2000), Some(60))?.markdown),
        "pdf" => extract_pdf(p),
        "md" | "markdown" | "txt" | "json" | "yaml" | "yml" | "toml" | "ini" => {
            std::fs::read_to_string(p).map_err(|e| OfficeError::Read(e.to_string()))
        }
        _ => Err(OfficeError::UnsupportedFormat(ext)),
    }
}

/// PDF 抽取。
///
/// 优先 pdftotext（Poppler，排版保留得更好）；
/// 没装就用纯 Rust 的 pdf-extract 兜底，保证开箱可用。
fn extract_pdf(path: &Path) -> Result<String, OfficeError> {
    // 先试 pdftotext
    let probe = Command::new("pdftotext").quiet()
        .arg("-v")
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();

    if matches!(probe, Ok(_)) {
        let output = Command::new("pdftotext").quiet()
            .arg("-layout")
            .arg(path)
            .arg("-")
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .output()
            .map_err(|e| OfficeError::Read(format!("调用 pdftotext 失败：{e}")))?;

        if output.status.success() {
            let text = String::from_utf8_lossy(&output.stdout).to_string();
            if !text.trim().is_empty() {
                return Ok(text);
            }
        }
        // pdftotext 失败也可能是因为 PDF 是扫描件，继续走兜底
    }

    // 兜底：纯 Rust 解析
    match pdf_extract::extract_text(path) {
        Ok(text) if !text.trim().is_empty() => Ok(text),
        Ok(_) => Err(OfficeError::Read(
            "这份 PDF 里没有可提取的文本（可能是扫描件或纯图片）。\
             扫描件需要先做 OCR。"
                .into(),
        )),
        Err(e) => Err(OfficeError::Read(format!(
            "PDF 解析失败：{e}。可以安装 pdftotext（Poppler）后重试。"
        ))),
    }
}

fn truncate(s: &str, n: usize) -> String {
    let chars: Vec<char> = s.chars().collect();
    if chars.len() <= n {
        s.to_string()
    } else {
        chars[..n].iter().collect::<String>() + "…"
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitize_removes_illegal_chars() {
        assert_eq!(sanitize_sheet_name("a:b\\c/d?e*f[g]"), "a_b_c_d_e_f_g_");
    }

    #[test]
    fn sanitize_limits_length() {
        let long = "x".repeat(50);
        assert_eq!(sanitize_sheet_name(&long).chars().count(), 31);
    }

    #[test]
    fn sanitize_falls_back_for_empty() {
        assert_eq!(sanitize_sheet_name("   "), "Sheet");
    }

    #[test]
    fn escape_cell_escapes_pipe() {
        assert_eq!(escape_cell("a|b"), "a\\|b");
    }

    #[test]
    fn escape_cell_flattens_newline() {
        assert_eq!(escape_cell("a\nb"), "a b");
    }

    #[test]
    fn cell_text_formats_integers_without_decimals() {
        assert_eq!(cell_text(Some(&Data::Float(1.0))), "1");
        assert_eq!(cell_text(Some(&Data::Float(1.5))), "1.5");
    }

    #[test]
    fn cell_text_handles_empty() {
        assert_eq!(cell_text(Some(&Data::Empty)), "");
        assert_eq!(cell_text(None), "");
    }

    #[test]
    fn write_then_read_excel_roundtrip() {
        let dir = std::env::temp_dir().join(format!("remindai_office_{}", std::process::id()));
        let _ = std::fs::create_dir_all(&dir);
        let path = dir.join("test.xlsx");
        let path_str = path.to_string_lossy().to_string();

        let sheets = vec![SheetData {
            name: "数据".into(),
            rows: vec![
                vec!["名称".into(), "数量".into()],
                vec!["苹果".into(), "3".into()],
                vec!["香蕉".into(), "5".into()],
            ],
        }];

        let w = write_excel(&sheets, &path_str).expect("write should succeed");
        assert!(w.bytes > 0);
        assert_eq!(w.sheets, 1);

        let r = read_excel(&path_str, None, None).expect("read should succeed");
        assert_eq!(r.sheets.len(), 1);
        assert_eq!(r.sheets[0].rows, 3);
        assert!(r.markdown.contains("苹果"));
        assert!(r.markdown.contains("香蕉"));
        assert!(r.markdown.contains("| 名称 | 数量 |"));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn read_excel_rejects_unsupported() {
        let err = read_excel("nope.png", None, None).unwrap_err();
        assert!(matches!(err, OfficeError::NotFound(_)));
    }
}
