//! Office 与文本抽取的 Tauri 命令。

use crate::commands_memory::{err, ok, Env};
use crate::office::{self, ExcelReadOut, ExcelWriteOut, SheetData, WordReadOut, WordWriteOut};

#[tauri::command]
pub fn office_word_read(path: String, pandoc_path: Option<String>) -> Env<WordReadOut> {
    match office::read_word(&path, pandoc_path.as_deref()) {
        Ok(v) => ok(v),
        Err(e) => err(e.to_string()),
    }
}

#[tauri::command]
pub fn office_word_write(
    markdown: String,
    out_path: String,
    pandoc_path: Option<String>,
) -> Env<WordWriteOut> {
    match office::write_word(&markdown, &out_path, pandoc_path.as_deref()) {
        Ok(v) => ok(v),
        Err(e) => err(e.to_string()),
    }
}

#[tauri::command]
pub fn office_excel_read(
    path: String,
    max_rows: Option<usize>,
    max_cols: Option<usize>,
) -> Env<ExcelReadOut> {
    match office::read_excel(&path, max_rows, max_cols) {
        Ok(v) => ok(v),
        Err(e) => err(e.to_string()),
    }
}

#[tauri::command]
pub fn office_excel_write(sheets: Vec<SheetData>, out_path: String) -> Env<ExcelWriteOut> {
    match office::write_excel(&sheets, &out_path) {
        Ok(v) => ok(v),
        Err(e) => err(e.to_string()),
    }
}

/// 纯文本抽取：知识库导入多格式文档时用这个。
#[tauri::command]
pub fn extract_document_text(path: String, pandoc_path: Option<String>) -> Env<String> {
    match office::extract_text(&path, pandoc_path.as_deref()) {
        Ok(v) => ok(v),
        Err(e) => err(e.to_string()),
    }
}
