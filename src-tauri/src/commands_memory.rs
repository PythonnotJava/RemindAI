//! 记忆与知识库的 Tauri 命令。
//!
//! 分工：向量与相似度计算在 Rust（快、且不需要把向量搬到前端），
//! embedding 的网络请求在 TS（复用已有的 fetch 与错误处理）。

use crate::db::{Db, DbError, MemoryHit};
use crate::knowledge::{chunk_text, KbDocument, KbHit, KnowledgeBase, CHUNK_OVERLAP, CHUNK_SIZE};
use serde::Serialize;
use tauri::State;
#[cfg(windows)]
use crate::proc::Quiet;
use tauri::Manager;

pub struct AppDb(pub Db);

#[derive(Serialize)]
pub struct Env<T> {
    pub ok: bool,
    pub data: Option<T>,
    pub error: Option<String>,
}

pub(crate) fn ok<T: Serialize>(d: T) -> Env<T> {
    Env {
        ok: true,
        data: Some(d),
        error: None,
    }
}

pub(crate) fn err<T: Serialize>(e: String) -> Env<T> {
    Env {
        ok: false,
        data: None,
        error: Some(e),
    }
}

fn e2s(e: DbError) -> String {
    e.to_string()
}

// ───────────────────────────── 记忆 ─────────────────────────────

/// 拿到 Qdrant 的端口；没在运行就返回 None。
///
/// 记忆以 SQLite 为权威数据源，Qdrant 是**加速索引**：
/// 没启动 Qdrant 时一切照旧走 SQLite 余弦，功能不降级，只是慢一些。
fn qdrant_port(app: &tauri::AppHandle) -> Option<u16> {
    let state = app.try_state::<crate::AppState>()?;
    if state.qdrant.is_running() {
        Some(state.qdrant.port())
    } else {
        None
    }
}

/// 记忆相关的日志：落库 + 推给日志页 + 调试模式下打进控制台。
///
/// 记忆是"看不见"的功能，命中与否用户无从判断，所以每一步都留痕。
fn log_mem(db: &AppDb, app: &tauri::AppHandle, level: &str, msg: &str) {
    let _ = db.insert_log(level, "memory", msg);
    crate::commands_log::emit_log(app, level, "memory", msg);
    if crate::debug_on() {
        println!("[memory] {msg}");
    }
}

/// 截断成一行，日志里不刷屏
fn snippet(s: &str, n: usize) -> String {
    let one: String = s.chars().take(n).collect();
    one.replace('\n', " ")
}

/// 超出配额就把最早的记忆当队列清出去。
///
/// 顺序上先扔已失效的（本来就作废了），再按时间从旧到新扔。
/// 配额按记忆自身占用算（文本 + 元数据 + 向量），不按整个 db 文件。
fn enforce_memory_quota(db: &AppDb, app: &tauri::AppHandle, quota: i64) -> i64 {
    if quota <= 0 {
        return 0;
    }
    let Ok((_, mut bytes)) = db.0.memory_usage() else {
        return 0;
    };
    if bytes <= quota {
        return 0;
    }

    let mut removed = 0i64;
    // 每轮删 64 条，避免长事务卡住；循环上限防呆
    for _ in 0..200 {
        if bytes <= quota {
            break;
        }
        let Ok(ids) = db.0.oldest_memory_ids(64) else { break };
        if ids.is_empty() {
            break;
        }
        for id in &ids {
            if let Some(port) = qdrant_port(app) {
                let _ = crate::qdrant::delete_point(port, *id);
            }
            if db.0.delete_memory(*id).is_ok() {
                removed += 1;
            }
        }
        let Ok((_, after)) = db.0.memory_usage() else { break };
        if after >= bytes {
            break; // 没变小就别循环了
        }
        bytes = after;
    }

    removed
}

#[tauri::command]
pub fn memory_add(
    db: State<'_, AppDb>,
    app: tauri::AppHandle,
    scope: String,
    text: String,
    metadata: Option<String>,
    embedding: Option<Vec<f32>>,
    created_at: String,
    // 模型判断被这条新事实推翻的旧记忆 id（语义判断，比余弦阈值可靠）
    supersedes: Option<Vec<i64>>,
    // 记忆配额（字节）。0 / null = 不限。收 f64 是防呆：
    // 前端按 MB 换算可能给出小数，直接要 i64 会整条写入失败
    quota_bytes: Option<f64>,
) -> Env<i64> {
    let meta = metadata.unwrap_or_else(|| "{}".to_string());

    // 写入前先做软失效：语义高度重合的旧记忆标记为失效（不删），
    // 避免新旧事实在召回时同权重并列、把过时结论喂给模型。
    let mut superseded: Vec<i64> = Vec::new();
    if let Some(emb) = embedding.as_deref() {
        if !emb.is_empty() {
            if let Ok(cands) = db.0.similar_memories(&scope, emb, 0.85, 20) {
                let ids: Vec<i64> = cands.iter().map(|(i, _)| *i).collect();
                if !ids.is_empty() {
                    if let Ok(n) = db.0.supersede_memories(&ids) {
                        if n > 0 {
                            superseded = ids.clone();
                        }
                    }
                }
            }
        }
    }

    match db
        .0
        .add_memory(&scope, &text, &meta, embedding.as_deref(), &created_at)
    {
        Ok(id) => {
            // 有 Qdrant 就顺手同步一份；失败不影响主流程（SQLite 已写入）
            if let (Some(port), Some(emb)) = (qdrant_port(&app), embedding.as_deref()) {
                if !emb.is_empty() {
                    if crate::qdrant::ensure_collection(port, emb.len()).is_ok() {
                        let _ = crate::qdrant::upsert_point(
                            port,
                            id,
                            emb,
                            serde_json::json!({ "scope": scope }),
                        );
                    }
                }
            }
            // 模型显式指出的「被推翻的旧记忆」：比余弦阈值靠谱得多 ——
            // 「我住在杭州」和「我搬去上海了」向量相似度只有 0.58，
            // 阈值法抓不到，但语义上后者确实作废了前者。
            let mut forced: Vec<i64> = Vec::new();
            if let Some(ids) = supersedes {
                let clean: Vec<i64> = ids.into_iter().filter(|i| *i != id).collect();
                if let Ok(n) = db.0.supersede_memories_by(&clean, Some(id), &created_at) {
                    if n > 0 {
                        forced = clean;
                    }
                }
            }

            let mut parts: Vec<String> = Vec::new();
            if !forced.is_empty() {
                parts.push(format!("模型判断作废 {:?}", forced));
            }
            if !superseded.is_empty() {
                parts.push(format!("语义重合作废 {:?}", superseded));
            }
            let tail = if parts.is_empty() {
                "（新增）".to_string()
            } else {
                format!("（{}）", parts.join("；"))
            };
            log_mem(
                &db,
                &app,
                "info",
                &format!("写入记忆 #{id} {tail}「{}」", snippet(&text, 60)),
            );

            // 配额：超了就把最早的当队列清出去
            let removed = enforce_memory_quota(&db, &app, quota_bytes.unwrap_or(0.0) as i64);
            if removed > 0 {
                let (n, bytes) = db.0.memory_usage().unwrap_or((0, 0));
                log_mem(
                    &db,
                    &app,
                    "warn",
                    &format!(
                        "记忆超出配额，清理了 {removed} 条旧记忆；现在 {n} 条 / {:.1} MB",
                        bytes as f64 / 1024.0 / 1024.0
                    ),
                );
            }
            ok(id)
        }
        Err(e) => err(e2s(e)),
    }
}

/// 记忆用量：条数 + 占用字节（设置页用来显示「已用 x / y」）
#[tauri::command]
pub fn memory_usage(db: State<'_, AppDb>) -> Env<(i64, i64)> {
    match db.0.memory_usage() {
        Ok(v) => ok(v),
        Err(e) => err(e2s(e)),
    }
}

#[derive(Serialize)]
pub struct RecallOut {
    #[serde(flatten)]
    pub hit: MemoryHit,
    /// semantic | keyword —— 让 UI 能告诉用户这条召回的可信度
    pub source: String,
}

#[tauri::command]
pub fn memory_recall(
    db: State<'_, AppDb>,
    app: tauri::AppHandle,
    scope: String,
    query_text: String,
    query_embedding: Option<Vec<f32>>,
    top_k: Option<usize>,
    threshold: Option<f32>,
) -> Env<Vec<RecallOut>> {
    let k = top_k.unwrap_or(5);
    let th = threshold.unwrap_or(0.5);

    let (hits, source) = match recall_inner(&db, &app, &scope, &query_text, query_embedding, k, th) {
        Ok(v) => v,
        Err(e) => return err(e),
    };

    // 召回结果留痕：记忆命中与否用户看不见，日志里必须能对上
    if hits.is_empty() {
        log_mem(
            &db,
            &app,
            "debug",
            &format!("召回 0 条（query「{}」）", snippet(&query_text, 40)),
        );
    } else {
        let lines: Vec<String> = hits
            .iter()
            .take(3)
            .map(|h| format!("#{} {:.2}「{}」", h.hit.id, h.hit.score, snippet(&h.hit.text, 40)))
            .collect();
        log_mem(
            &db,
            &app,
            "info",
            &format!(
                "命中 {} 条（{}，query「{}」）：{}",
                hits.len(),
                source,
                snippet(&query_text, 40),
                lines.join("；")
            ),
        );
    }

    ok(hits)
}

/// 真正的检索逻辑：Qdrant → SQLite 向量 → 关键词兜底
fn recall_inner(
    db: &AppDb,
    app: &tauri::AppHandle,
    scope: &str,
    query_text: &str,
    query_embedding: Option<Vec<f32>>,
    k: usize,
    th: f32,
) -> Result<(Vec<RecallOut>, &'static str), String> {
    if let Some(emb) = query_embedding {
        if !emb.is_empty() {
            // 有 Qdrant 先用它：它带 HNSW 索引，记忆上万条时比全表扫快得多
            if let Some(port) = qdrant_port(app) {
                if crate::qdrant::ensure_collection(port, emb.len()).is_ok() {
                    if let Ok(hits) = crate::qdrant::search(port, &emb, scope, k * 2) {
                        let ids: Vec<i64> =
                            hits.iter().filter(|(_, s)| *s >= th).map(|(i, _)| *i).collect();
                        if !ids.is_empty() {
                            if let Ok(rows) = db.0.memories_by_ids(&ids) {
                                if !rows.is_empty() {
                                    let order: std::collections::HashMap<i64, f32> =
                                        hits.iter().cloned().collect();
                                    let mut with_score: Vec<MemoryHit> = rows
                                        .into_iter()
                                        .map(|mut h| {
                                            h.score = *order.get(&h.id).unwrap_or(&0.0);
                                            h
                                        })
                                        .collect();
                                    with_score.sort_by(|a, b| {
                                        b.score.partial_cmp(&a.score).unwrap_or(std::cmp::Ordering::Equal)
                                    });
                                    with_score.truncate(k);
                                    return Ok((
                                        with_score
                                            .into_iter()
                                            .map(|h| RecallOut {
                                                hit: h,
                                                source: "semantic".into(),
                                            })
                                            .collect(),
                                        "qdrant",
                                    ));
                                }
                            }
                        }
                    }
                }
            }

            match db.0.recall_memories(scope, &emb, k, th) {
                Ok(hits) if !hits.is_empty() => {
                    return Ok((
                        hits.into_iter()
                            .map(|h| RecallOut {
                                hit: h,
                                source: "semantic".into(),
                            })
                            .collect(),
                        "sqlite-vector",
                    ))
                }
                Ok(_) => {}
                Err(e) => return Err(e.to_string()),
            }
        }
    }

    match db.0.recall_memories_keyword(scope, query_text, k) {
        Ok(hits) => Ok((
            hits.into_iter()
                .map(|h| RecallOut {
                    hit: h,
                    source: "keyword".into(),
                })
                .collect(),
            "keyword",
        )),
        Err(e) => Err(e.to_string()),
    }
}

#[tauri::command]
pub fn memory_list(db: State<'_, AppDb>, scope: String, limit: Option<usize>) -> Env<Vec<MemoryHit>> {
    match db.0.list_memories(&scope, limit.unwrap_or(200)) {
        Ok(v) => ok(v),
        Err(e) => err(e2s(e)),
    }
}

#[tauri::command]
pub fn memory_delete(
    db: State<'_, AppDb>,
    app: tauri::AppHandle,
    id: i64,
) -> Env<bool> {
    if let Some(port) = qdrant_port(&app) {
        let _ = crate::qdrant::delete_point(port, id);
    }
    match db.0.delete_memory(id) {
        Ok(()) => ok(true),
        Err(e) => err(e2s(e)),
    }
}

#[tauri::command]
pub fn memory_clear(
    db: State<'_, AppDb>,
    app: tauri::AppHandle,
    scope: String,
) -> Env<usize> {
    if let Some(port) = qdrant_port(&app) {
        let _ = crate::qdrant::delete_scope(port, &scope);
    }
    match db.0.clear_memories(&scope) {
        Ok(n) => ok(n),
        Err(e) => err(e2s(e)),
    }
}

#[tauri::command]
pub fn memory_count(db: State<'_, AppDb>, scope: String) -> Env<i64> {
    match db.0.count_memories(&scope) {
        Ok(n) => ok(n),
        Err(e) => err(e2s(e)),
    }
}

// ───────────────────────────── 知识库 ─────────────────────────────

#[tauri::command]
pub fn kb_create(
    db: State<'_, AppDb>,
    id: String,
    name: String,
    description: String,
    embed_model: String,
    embed_dim: i64,
    created_at: String,
) -> Env<bool> {
    let kb = KnowledgeBase {
        id,
        name,
        description,
        embed_model,
        embed_dim,
        created_at,
        document_count: 0,
    };
    match db.0.create_kb(&kb) {
        Ok(()) => ok(true),
        Err(e) => err(e2s(e)),
    }
}

/// 改知识库的名字和描述。
///
/// 知识库多了以后光靠名字分不清是干什么的，所以这两项要能随时改。
#[tauri::command]
pub fn kb_update(
    db: State<'_, AppDb>,
    id: String,
    name: String,
    description: String,
) -> Env<bool> {
    if name.trim().is_empty() {
        return err("名字不能为空".to_string());
    }
    match db.0.update_kb(&id, name.trim(), description.trim()) {
        Ok(()) => ok(true),
        Err(e) => err(e2s(e)),
    }
}

#[tauri::command]
pub fn kb_list(db: State<'_, AppDb>) -> Env<Vec<KnowledgeBase>> {
    match db.0.list_kbs() {
        Ok(v) => ok(v),
        Err(e) => err(e2s(e)),
    }
}

#[tauri::command]
pub fn kb_delete(db: State<'_, AppDb>, id: String) -> Env<bool> {
    match db.0.delete_kb(&id) {
        Ok(()) => ok(true),
        Err(e) => err(e2s(e)),
    }
}

#[tauri::command]
pub fn kb_documents(db: State<'_, AppDb>, kb_id: String) -> Env<Vec<KbDocument>> {
    match db.0.list_kb_documents(&kb_id) {
        Ok(v) => ok(v),
        Err(e) => err(e2s(e)),
    }
}

#[tauri::command]
pub fn kb_delete_document(db: State<'_, AppDb>, id: String) -> Env<bool> {
    match db.0.delete_kb_document(&id) {
        Ok(()) => ok(true),
        Err(e) => err(e2s(e)),
    }
}

/// 切块结果，交给前端逐块取 embedding 后再回写。
#[derive(Serialize)]
pub struct ChunkPreview {
    pub chunks: Vec<String>,
    pub char_count: usize,
}

#[tauri::command]
pub fn kb_split_text(text: String) -> Env<ChunkPreview> {
    let chunks = chunk_text(&text, CHUNK_SIZE, CHUNK_OVERLAP);
    let chars = text.chars().count();
    ok(ChunkPreview {
        chunks,
        char_count: chars,
    })
}

/// 写入一个文档及其切块（切块可以带 embedding，也可以先不带）。
#[tauri::command]
pub fn kb_add_document(
    db: State<'_, AppDb>,
    document: KbDocument,
    chunks: Vec<String>,
    embeddings: Option<Vec<Vec<f32>>>,
    created_at: String,
) -> Env<bool> {
    if let Err(e) = db.0.add_kb_document(&document) {
        return err(e2s(e));
    }
    let embs = embeddings.unwrap_or_default();
    for (i, text) in chunks.iter().enumerate() {
        let emb = embs.get(i).map(|v| v.as_slice());
        if let Err(e) = db.0.add_kb_chunk(
            &document.kb_id,
            &document.id,
            &document.filename,
            i as i64,
            text,
            emb,
            &created_at,
        ) {
            return err(e2s(e));
        }
    }
    ok(true)
}

/// 追加一批切块。
///
/// 为什么不复用 kb_add_document 一次性写：一本 4.8MB 的书有近 6000 块，
/// 向量按 JSON 传过来是几十 MB —— 一次 IPC 塞这么多，界面会卡死，
/// 而且中途失败就全白跑。按批写既轻，也让进度条有意义。
#[tauri::command]
pub fn kb_append_chunks(
    db: State<'_, AppDb>,
    kb_id: String,
    document_id: String,
    filename: String,
    start: i64,
    chunks: Vec<String>,
    embeddings: Option<Vec<Vec<f32>>>,
    created_at: String,
) -> Env<bool> {
    let embs = embeddings.unwrap_or_default();
    for (i, text) in chunks.iter().enumerate() {
        let emb = embs.get(i).map(|v| v.as_slice());
        if let Err(e) = db.0.add_kb_chunk(
            &kb_id,
            &document_id,
            &filename,
            start + i as i64,
            text,
            emb,
            &created_at,
        ) {
            return err(e2s(e));
        }
    }
    ok(true)
}

// ───────────────────────────── 知识库：目录导入与进度 ─────────────────────────────

/// 知识库支持的扩展名。和前端 `KnowledgePage` 里的列表保持一致。
pub const KB_EXTS: &[&str] = &[
    ".txt", ".md", ".markdown", ".rst", ".log", ".csv", ".json", ".xml", ".yaml", ".yml",
    ".toml", ".ini", ".html", ".htm", ".tex", ".py", ".js", ".ts", ".java", ".c", ".cpp",
    ".pdf", ".docx", ".doc", ".odt", ".rtf", ".xlsx", ".xls", ".ods",
];

#[derive(Serialize)]
pub struct ScanEntry {
    pub path: String,
    pub name: String,
    /// 相对扫描根的路径，用来在界面上还原目录结构
    pub relative: String,
    pub size: u64,
    pub supported: bool,
}

/// 递归扫描一个目录，返回所有文件（含不支持的，界面上灰掉更好解释）。
///
/// 为什么连不支持的一起返回：用户选了目录后如果只列能用的，
/// 他会疑惑「我明明放了 20 个文件，怎么只显示 8 个」。
#[tauri::command]
pub fn kb_scan_dir(path: String, max_files: Option<usize>) -> Env<Vec<ScanEntry>> {
    let root = std::path::Path::new(&path);
    if !root.is_dir() {
        return err(format!("不是目录：{path}"));
    }
    let limit = max_files.unwrap_or(5000);
    let mut out = Vec::new();

    fn walk(
        dir: &std::path::Path,
        root: &std::path::Path,
        out: &mut Vec<ScanEntry>,
        limit: usize,
    ) -> std::io::Result<()> {
        if out.len() >= limit {
            return Ok(());
        }
        for entry in std::fs::read_dir(dir)? {
            let entry = entry?;
            let p = entry.path();
            let name = entry.file_name().to_string_lossy().to_string();
            // 跳过隐藏文件与常见依赖目录，避免把 node_modules 扫进来
            if name.starts_with('.') {
                continue;
            }
            if p.is_dir() {
                if matches!(name.as_str(), "node_modules" | "target" | "dist" | "build" | "__pycache__")
                {
                    continue;
                }
                walk(&p, root, out, limit)?;
            } else if p.is_file() {
                let ext = p
                    .extension()
                    .map(|e| format!(".{}", e.to_string_lossy().to_lowercase()))
                    .unwrap_or_default();
                let size = entry.metadata().map(|m| m.len()).unwrap_or(0);
                let relative = p
                    .strip_prefix(root)
                    .map(|x| x.to_string_lossy().replace('\\', "/"))
                    .unwrap_or_else(|_| name.clone());
                out.push(ScanEntry {
                    path: p.to_string_lossy().to_string(),
                    name,
                    relative,
                    size,
                    supported: KB_EXTS.contains(&ext.as_str()),
                });
                if out.len() >= limit {
                    return Ok(());
                }
            }
        }
        Ok(())
    }

    match walk(root, root, &mut out, limit) {
        Ok(()) => ok(out),
        Err(e) => err(format!("扫描目录失败：{e}")),
    }
}

/// 记一条失败记录，这样关掉应用再回来还能重试。
#[tauri::command]
pub fn kb_record_failure(
    db: State<'_, AppDb>,
    kb_id: String,
    filename: String,
    source_path: String,
    error: String,
) -> Env<bool> {
    match db.0.add_failed_document(&kb_id, &filename, &source_path, &error) {
        Ok(()) => ok(true),
        Err(e) => err(e2s(e)),
    }
}

/// 更新文档索引状态（成功 / 失败 / 进行中）
#[tauri::command]
pub fn kb_set_document_status(
    db: State<'_, AppDb>,
    id: String,
    status: String,
    chunk_count: Option<i64>,
    error: Option<String>,
) -> Env<bool> {
    match db
        .0
        .set_document_status(&id, &status, chunk_count, error.as_deref())
    {
        Ok(()) => ok(true),
        Err(e) => err(e2s(e)),
    }
}

/// 按 id 取一条文档记录（重试时需要它的 source_path）
#[tauri::command]
pub fn kb_search(
    db: State<'_, AppDb>,
    kb_id: String,
    query_embedding: Vec<f32>,
    top_k: Option<usize>,
    threshold: Option<f32>,
) -> Env<Vec<KbHit>> {
    match db
        .0
        .search_kb(&kb_id, &query_embedding, top_k.unwrap_or(5), threshold.unwrap_or(0.45))
    {
        Ok(v) => ok(v),
        Err(e) => err(e2s(e)),
    }
}

#[cfg(test)]
mod scan_tests {
    use super::kb_scan_dir;

    #[test]
    fn scans_supported_and_unsupported_files() {
        let dir = std::env::temp_dir().join(format!("kbscan-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("sub")).unwrap();

        std::fs::write(dir.join("a.md"), "# hello").unwrap();
        std::fs::write(dir.join("sub").join("b.txt"), "text").unwrap();
        std::fs::write(dir.join("c.exe"), "binary").unwrap();
        // node_modules 应被跳过
        std::fs::create_dir_all(dir.join("node_modules")).unwrap();
        std::fs::write(dir.join("node_modules").join("x.md"), "dep").unwrap();

        let res = kb_scan_dir(dir.to_string_lossy().to_string(), None);
        assert!(res.ok, "扫描失败：{:?}", res.error);
        let entries = res.data.unwrap();

        let names: Vec<&str> = entries.iter().map(|e| e.name.as_str()).collect();
        assert!(names.contains(&"a.md"), "漏掉了 a.md：{names:?}");
        assert!(names.contains(&"b.txt"), "漏掉了子目录里的 b.txt：{names:?}");
        assert!(!names.contains(&"x.md"), "node_modules 不该被扫进来");

        let md = entries.iter().find(|e| e.name == "a.md").unwrap();
        assert!(md.supported, "md 应当被支持");
        let exe = entries.iter().find(|e| e.name == "c.exe").unwrap();
        assert!(!exe.supported, "exe 不该被当作可索引");
        // 相对路径用正斜杠，界面上显示更统一
        let b = entries.iter().find(|e| e.name == "b.txt").unwrap();
        assert!(b.relative.contains("sub/b.txt"), "相对路径不对：{}", b.relative);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn rejects_non_directory() {
        let res = kb_scan_dir("C:/definitely/not/here/xyz".to_string(), None);
        assert!(!res.ok);
    }

    #[test]
    fn respects_max_files_limit() {
        let dir = std::env::temp_dir().join(format!("kbscan-lim-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        for i in 0..20 {
            std::fs::write(dir.join(format!("f{i}.md")), "x").unwrap();
        }
        let res = kb_scan_dir(dir.to_string_lossy().to_string(), Some(5));
        assert!(res.ok);
        assert!(res.data.unwrap().len() <= 5, "没有遵守 max_files");
        let _ = std::fs::remove_dir_all(&dir);
    }
}

/// 长记忆真实联调：真嵌入 + SQLite 向量 + Qdrant 索引。
///
/// 门控环境变量（缺一个就跳过，不假失败）：
///   EMB_BASE_URL / EMB_API_KEY / EMB_MODEL
///
/// 验证四件事：
///   1. 嵌入接口真能用，维度一致
///   2. 向量写进 SQLite 后能按语义召回（不是关键词命中）
///   3. 同一批向量进 Qdrant 后，检索结果和 SQLite 一致
///   4. 语序/措辞不同但意思相同的问句，能召回对的记忆
#[test]
fn live_long_memory_embedding_db_and_qdrant() {
    use std::io::Write as _;

    let (base, key, model) = match (
        std::env::var("EMB_BASE_URL"),
        std::env::var("EMB_API_KEY"),
        std::env::var("EMB_MODEL"),
    ) {
        (Ok(b), Ok(k), Ok(m)) if !b.trim().is_empty() && !k.trim().is_empty() => (b, k, m),
        _ => {
            eprintln!("跳过：没有配置 EMB_BASE_URL / EMB_API_KEY / EMB_MODEL");
            return;
        }
    };

    // 与应用一致的 URL 归一化
    let root = base.trim().trim_end_matches('/');
    let url = if root.ends_with("/embeddings") {
        root.to_string()
    } else if root.ends_with("/v1") {
        format!("{root}/embeddings")
    } else {
        format!("{root}/v1/embeddings")
    };
    eprintln!("嵌入端点: {url}   模型: {model}");

    let embed = |texts: &[&str]| -> Vec<Vec<f32>> {
        let body = serde_json::json!({ "model": model, "input": texts });
        let resp = crate::outbound::agent().post(&url)
            .timeout(std::time::Duration::from_secs(60))
            .set("Content-Type", "application/json")
            .set("Authorization", &format!("Bearer {key}"))
            .send_json(body);

        let resp = match resp {
            Ok(r) => r,
            Err(e) => panic!("嵌入请求失败: {e}"),
        };
        let v: serde_json::Value = resp.into_json().expect("嵌入响应不是 JSON");
        let data = v["data"].as_array().expect("响应里没有 data");
        assert_eq!(data.len(), texts.len(), "返回向量数量与输入不符");

        // 上游可能乱序，按 index 归位
        let mut out: Vec<Vec<f32>> = vec![Vec::new(); texts.len()];
        for (i, item) in data.iter().enumerate() {
            let idx = item["index"].as_u64().map(|x| x as usize).unwrap_or(i);
            let arr = item["embedding"].as_array().expect("缺 embedding");
            out[idx] = arr.iter().map(|x| x.as_f64().unwrap_or(0.0) as f32).collect();
        }
        out
    };

    // ── 1. 三条互不相干的记忆 ──
    let memories = [
        "用户最常用的编程语言是 Rust，其次是 TypeScript",
        "用户养的猫叫豆豆，是一只橘猫",
        "用户对花生过敏，点餐时要避开",
    ];
    let vecs = embed(&memories);
    let dim = vecs[0].len();
    assert!(dim > 0, "向量维度为 0");
    for (i, v) in vecs.iter().enumerate() {
        assert_eq!(v.len(), dim, "第 {i} 条向量维度不一致");
    }
    eprintln!("嵌入维度: {dim}");

    // ── 2. 写进 SQLite ──
    let dir = std::env::temp_dir().join(format!("remindai-mem-test-{}", std::process::id()));
    let _ = std::fs::create_dir_all(&dir);
    let db_path = dir.join("mem.sqlite");
    let db = crate::db::Db::open(&db_path).expect("打开数据库失败");

    let scope = "live-test";
    let mut ids = Vec::new();
    for (text, vec) in memories.iter().zip(vecs.iter()) {
        let id = db
            .add_memory(scope, text, "{}", Some(vec), "2026-12-02T00:00:00Z")
            .expect("写记忆失败");
        ids.push(id);
    }
    assert_eq!(db.count_memories(scope).unwrap(), 3);

    // ── 3. 语义召回：措辞不同，意思相同 ──
    let queries = [
        ("我平时写代码用什么语言", memories[0]),
        ("我家那只橘猫叫什么名字", memories[1]),
        ("我不能吃什么东西", memories[2]),
    ];

    let qvecs = embed(&queries.map(|(q, _)| q));
    for ((q, expect), qv) in queries.iter().zip(qvecs.iter()) {
        let hits = db.recall_memories(scope, qv, 3, 0.0).expect("召回失败");
        assert!(!hits.is_empty(), "「{q}」没有任何召回结果");
        let top = &hits[0];
        assert_eq!(
            top.text, *expect,
            "「{q}」召回错了，拿到的是「{}」",
            top.text
        );
        assert!(top.score > 0.4, "「{q}」得分太低: {}", top.score);
        eprintln!("召回 OK: {q} -> {} (score {:.3})", top.text, top.score);
    }

    // ── 4. Qdrant：同一批向量进索引，结果要和 SQLite 一致 ──
    let bin = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("resources")
        .join("qdrant")
        .join("qdrant.exe");
    if !bin.is_file() {
        eprintln!("跳过 Qdrant 部分：没有 qdrant.exe");
        let _ = std::fs::remove_dir_all(&dir);
        return;
    }

    let port: u16 = 16533;
    if crate::qdrant::http_ok(port) {
        eprintln!("跳过 Qdrant 部分：端口 {port} 被占用");
        let _ = std::fs::remove_dir_all(&dir);
        return;
    }

    let qdir = dir.join("qdrant");
    let _ = std::fs::create_dir_all(&qdir);

    let mut cmd = std::process::Command::new(&bin);
    cmd.quiet();
    cmd.env("QDRANT__STORAGE__STORAGE_PATH", &qdir)
        .env("QDRANT__SERVICE__HTTP_PORT", port.to_string())
        .env("QDRANT__SERVICE__GRPC_PORT", (port + 1).to_string())
        .env("QDRANT__SERVICE__HOST", "127.0.0.1")
        .env("QDRANT__TELEMETRY_DISABLED", "true")
        .env("QDRANT__LOG_LEVEL", "error")
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000);
    }

    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => {
            eprintln!("跳过 Qdrant 部分：起不来 {e}");
            let _ = std::fs::remove_dir_all(&dir);
            return;
        }
    };

    let mut ready = false;
    for _ in 0..80 {
        if crate::qdrant::http_ok(port) {
            ready = true;
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(250));
    }
    if !ready {
        let _ = child.kill();
        eprintln!("跳过 Qdrant 部分：80 次探测仍未就绪");
        let _ = std::fs::remove_dir_all(&dir);
        return;
    }

    // 建集合 + 写入 + 检索
    crate::qdrant::ensure_collection(port, dim).expect("建集合失败");
    for ((text, vec), id) in memories.iter().zip(vecs.iter()).zip(ids.iter()) {
        crate::qdrant::upsert_point(
            port,
            *id,
            vec,
            serde_json::json!({ "scope": scope, "text": text }),
        )
        .expect("写入 Qdrant 失败");
    }
    // 给索引一点时间
    std::thread::sleep(std::time::Duration::from_millis(600));

    for ((q, expect), qv) in queries.iter().zip(qvecs.iter()) {
        let hits = crate::qdrant::search(port, qv, scope, 3).expect("Qdrant 检索失败");
        assert!(!hits.is_empty(), "Qdrant 「{q}」没有结果");
        let (top_id, score) = hits[0];
        let idx = ids.iter().position(|x| *x == top_id).expect("返回了未知 id");
        assert_eq!(
            memories[idx], *expect,
            "Qdrant 「{q}」召回错了：{}",
            memories[idx]
        );
        eprintln!("Qdrant OK: {q} -> {} (score {score:.3})", memories[idx]);
    }

    // 清理
    let _ = crate::qdrant::delete_scope(port, scope);
    let _ = child.kill();
    let _ = child.wait();
    let _ = std::fs::remove_dir_all(&dir);
    let _ = std::io::stderr().flush();
    eprintln!("长记忆联调完成");
}
