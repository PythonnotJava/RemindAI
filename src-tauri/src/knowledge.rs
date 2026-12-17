//! 知识库：文档切块、索引、检索。
//!
//! 与 V1 的差异：
//! - V1 用 Qdrant collection 存向量；V2 直接存 SQLite BLOB，检索在内存算余弦
//! - V1 的切块是固定 900 字符 + 120 重叠；这里沿用同一策略（对中文效果不错）

use crate::db::{blob_to_vec, cosine, vec_to_blob, Db, DbError};
use serde::{Deserialize, Serialize};
use rusqlite::params;

/// 切块参数：900 字符一块，相邻块重叠 120 字符。
/// 900 是经验值——再大召回粒度变粗，再小语义碎片化。
pub const CHUNK_SIZE: usize = 900;
pub const CHUNK_OVERLAP: usize = 120;

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct KnowledgeBase {
    pub id: String,
    pub name: String,
    pub description: String,
    pub embed_model: String,
    pub embed_dim: i64,
    pub created_at: String,
    /// 文档数量（列表展示用，不存库）
    #[serde(default)]
    pub document_count: i64,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct KbDocument {
    pub id: String,
    pub kb_id: String,
    pub filename: String,
    pub source_path: String,
    pub chunk_count: i64,
    pub char_count: i64,
    pub status: String,
    pub error: String,
    pub imported_at: String,
}

#[derive(Serialize, Clone, Debug)]
pub struct KbHit {
    pub text: String,
    pub filename: String,
    pub document_id: String,
    pub chunk_index: i64,
    pub score: f32,
}

impl Db {
    // ── 知识库 CRUD ──

    pub fn create_kb(&self, kb: &KnowledgeBase) -> Result<(), DbError> {
        let conn = self.lock_pub()?;
        conn.execute(
            "INSERT INTO knowledge_bases (id, name, description, embed_model, embed_dim, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![kb.id, kb.name, kb.description, kb.embed_model, kb.embed_dim, kb.created_at],
        )?;
        Ok(())
    }

    pub fn list_kbs(&self) -> Result<Vec<KnowledgeBase>, DbError> {
        let conn = self.lock_pub()?;
        let mut stmt = conn.prepare(
            "SELECT k.id, k.name, k.description, k.embed_model, k.embed_dim, k.created_at,
                    (SELECT COUNT(*) FROM kb_documents d WHERE d.kb_id = k.id)
             FROM knowledge_bases k ORDER BY k.created_at DESC",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok(KnowledgeBase {
                id: r.get(0)?,
                name: r.get(1)?,
                description: r.get(2)?,
                embed_model: r.get(3)?,
                embed_dim: r.get(4)?,
                created_at: r.get(5)?,
                document_count: r.get(6)?,
            })
        })?;
        Ok(rows.collect::<Result<Vec<_>, _>>()?)
    }

    pub fn delete_kb(&self, id: &str) -> Result<(), DbError> {
        let conn = self.lock_pub()?;
        conn.execute("DELETE FROM kb_chunks WHERE kb_id = ?1", [id])?;
        conn.execute("DELETE FROM kb_documents WHERE kb_id = ?1", [id])?;
        conn.execute("DELETE FROM knowledge_bases WHERE id = ?1", [id])?;
        Ok(())
    }

    /// 改名 / 改描述
    pub fn update_kb(&self, id: &str, name: &str, description: &str) -> Result<(), DbError> {
        let conn = self.lock_pub()?;
        conn.execute(
            "UPDATE knowledge_bases SET name = ?2, description = ?3 WHERE id = ?1",
            params![id, name, description],
        )?;
        Ok(())
    }

    // ── 文档 ──

    /// 记一条失败文档，便于之后重试。
    ///
    /// 不直接丢掉失败信息：目录导入时可能几百个文件，中途断了，
    /// 用户需要知道「哪几个没进去」并且能重试。
    pub fn add_failed_document(
        &self,
        kb_id: &str,
        filename: &str,
        source_path: &str,
        error: &str,
    ) -> Result<(), DbError> {
        let conn = self.lock_pub()?;
        let id = format!("doc_{}", crate::knowledge::now_id());
        conn.execute(
            "INSERT INTO kb_documents
               (id, kb_id, filename, source_path, chunk_count, char_count, status, error, imported_at)
             VALUES (?1,?2,?3,?4,0,0,'failed',?5,?6)",
            params![id, kb_id, filename, source_path, error, crate::knowledge::now_iso()],
        )?;
        Ok(())
    }

    pub fn set_document_status(
        &self,
        id: &str,
        status: &str,
        chunk_count: Option<i64>,
        error: Option<&str>,
    ) -> Result<(), DbError> {
        let conn = self.lock_pub()?;
        match (chunk_count, error) {
            (Some(n), Some(e)) => conn.execute(
                "UPDATE kb_documents SET status=?1, chunk_count=?2, error=?3 WHERE id=?4",
                params![status, n, e, id],
            )?,
            (Some(n), None) => conn.execute(
                "UPDATE kb_documents SET status=?1, chunk_count=?2, error='' WHERE id=?3",
                params![status, n, id],
            )?,
            (None, Some(e)) => conn.execute(
                "UPDATE kb_documents SET status=?1, error=?2 WHERE id=?3",
                params![status, e, id],
            )?,
            (None, None) => conn.execute(
                "UPDATE kb_documents SET status=?1 WHERE id=?2",
                params![status, id],
            )?,
        };
        Ok(())
    }

    pub fn add_kb_document(&self, d: &KbDocument) -> Result<(), DbError> {
        let conn = self.lock_pub()?;
        conn.execute(
            "INSERT INTO kb_documents
               (id, kb_id, filename, source_path, chunk_count, char_count, status, error, imported_at)
             VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9)",
            params![
                d.id, d.kb_id, d.filename, d.source_path, d.chunk_count,
                d.char_count, d.status, d.error, d.imported_at
            ],
        )?;
        Ok(())
    }

    pub fn list_kb_documents(&self, kb_id: &str) -> Result<Vec<KbDocument>, DbError> {
        let conn = self.lock_pub()?;
        let mut stmt = conn.prepare(
            "SELECT id, kb_id, filename, source_path, chunk_count, char_count,
                    status, error, imported_at
             FROM kb_documents WHERE kb_id = ?1 ORDER BY imported_at DESC",
        )?;
        let rows = stmt.query_map([kb_id], |r| {
            Ok(KbDocument {
                id: r.get(0)?,
                kb_id: r.get(1)?,
                filename: r.get(2)?,
                source_path: r.get(3)?,
                chunk_count: r.get(4)?,
                char_count: r.get(5)?,
                status: r.get(6)?,
                error: r.get(7)?,
                imported_at: r.get(8)?,
            })
        })?;
        Ok(rows.collect::<Result<Vec<_>, _>>()?)
    }

    pub fn delete_kb_document(&self, id: &str) -> Result<(), DbError> {
        let conn = self.lock_pub()?;
        conn.execute("DELETE FROM kb_chunks WHERE document_id = ?1", [id])?;
        conn.execute("DELETE FROM kb_documents WHERE id = ?1", [id])?;
        Ok(())
    }

    // ── 切块写入与检索 ──

    pub fn add_kb_chunk(
        &self,
        kb_id: &str,
        document_id: &str,
        filename: &str,
        chunk_index: i64,
        text: &str,
        embedding: Option<&[f32]>,
        created_at: &str,
    ) -> Result<(), DbError> {
        let conn = self.lock_pub()?;
        let blob = embedding.map(vec_to_blob);
        conn.execute(
            "INSERT INTO kb_chunks
               (kb_id, document_id, filename, chunk_index, text, embedding, created_at)
             VALUES (?1,?2,?3,?4,?5,?6,?7)",
            params![kb_id, document_id, filename, chunk_index, text, blob, created_at],
        )?;
        Ok(())
    }

    pub fn search_kb(
        &self,
        kb_id: &str,
        query: &[f32],
        top_k: usize,
        threshold: f32,
    ) -> Result<Vec<KbHit>, DbError> {
        let conn = self.lock_pub()?;
        let mut stmt = conn.prepare(
            "SELECT text, filename, document_id, chunk_index, embedding
             FROM kb_chunks WHERE kb_id = ?1 AND embedding IS NOT NULL",
        )?;
        let rows = stmt.query_map([kb_id], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, i64>(3)?,
                r.get::<_, Option<Vec<u8>>>(4)?,
            ))
        })?;

        let mut hits: Vec<KbHit> = Vec::new();
        for row in rows {
            let (text, filename, document_id, chunk_index, blob) = row?;
            let Some(blob) = blob else { continue };
            let v = blob_to_vec(&blob);
            let score = cosine(query, &v);
            if score >= threshold {
                hits.push(KbHit {
                    text,
                    filename,
                    document_id,
                    chunk_index,
                    score,
                });
            }
        }
        hits.sort_by(|a, b| b.score.partial_cmp(&a.score).unwrap_or(std::cmp::Ordering::Equal));
        hits.truncate(top_k);
        Ok(hits)
    }
}

/// 把长文本切成带重叠的块。
///
/// 策略（沿用 V1）：先按空行分段，尽量在段落边界切；
/// 单段仍超长时按句末标点二次切；还不行就硬切。
/// 最后给每块加上前一块的尾部作为重叠，保证跨块语义不断裂。
pub fn chunk_text(text: &str, size: usize, overlap: usize) -> Vec<String> {
    let chars: Vec<char> = text.chars().collect();
    if chars.is_empty() {
        return Vec::new();
    }
    if chars.len() <= size {
        return vec![text.to_string()];
    }

    let mut chunks: Vec<String> = Vec::new();
    let mut start = 0usize;
    // 防御：overlap 不小于 size 时会让 start 不前进，导致死循环
    let safe_overlap = overlap.min(size.saturating_sub(1));

    while start < chars.len() {
        let end = (start + size).min(chars.len());
        let slice: String = chars[start..end].iter().collect();

        // 不是最后一块时，尽量往回找一个自然的断点
        let mut chunk = slice;
        if end < chars.len() {
            if let Some(cut_chars) = find_break(&chunk, size) {
                chunk = chunk.chars().take(cut_chars).collect();
            }
        }

        let consumed = chunk.chars().count();
        chunks.push(chunk);

        if start + consumed >= chars.len() {
            break;
        }
        // 回退 overlap 个字符形成重叠；确保至少前进 1 个字符
        let next = (start + consumed).saturating_sub(safe_overlap);
        if next <= start {
            start = start + consumed.max(1);
        } else {
            start = next;
        }
    }

    chunks
}

/// 在块尾附近找一个合适的断点，返回**字符数**（与 size 同量纲）。
///
/// 注意：这里的偏移必须用字符数而不是字节数。中文一个字 3 字节，
/// 用字节比较 `cut <= size` 会永远不成立，导致断点逻辑形同虚设。
fn find_break(s: &str, size: usize) -> Option<usize> {
    let total_chars = s.chars().count();
    if total_chars == 0 {
        return None;
    }

    // 只在后 30% 里找断点，避免切得太碎
    let floor_chars = total_chars * 7 / 10;

    // 把字符下标转成字节下标
    let floor_byte = s
        .char_indices()
        .nth(floor_chars)
        .map(|(i, _)| i)
        .unwrap_or(s.len());

    for pat in ["\n\n", "\n", "。", "！", "？", ". ", "! ", "? ", "；", ";"] {
        if let Some(rel) = s[floor_byte..].rfind(pat) {
            let cut_byte = floor_byte + rel + pat.len();
            // 字节位置 → 字符数
            let cut_chars = s[..cut_byte].chars().count();
            if cut_chars > 0 && cut_chars <= size {
                return Some(cut_chars);
            }
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn short_text_is_single_chunk() {
        let chunks = chunk_text("短文本", 900, 120);
        assert_eq!(chunks.len(), 1);
        assert_eq!(chunks[0], "短文本");
    }

    #[test]
    fn empty_text_gives_no_chunks() {
        assert!(chunk_text("", 900, 120).is_empty());
    }

    #[test]
    fn long_text_is_split() {
        let text = "段".repeat(2000);
        let chunks = chunk_text(&text, 900, 120);
        assert!(chunks.len() >= 2, "expect multiple chunks, got {}", chunks.len());
        // 每块不应超过 size（允许断点微调，但不应翻倍）
        for c in &chunks {
            assert!(c.chars().count() <= 900, "chunk too big: {}", c.chars().count());
        }
    }

    #[test]
    fn chunks_cover_all_content() {
        // 重叠会导致重复，但不应漏掉内容：把块拼起来应包含原文所有字符
        let text: String = (0..3000).map(|i| char::from_u32(0x4e00 + i).unwrap()).collect();
        let chunks = chunk_text(&text, 900, 120);
        let joined: String = chunks.concat();
        for ch in text.chars().step_by(97) {
            assert!(joined.contains(ch), "missing char {ch}");
        }
    }

    #[test]
    fn prefers_paragraph_break() {
        // 在接近 900 处放一个段落分隔，应优先在那里切
        let first = "甲".repeat(850);
        let text = format!("{first}\n\n{}", "乙".repeat(500));
        let chunks = chunk_text(&text, 900, 100);
        assert!(chunks.len() >= 2);
        assert!(chunks[0].chars().count() <= 860, "should break near paragraph");
    }

    #[test]
    fn does_not_loop_forever_on_tiny_overlap_input() {
        // 防御性：overlap 大于 size 时也不能死循环
        let text = "x".repeat(100);
        let chunks = chunk_text(&text, 10, 20);
        assert!(!chunks.is_empty());
        assert!(chunks.len() < 1000, "should terminate");
    }
}


/// 生成一个短 id。时间戳 + 进程内计数器，够用且不引入 uuid 依赖。
fn now_id() -> String {
    use std::sync::atomic::{AtomicU64, Ordering};
    static SEQ: AtomicU64 = AtomicU64::new(0);
    let n = SEQ.fetch_add(1, Ordering::SeqCst);
    format!("{}{:04}", crate::knowledge::now_millis(), n)
}

fn now_millis() -> u128 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0)
}

/// ISO 8601 本地时间（简单实现，够展示用）
fn now_iso() -> String {
    let secs = (now_millis() / 1000) as i64;
    let days = secs / 86400;
    let rem = secs % 86400;
    let (h, mi, se) = (rem / 3600, (rem % 3600) / 60, rem % 60);
    // 从 1970-01-01 起算的民用日期换算
    let (y, m, d) = civil_from_days(days);
    format!("{y:04}-{m:02}-{d:02}T{h:02}:{mi:02}:{se:02}Z")
}

fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719468;
    let era = if z >= 0 { z } else { z - 146096 } / 146097;
    let doe = (z - era * 146097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (if m <= 2 { y + 1 } else { y }, m, d)
}
