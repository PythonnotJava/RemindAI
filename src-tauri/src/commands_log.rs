//! 日志的写入与查询命令。
//!
//! V1 按自然日切文件；V2 存 SQLite，可按级别和关键词过滤。

use crate::commands_memory::{err, ok, AppDb, Env};
use crate::db::DbError;
use rusqlite::params;
use serde::Serialize;
use tauri::State;

#[derive(Serialize, Clone)]
pub struct LogDay {
    pub day: String,
    pub count: i64,
}

#[derive(Serialize, Clone)]
pub struct LogRow {
    pub id: i64,
    pub level: String,
    pub scope: String,
    pub message: String,
    pub created_at: String,
}

impl AppDb {
    pub fn insert_log(&self, level: &str, scope: &str, message: &str) -> Result<(), DbError> {
        let conn = self.0.lock_pub()?;
        conn.execute(
            "INSERT INTO logs (level, scope, message, created_at) VALUES (?1, ?2, ?3, ?4)",
            params![level, scope, message, now_iso()],
        )?;

        // 每 200 条裁一次，只保留最近 5000 条。
        //
        // 不裁的话，调试输出落库之后这张表会一直涨（一场长对话几百条很正常），
        // 而日志页只查 500 条，多出来的既不显示也没人删。
        let total: i64 = conn.query_row("SELECT COUNT(*) FROM logs", [], |r| r.get(0))?;
        if total % 200 == 0 && total > 5000 {
            conn.execute(
                "DELETE FROM logs WHERE id NOT IN (SELECT id FROM logs ORDER BY id DESC LIMIT 5000)",
                [],
            )?;
        }
        Ok(())
    }

    pub fn list_logs(
        &self,
        level: Option<&str>,
        keyword: Option<&str>,
        day: Option<&str>,
        limit: usize,
    ) -> Result<Vec<LogRow>, DbError> {
        let conn = self.0.lock_pub()?;

        // 用同一条 SQL 覆盖各种组合，避免拼字符串导致注入风险。
        // created_at 存的是 UTC（now_iso）；「哪一天」按**本地时间**算 ——
        // 与日志页的日期标签（log_days）口径一致，否则东八区凌晨的日志会被
        // 算到前一天头上。
        let mut stmt = conn.prepare(
            "SELECT id, level, scope, message, created_at FROM logs
             WHERE (?1 IS NULL OR level = ?1)
               AND (?2 IS NULL OR message LIKE '%' || ?2 || '%')
               AND (?3 IS NULL OR date(created_at, 'localtime') = ?3)
             ORDER BY id DESC LIMIT ?4",
        )?;

        let rows = stmt.query_map(
            params![level, keyword, day, limit as i64],
            |r| {
                Ok(LogRow {
                    id: r.get(0)?,
                    level: r.get(1)?,
                    scope: r.get(2)?,
                    message: r.get(3)?,
                    created_at: r.get(4)?,
                })
            },
        )?;

        Ok(rows.collect::<Result<Vec<_>, _>>()?)
    }

    /// 每天有多少条（给日志页的日期标签用）
    pub fn log_days(&self) -> Result<Vec<LogDay>, DbError> {
        let conn = self.0.lock_pub()?;
        let mut stmt = conn.prepare(
            "SELECT date(created_at, 'localtime') AS day, COUNT(*) AS n
             FROM logs GROUP BY day ORDER BY day DESC",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok(LogDay {
                day: r.get(0)?,
                count: r.get(1)?,
            })
        })?;
        Ok(rows.collect::<Result<Vec<_>, _>>()?)
    }

    pub fn clear_logs(&self) -> Result<(), DbError> {
        let conn = self.0.lock_pub()?;
        conn.execute("DELETE FROM logs", [])?;
        Ok(())
    }
}

/// 通知前端「刚写了一条日志」。
///
/// 日志页据此实时追加，不用轮询。发不出去（比如窗口还没建好）就算了，
/// 落库才是重点，事件只是实时性的附加通道。
pub fn emit_log(app: &tauri::AppHandle, level: &str, scope: &str, message: &str) {
    use tauri::Emitter;
    let payload = serde_json::json!({
        "level": level,
        "scope": scope,
        "message": message,
        "created_at": now_iso(),
    });
    let _ = app.emit("log:new", payload);
}

#[tauri::command]
pub fn log_list(
    db: State<'_, AppDb>,
    level: Option<String>,
    keyword: Option<String>,
    day: Option<String>,
    limit: Option<usize>,
) -> Env<Vec<LogRow>> {
    match db.list_logs(
        level.as_deref(),
        keyword.as_deref(),
        day.as_deref(),
        limit.unwrap_or(2000),
    ) {
        Ok(v) => ok(v),
        Err(e) => err(e.to_string()),
    }
}

#[tauri::command]
pub fn log_days(db: State<'_, AppDb>) -> Env<Vec<LogDay>> {
    match db.log_days() {
        Ok(v) => ok(v),
        Err(e) => err(e.to_string()),
    }
}

#[tauri::command]
pub fn log_clear(db: State<'_, AppDb>) -> Env<bool> {
    match db.clear_logs() {
        Ok(()) => ok(true),
        Err(e) => err(e.to_string()),
    }
}

/// 简单的 ISO8601 时间戳（秒级足够）
fn now_iso() -> String {
    let secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);

    let days = secs / 86_400;
    let rem = secs % 86_400;
    let (y, m, d) = civil_from_days(days as i64);
    format!(
        "{:04}-{:02}-{:02} {:02}:{:02}:{:02}",
        y,
        m,
        d,
        rem / 3600,
        (rem % 3600) / 60,
        rem % 60
    )
}

fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (if m <= 2 { y + 1 } else { y }, m, d)
}
