//! SQLite 存储层。
//!
//! V1 用 Dart 的 sqlite3 包，V2 换成 rusqlite（bundled，用户机器无需预装 SQLite）。
//!
//! 表设计要点：
//! - 全部 schema 用 `CREATE TABLE IF NOT EXISTS`，配合 user_version 做迁移
//! - 向量以 BLOB（f32 小端序列）存在 memories/kb_chunks 表，检索在 Rust 侧算余弦
//! - 记忆的「软失效」是 V1 的核心设计：旧记忆不删，只打 superseded 标记

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use std::path::Path;
use std::sync::Mutex;

/// 当前 schema 版本。加字段时递增，并在 migrate() 里补 ALTER TABLE。
const SCHEMA_VERSION: i32 = 1;

pub struct Db {
    conn: Mutex<Connection>,
}

#[derive(Debug, thiserror::Error)]
pub enum DbError {
    #[error("数据库错误：{0}")]
    Sqlite(#[from] rusqlite::Error),
    #[error("{0}")]
    Other(String),
}

impl Serialize for DbError {
    fn serialize<S: serde::Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        s.serialize_str(&self.to_string())
    }
}

impl Db {
    pub fn open(path: &Path) -> Result<Self, DbError> {
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir)
                .map_err(|e| DbError::Other(format!("创建数据目录失败：{e}")))?;
        }
        let conn = Connection::open(path)?;

        // WAL 让读写不互相阻塞；NORMAL 在桌面场景是性能与安全的合理平衡
        conn.pragma_update(None, "journal_mode", "WAL")?;
        conn.pragma_update(None, "synchronous", "NORMAL")?;
        conn.pragma_update(None, "foreign_keys", "ON")?;

        let db = Self {
            conn: Mutex::new(conn),
        };
        db.migrate()?;
        Ok(db)
    }

    /// 把连接切到另一个库文件（迁移数据目录后用）。
    ///
    /// 连接藏在 Mutex 里，直接换掉里面的 Connection 即可 ——
    /// 这样 AppDb 这个 state 不用重建，所有已经拿到引用的命令继续可用。
    pub fn reopen(&self, path: &Path) -> Result<(), DbError> {
        let mut conn = self.lock()?;
        let fresh = Connection::open(path)?;
        fresh.pragma_update(None, "journal_mode", "WAL")?;
        fresh.pragma_update(None, "synchronous", "NORMAL")?;
        fresh.pragma_update(None, "foreign_keys", "ON")?;
        *conn = fresh;
        drop(conn);
        self.migrate()?;
        Ok(())
    }

    fn migrate(&self) -> Result<(), DbError> {
        let conn = self.lock()?;
        let current: i32 = conn.pragma_query_value(None, "user_version", |r| r.get(0))?;

        // v2：记忆的「时间有效性」。
        //
        // 光有 superseded 标记不够用，事后需要能回答「哪条事实、什么时候、
        // 被哪条新事实作废的」——这是 bi-temporal 记忆的基本要求：
        // 事件时间（事实何时成立）与记录时间（何时写入/何时失效）分开存。
        if current < 2 {
            let _ = conn.execute("ALTER TABLE memories ADD COLUMN superseded_at TEXT", []);
            let _ = conn.execute("ALTER TABLE memories ADD COLUMN superseded_by INTEGER", []);
        }

        if current < 1 {
            conn.execute_batch(
                r#"
                -- ── 长期记忆 ──
                -- superseded: V1 的软失效设计。被新事实取代的旧记忆保留但不参与召回。
                CREATE TABLE IF NOT EXISTS memories (
                    id         INTEGER PRIMARY KEY AUTOINCREMENT,
                    scope      TEXT NOT NULL,
                    text       TEXT NOT NULL,
                    metadata   TEXT NOT NULL DEFAULT '{}',
                    embedding  BLOB,
                    superseded INTEGER NOT NULL DEFAULT 0,
                    created_at TEXT NOT NULL
                );
                CREATE INDEX IF NOT EXISTS idx_memories_scope
                    ON memories(scope, superseded);

                -- ── 知识库 ──
                CREATE TABLE IF NOT EXISTS knowledge_bases (
                    id           TEXT PRIMARY KEY,
                    name         TEXT NOT NULL,
                    description  TEXT NOT NULL DEFAULT '',
                    embed_model  TEXT NOT NULL DEFAULT '',
                    embed_dim    INTEGER NOT NULL DEFAULT 0,
                    created_at   TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS kb_documents (
                    id          TEXT PRIMARY KEY,
                    kb_id       TEXT NOT NULL,
                    filename    TEXT NOT NULL,
                    source_path TEXT NOT NULL DEFAULT '',
                    chunk_count INTEGER NOT NULL DEFAULT 0,
                    char_count  INTEGER NOT NULL DEFAULT 0,
                    status      TEXT NOT NULL DEFAULT 'pending',
                    error       TEXT NOT NULL DEFAULT '',
                    imported_at TEXT NOT NULL,
                    FOREIGN KEY(kb_id) REFERENCES knowledge_bases(id) ON DELETE CASCADE
                );

                CREATE TABLE IF NOT EXISTS kb_chunks (
                    id          INTEGER PRIMARY KEY AUTOINCREMENT,
                    kb_id       TEXT NOT NULL,
                    document_id TEXT NOT NULL,
                    filename    TEXT NOT NULL,
                    chunk_index INTEGER NOT NULL,
                    text        TEXT NOT NULL,
                    embedding   BLOB,
                    created_at  TEXT NOT NULL
                );
                CREATE INDEX IF NOT EXISTS idx_kb_chunks_kb ON kb_chunks(kb_id);

                -- ── MCP 服务器配置 ──
                CREATE TABLE IF NOT EXISTS mcp_servers (
                    id         TEXT PRIMARY KEY,
                    name       TEXT NOT NULL,
                    transport  TEXT NOT NULL DEFAULT 'stdio',
                    command    TEXT NOT NULL DEFAULT '',
                    args       TEXT NOT NULL DEFAULT '[]',
                    env        TEXT NOT NULL DEFAULT '{}',
                    cwd        TEXT NOT NULL DEFAULT '',
                    url        TEXT NOT NULL DEFAULT '',
                    headers    TEXT NOT NULL DEFAULT '{}',
                    enabled    INTEGER NOT NULL DEFAULT 1,
                    created_at TEXT NOT NULL
                );

                -- ── 日志 ──
                CREATE TABLE IF NOT EXISTS logs (
                    id         INTEGER PRIMARY KEY AUTOINCREMENT,
                    level      TEXT NOT NULL DEFAULT 'info',
                    scope      TEXT NOT NULL DEFAULT '',
                    message    TEXT NOT NULL,
                    created_at TEXT NOT NULL
                );
                CREATE INDEX IF NOT EXISTS idx_logs_created ON logs(created_at DESC);
                "#,
            )?;
            conn.pragma_update(None, "user_version", SCHEMA_VERSION)?;
        }

        Ok(())
    }

    fn lock(&self) -> Result<std::sync::MutexGuard<'_, Connection>, DbError> {
        self.conn
            .lock()
            .map_err(|e| DbError::Other(format!("数据库锁中毒：{e}")))
    }

    /// 供同 crate 的其他模块（knowledge.rs 等）复用同一个连接。
    pub(crate) fn lock_pub(&self) -> Result<std::sync::MutexGuard<'_, Connection>, DbError> {
        self.lock()
    }
}

// ───────────────────────────── 向量工具 ─────────────────────────────

/// f32 切片 → BLOB（小端）
pub fn vec_to_blob(v: &[f32]) -> Vec<u8> {
    bytemuck::cast_slice(v).to_vec()
}

/// BLOB → f32 向量。长度不整除时返回空，避免 panic。
pub fn blob_to_vec(b: &[u8]) -> Vec<f32> {
    if b.is_empty() || b.len() % 4 != 0 {
        return Vec::new();
    }
    bytemuck::cast_slice::<u8, f32>(b).to_vec()
}

/// 余弦相似度。任一为零向量时返回 0，避免除零。
pub fn cosine(a: &[f32], b: &[f32]) -> f32 {
    if a.len() != b.len() || a.is_empty() {
        return 0.0;
    }
    let mut dot = 0.0f32;
    let mut na = 0.0f32;
    let mut nb = 0.0f32;
    for i in 0..a.len() {
        dot += a[i] * b[i];
        na += a[i] * a[i];
        nb += b[i] * b[i];
    }
    if na <= f32::EPSILON || nb <= f32::EPSILON {
        return 0.0;
    }
    dot / (na.sqrt() * nb.sqrt())
}

// ───────────────────────────── 记忆 ─────────────────────────────

#[derive(Serialize, Clone, Debug)]
pub struct MemoryHit {
    pub id: i64,
    pub text: String,
    pub metadata: String,
    pub score: f32,
    pub created_at: String,
}

impl Db {
    /// 写入记忆。embedding 为 None 时该条不参与语义检索（但仍可被关键词召回）。
    pub fn add_memory(
        &self,
        scope: &str,
        text: &str,
        metadata: &str,
        embedding: Option<&[f32]>,
        created_at: &str,
    ) -> Result<i64, DbError> {
        let conn = self.lock()?;
        let blob = embedding.map(vec_to_blob);
        conn.execute(
            "INSERT INTO memories (scope, text, metadata, embedding, superseded, created_at)
             VALUES (?1, ?2, ?3, ?4, 0, ?5)",
            params![scope, text, metadata, blob, created_at],
        )?;
        Ok(conn.last_insert_rowid())
    }

    /// 把一批旧记忆标记为失效（V1 的软失效语义）。
    /// 找出同一作用域里与新记忆语义高度重合的旧记忆。
    ///
    /// 这是 V1 那套「软失效」的核心：用户先说"用 pnpm"，后来说"改用 npm 了"，
    /// 两条向量会非常接近；如果不处理，召回时两条同权重并列，模型可能读到
    /// 已经作废的那条。（对应 bi-temporal memory 里 valid/invalid 的思路：
    /// 旧事实不删，只标记为失效，检索时过滤。）
    pub fn similar_memories(
        &self,
        scope: &str,
        probe: &[f32],
        threshold: f32,
        limit: usize,
    ) -> Result<Vec<(i64, f32)>, DbError> {
        let conn = self.lock()?;
        let mut stmt = conn.prepare(
            "SELECT id, embedding FROM memories
             WHERE scope = ?1 AND superseded = 0 AND embedding IS NOT NULL",
        )?;
        let rows = stmt.query_map([scope], |r| {
            Ok((r.get::<_, i64>(0)?, r.get::<_, Option<Vec<u8>>>(1)?))
        })?;

        let mut out: Vec<(i64, f32)> = Vec::new();
        for row in rows {
            let (id, blob) = row?;
            let Some(blob) = blob else { continue };
            let v = blob_to_vec(&blob);
            let score = cosine(probe, &v);
            if score >= threshold {
                out.push((id, score));
            }
        }
        out.sort_by(|a, b| b.1.partial_cmp(&a.1).unwrap_or(std::cmp::Ordering::Equal));
        out.truncate(limit);
        Ok(out)
    }

    /// 记忆占用的字节数（文本 + 元数据 + 向量）和条数。
    ///
    /// 配额按「记忆自身占用」算，不是整个 db 文件 ——
    /// 后者还包含会话、知识库切块，用记忆配额去卡它没道理。
    pub fn memory_usage(&self) -> Result<(i64, i64), DbError> {
        let conn = self.lock()?;
        let row = conn.query_row(
            "SELECT COUNT(*),
                    COALESCE(SUM(LENGTH(CAST(text AS BLOB)) + LENGTH(CAST(metadata AS BLOB))
                                 + COALESCE(LENGTH(embedding), 0)), 0)
             FROM memories",
            [],
            |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?)),
        )?;
        Ok(row)
    }

    /// 清理时优先挑：已失效的 → 最旧的。
    pub fn oldest_memory_ids(&self, limit: usize) -> Result<Vec<i64>, DbError> {
        let conn = self.lock()?;
        let mut stmt = conn.prepare(
            "SELECT id FROM memories
             ORDER BY superseded DESC, created_at ASC, id ASC
             LIMIT ?1",
        )?;
        let rows = stmt.query_map([limit as i64], |r| r.get::<_, i64>(0))?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r?);
        }
        Ok(out)
    }

    pub fn supersede_memories(&self, ids: &[i64]) -> Result<usize, DbError> {
        self.supersede_memories_by(ids, None, "")
    }

    /// 作废旧记忆，并记下「什么时候、被哪条新事实作废」。
    ///
    /// 时间由调用方传（Rust 侧没有统一的 now() 工具），空串表示不记时间。
    pub fn supersede_memories_by(
        &self,
        ids: &[i64],
        by: Option<i64>,
        at: &str,
    ) -> Result<usize, DbError> {
        if ids.is_empty() {
            return Ok(0);
        }
        let conn = self.lock()?;
        let stamp = if at.trim().is_empty() { None } else { Some(at) };
        let mut n = 0;
        for id in ids {
            n += conn.execute(
                "UPDATE memories
                 SET superseded = 1,
                     superseded_at = COALESCE(superseded_at, ?2),
                     superseded_by = COALESCE(?3, superseded_by)
                 WHERE id = ?1",
                params![id, stamp, by],
            )?;
        }
        Ok(n)
    }

    /// 语义召回：拉出该 scope 下未失效且带向量的记忆，在内存里算余弦后排序。
    ///
    /// 为什么不用向量数据库：个人规模（几千条）暴力算足够快，
    /// 换来的是「零外部依赖」——用户不用装 Qdrant、不用起进程、不会端口冲突。
    pub fn recall_memories(
        &self,
        scope: &str,
        query: &[f32],
        top_k: usize,
        threshold: f32,
    ) -> Result<Vec<MemoryHit>, DbError> {
        let conn = self.lock()?;
        let mut stmt = conn.prepare(
            "SELECT id, text, metadata, embedding, created_at
             FROM memories
             WHERE scope = ?1 AND superseded = 0 AND embedding IS NOT NULL",
        )?;
        let rows = stmt.query_map([scope], |r| {
            Ok((
                r.get::<_, i64>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, Option<Vec<u8>>>(3)?,
                r.get::<_, String>(4)?,
            ))
        })?;

        let mut hits: Vec<MemoryHit> = Vec::new();
        for row in rows {
            let (id, text, metadata, blob, created_at) = row?;
            let Some(blob) = blob else { continue };
            let v = blob_to_vec(&blob);
            let score = cosine(query, &v);
            if score >= threshold {
                hits.push(MemoryHit {
                    id,
                    text,
                    metadata,
                    score,
                    created_at,
                });
            }
        }
        hits.sort_by(|a, b| b.score.partial_cmp(&a.score).unwrap_or(std::cmp::Ordering::Equal));
        hits.truncate(top_k);
        Ok(hits)
    }

    /// 关键词兜底召回（无 embedding 时用）。CJK 走 bigram，ASCII 走整词匹配。
    pub fn recall_memories_keyword(
        &self,
        scope: &str,
        query: &str,
        top_k: usize,
    ) -> Result<Vec<MemoryHit>, DbError> {
        let conn = self.lock()?;
        let mut stmt = conn.prepare(
            "SELECT id, text, metadata, created_at
             FROM memories
             WHERE scope = ?1 AND superseded = 0
             ORDER BY id DESC LIMIT 2000",
        )?;
        let rows = stmt.query_map([scope], |r| {
            Ok(MemoryHit {
                id: r.get(0)?,
                text: r.get(1)?,
                metadata: r.get(2)?,
                score: 0.0,
                created_at: r.get(3)?,
            })
        })?;

        let terms = tokenize(query);
        let mut hits: Vec<MemoryHit> = Vec::new();
        for row in rows {
            let mut h = row?;
            let lower = h.text.to_lowercase();
            let mut matched = 0usize;
            for t in &terms {
                if lower.contains(t.as_str()) {
                    matched += 1;
                }
            }
            if matched > 0 {
                // 命中比例作分数，保证与语义召回同量纲（0~1）
                h.score = (matched as f32 / terms.len().max(1) as f32).min(0.99);
                hits.push(h);
            }
        }
        hits.sort_by(|a, b| b.score.partial_cmp(&a.score).unwrap_or(std::cmp::Ordering::Equal));
        hits.truncate(top_k);
        Ok(hits)
    }

    pub fn list_memories(&self, scope: &str, limit: usize) -> Result<Vec<MemoryHit>, DbError> {
        let conn = self.lock()?;
        let mut stmt = conn.prepare(
            "SELECT id, text, metadata, created_at
             FROM memories WHERE scope = ?1 AND superseded = 0
             ORDER BY id DESC LIMIT ?2",
        )?;
        let rows = stmt.query_map(params![scope, limit as i64], |r| {
            Ok(MemoryHit {
                id: r.get(0)?,
                text: r.get(1)?,
                metadata: r.get(2)?,
                score: 0.0,
                created_at: r.get(3)?,
            })
        })?;
        Ok(rows.collect::<Result<Vec<_>, _>>()?)
    }

    /// 清空某个作用域下的全部记忆，返回删除条数。
    ///
    /// 按 scope 而不是全库删除：记忆是按工作区隔离的，
    /// 「清空」不该把别的工作区的记忆一起干掉。
    pub fn clear_memories(&self, scope: &str) -> Result<usize, DbError> {
        let conn = self.lock()?;
        let n = conn.execute("DELETE FROM memories WHERE scope = ?1", [scope])?;
        Ok(n)
    }

    /// 按 id 批量取记忆（Qdrant 检索出 id 后回表拿正文用）
    pub fn memories_by_ids(&self, ids: &[i64]) -> Result<Vec<MemoryHit>, DbError> {
        if ids.is_empty() {
            return Ok(Vec::new());
        }
        let conn = self.lock()?;
        let placeholders = ids.iter().map(|_| "?").collect::<Vec<_>>().join(",");
        let sql = format!(
            "SELECT id, text, metadata, created_at FROM memories WHERE id IN ({placeholders}) AND superseded = 0"
        );
        let mut stmt = conn.prepare(&sql)?;
        let params: Vec<&dyn rusqlite::ToSql> =
            ids.iter().map(|i| i as &dyn rusqlite::ToSql).collect();
        let rows = stmt.query_map(params.as_slice(), |r| {
            Ok(MemoryHit {
                id: r.get(0)?,
                text: r.get(1)?,
                metadata: r.get(2)?,
                created_at: r.get(3)?,
                score: 0.0,
            })
        })?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    pub fn delete_memory(&self, id: i64) -> Result<(), DbError> {
        let conn = self.lock()?;
        conn.execute("DELETE FROM memories WHERE id = ?1", [id])?;
        Ok(())
    }

    pub fn count_memories(&self, scope: &str) -> Result<i64, DbError> {
        let conn = self.lock()?;
        let n: Option<i64> = conn
            .query_row(
                "SELECT COUNT(*) FROM memories WHERE scope = ?1 AND superseded = 0",
                [scope],
                |r| r.get(0),
            )
            .optional()?;
        Ok(n.unwrap_or(0))
    }
}

/// 中英混合分词：CJK 取 bigram，ASCII 取整词。
fn tokenize(text: &str) -> Vec<String> {
    let lower = text.to_lowercase();
    let mut out: Vec<String> = Vec::new();

    // ASCII 词
    let mut cur = String::new();
    for ch in lower.chars() {
        if ch.is_ascii_alphanumeric() || ch == '_' {
            cur.push(ch);
        } else if !cur.is_empty() {
            if cur.len() >= 2 {
                out.push(std::mem::take(&mut cur));
            } else {
                cur.clear();
            }
        }
    }
    if cur.len() >= 2 {
        out.push(cur);
    }

    // CJK bigram
    let cjk: Vec<char> = lower
        .chars()
        .filter(|c| ('\u{4e00}'..='\u{9fff}').contains(c))
        .collect();
    for w in cjk.windows(2) {
        out.push(w.iter().collect());
    }

    out.sort();
    out.dedup();
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cosine_identical_vectors_is_one() {
        let v = vec![1.0f32, 2.0, 3.0];
        let s = cosine(&v, &v);
        assert!((s - 1.0).abs() < 1e-6, "expect 1.0, got {s}");
    }

    #[test]
    fn cosine_orthogonal_is_zero() {
        let a = vec![1.0f32, 0.0];
        let b = vec![0.0f32, 1.0];
        assert!(cosine(&a, &b).abs() < 1e-6);
    }

    #[test]
    fn cosine_opposite_is_negative_one() {
        let a = vec![1.0f32, 2.0];
        let b = vec![-1.0f32, -2.0];
        assert!((cosine(&a, &b) + 1.0).abs() < 1e-6);
    }

    #[test]
    fn cosine_handles_zero_vector() {
        let a = vec![0.0f32, 0.0];
        let b = vec![1.0f32, 1.0];
        assert_eq!(cosine(&a, &b), 0.0);
    }

    #[test]
    fn cosine_handles_length_mismatch() {
        let a = vec![1.0f32, 2.0];
        let b = vec![1.0f32];
        assert_eq!(cosine(&a, &b), 0.0);
    }

    #[test]
    fn blob_roundtrip_preserves_values() {
        let v = vec![0.5f32, -1.25, 3.75, 0.0];
        let b = vec_to_blob(&v);
        let back = blob_to_vec(&b);
        assert_eq!(v, back);
    }

    #[test]
    fn blob_to_vec_handles_garbage() {
        assert!(blob_to_vec(&[]).is_empty());
        // 长度不是 4 的倍数
        assert!(blob_to_vec(&[1, 2, 3]).is_empty());
    }

    #[test]
    fn tokenize_extracts_cjk_bigrams_and_ascii_words() {
        let t = tokenize("hello 世界");
        assert!(t.contains(&"hello".to_string()));
        // 中文按 bigram 切：世 + 界 只有一个二元组
        assert!(t.iter().any(|x| x == "世界"));
    }

    #[test]
    fn tokenize_ignores_single_ascii_chars() {
        let t = tokenize("a b c real");
        assert!(!t.contains(&"a".to_string()));
        assert!(t.contains(&"real".to_string()));
    }
}