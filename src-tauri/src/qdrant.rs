//! 内置 Qdrant 向量库的进程管理。
//!
//! 设计取舍：V1 要求用户自己下载并运行 Qdrant，V2 直接把官方二进制打进安装包，
//! 用户装完就有，不用再折腾。代价是安装包大 ~30MB（压缩后）。
//!
//! 为什么用「子进程」而不是把 qdrant 当 Rust 库链进来：
//! Qdrant 官方没有提供可嵌入的库形态（它是独立服务），
//! 把它链接进主进程既不被支持，也会让崩溃互相牵连。
//!
//! 数据放在应用数据目录下的 `qdrant/` 里，和 SQLite 平级。

use crate::proc::Quiet;
use serde::Serialize;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU16, Ordering};
use std::sync::Mutex;
use tauri::{AppHandle, Manager};

/// 默认 HTTP 端口。避免用 6333（Qdrant 默认值）——用户可能已经跑了自己的实例。
pub const DEFAULT_PORT: u16 = 16333;

#[derive(Serialize, Clone, Debug)]
pub struct QdrantStatus {
    /// 进程是否由我们启动且仍在运行
    pub running: bool,
    pub port: u16,
    /// 二进制是否随包提供
    pub binary_found: bool,
    pub binary_path: String,
    /// 实际查找过的候选路径（找不到时用来定位问题）
    pub searched: Vec<String>,
    /// 数据目录
    pub storage_path: String,
    /// 探测到的版本（连不上时为空）
    pub version: String,
    /// 集合数量与点位总数（连不上时为 0）
    pub collections: u64,
    pub points: u64,
}

pub struct QdrantManager {
    child: Mutex<Option<Child>>,
    port: AtomicU16,
    started: AtomicBool,
}

impl Default for QdrantManager {
    fn default() -> Self {
        Self::new()
    }
}

/// 去掉 Windows 的 `\\?\` 扩展长度路径前缀。
///
/// Tauri 的 `resource_dir()` 内部会 canonicalize，返回的是 verbatim 路径。
/// 这种路径系统认得、能正常 spawn，但显示给用户很难看，而且直接拼进
/// 命令行或日志时容易被别的工具当成非法字符。
fn strip_verbatim(p: PathBuf) -> PathBuf {
    let s = p.to_string_lossy().to_string();

    // UNC 路径：\\?\UNC\server\share -> \\server\share
    if let Some(rest) = s.strip_prefix(r"\\?\UNC\") {
        return PathBuf::from(format!(r"\\{rest}"));
    }
    if let Some(rest) = s.strip_prefix(r"\\?\") {
        return PathBuf::from(rest);
    }
    p
}

/// 生成 qdrant.exe 的候选路径（按优先级）。
///
/// 抽成纯函数是为了能单测：这段逻辑一旦错，用户装完就发现「向量库缺失」，
/// 而资源目录在开发版 / 安装版 / 便携版下都不一样。
pub fn build_candidates(
    resource_dir: Option<&Path>,
    exe_dir: Option<&Path>,
    manifest_dir: &Path,
) -> Vec<PathBuf> {
    // 新布局：所有内置可执行文件统一放 resources/bin/。
    // 旧布局（resources/qdrant/qdrant.exe）保留在后面兜底，
    // 这样老版本升级上来不会突然"向量库缺失"。
    let rel_new = Path::new("resources").join("bin").join("qdrant.exe");
    let rel = Path::new("resources").join("qdrant").join("qdrant.exe");
    let mut out: Vec<PathBuf> = Vec::new();

    // 1) Tauri 的资源目录（安装版把 resources 放在这里）
    if let Some(dir) = resource_dir {
        out.push(dir.join(&rel_new));
        out.push(dir.join("bin").join("qdrant.exe"));
        out.push(dir.join(&rel));
        // 有些打包方式会把 resources 的内容平铺到资源根
        out.push(dir.join("qdrant.exe"));
    }

    // 2) 可执行文件同级（便携版最可靠）
    if let Some(dir) = exe_dir {
        out.push(dir.join(&rel_new));
        out.push(dir.join(&rel));
        out.push(dir.join("resources").join("qdrant.exe"));
        out.push(dir.join("qdrant.exe"));
    }

    // 3) 当前工作目录（有时从别的目录启动）
    if let Ok(cwd) = std::env::current_dir() {
        out.push(cwd.join(&rel_new));
        out.push(cwd.join(&rel));
        out.push(cwd.join("src-tauri").join(&rel_new));
        out.push(cwd.join("src-tauri").join(&rel));
    }

    // 4) 源码树（开发时用）
    out.push(manifest_dir.join(&rel_new));
    out.push(manifest_dir.join(&rel));

    // 统一剥掉 \?\ 前缀，再按顺序去重
    let mut out: Vec<PathBuf> = out.into_iter().map(strip_verbatim).collect();
    let mut seen = std::collections::HashSet::new();
    out.retain(|p| seen.insert(p.clone()));
    out
}

impl QdrantManager {
    pub fn new() -> Self {
        Self {
            child: Mutex::new(None),
            port: AtomicU16::new(DEFAULT_PORT),
            started: AtomicBool::new(false),
        }
    }

    /// 找到随包附带的 qdrant.exe。
    ///
    /// 开发时读 `src-tauri/resources/`，打包后读安装目录的 resources。
    pub fn binary_path(app: &AppHandle) -> Option<PathBuf> {
        Self::diagnose(app).0
    }

    /// 返回 (找到的路径, 找过的所有候选)。
    ///
    /// 分开返回是为了让「找不到」时能说清楚去过哪儿 ——
    /// 便携版、安装版、开发版的资源目录各不相同，
    /// 光说「缺失」没法排查。
    pub fn diagnose(app: &AppHandle) -> (Option<PathBuf>, Vec<String>) {
        let resource_dir = app.path().resource_dir().ok();
        let exe_dir = std::env::current_exe()
            .ok()
            .and_then(|p| p.parent().map(|d| d.to_path_buf()));

        let candidates = build_candidates(
            resource_dir.as_deref(),
            exe_dir.as_deref(),
            Path::new(env!("CARGO_MANIFEST_DIR")),
        );

        let tried: Vec<String> = candidates.iter().map(|p| p.display().to_string()).collect();
        for cand in candidates {
            if cand.is_file() {
                return (Some(cand), tried);
            }
        }
        (None, tried)
    }

    /// Qdrant 的存储目录。
    ///
    /// 放在**数据根目录**下（`<root>/qdrant`），而不是固定的 app_data_dir ——
    /// 这样用户迁移数据目录时，向量库跟着一起搬，不会留在原地变成孤儿。
    fn storage_dir(app: &AppHandle) -> PathBuf {
        if let Some(state) = app.try_state::<crate::AppState>() {
            let root = state.root.lock().map(|g| g.clone()).unwrap_or_default();
            if !root.as_os_str().is_empty() {
                return root.join("qdrant");
            }
        }
        app.path()
            .app_data_dir()
            .unwrap_or_else(|_| std::env::temp_dir())
            .join("qdrant")
    }

    pub fn start(&self, app: &AppHandle, port: u16) -> Result<QdrantStatus, String> {
        // 已经在跑而且端口没变，直接返回
        if self.started.load(Ordering::SeqCst) {
            let cur = self.port.load(Ordering::SeqCst);
            if cur == port && http_ok(cur) {
                return Ok(self.status(app));
            }
            let _ = self.stop();
        }

        let bin = Self::binary_path(app)
            .ok_or_else(|| "安装包内没有找到 qdrant.exe，请重新安装".to_string())?;
        let storage = Self::storage_dir(app);
        std::fs::create_dir_all(&storage)
            .map_err(|e| format!("创建 Qdrant 数据目录失败：{e}"))?;

        // 端口被占（可能是上次没退干净的僵尸进程）时先探一下是不是我们自己的
        if http_ok(port) {
            return Err(format!(
                "端口 {port} 已被占用，可能已有一个 Qdrant 在运行"
            ));
        }

        let mut cmd = Command::new(&bin);
    cmd.quiet();
        cmd.env("QDRANT__STORAGE__STORAGE_PATH", &storage)
            .env("QDRANT__SERVICE__HTTP_PORT", port.to_string())
            .env("QDRANT__SERVICE__GRPC_PORT", (port + 1).to_string())
            .env("QDRANT__TELEMETRY_DISABLED", "true")
            .env("QDRANT__LOG_LEVEL", "warn")
            // 只监听本机，绝不对外暴露
            .env("QDRANT__SERVICE__HOST", "127.0.0.1")
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .stdin(Stdio::null());

        #[cfg(windows)]
        {
            // CREATE_NO_WINDOW：不然会闪一个黑框
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x0800_0000);
        }

        let child = cmd
            .spawn()
            .map_err(|e| format!("启动 Qdrant 失败：{e}"))?;

        *self.child.lock().unwrap() = Some(child);
        self.port.store(port, Ordering::SeqCst);
        self.started.store(true, Ordering::SeqCst);

        // 等待就绪，最多 30 秒（首次启动要建目录结构）
        for _ in 0..120 {
            if http_ok(port) {
                return Ok(self.status(app));
            }
            std::thread::sleep(std::time::Duration::from_millis(250));
        }

        let _ = self.stop();
        Err("Qdrant 启动超时（30 秒内没有就绪）".into())
    }

    pub fn stop(&self) -> Result<(), String> {
        let mut guard = self.child.lock().unwrap();
        if let Some(mut child) = guard.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
        self.started.store(false, Ordering::SeqCst);
        Ok(())
    }

    /// 当前使用的 HTTP 端口
    pub fn port(&self) -> u16 {
        self.port.load(Ordering::SeqCst)
    }

    pub fn is_running(&self) -> bool {
        let port = self.port.load(Ordering::SeqCst);
        self.started.load(Ordering::SeqCst) && http_ok(port)
    }

    pub fn status(&self, app: &AppHandle) -> QdrantStatus {
        let port = self.port.load(Ordering::SeqCst);
        let (bin, searched) = Self::diagnose(app);
        let running = self.is_running();

        let (version, collections, points) = if running {
            probe(port)
        } else {
            (String::new(), 0, 0)
        };

        QdrantStatus {
            running,
            port,
            binary_found: bin.is_some(),
            binary_path: bin.map(|p| p.display().to_string()).unwrap_or_default(),
            searched,
            storage_path: Self::storage_dir(app).display().to_string(),
            version,
            collections,
            points,
        }
    }
}

/// GET /readyz —— Qdrant 就绪探针
pub fn http_ok(port: u16) -> bool {
    crate::outbound::agent().get(&format!("http://127.0.0.1:{port}/readyz"))
        .timeout(std::time::Duration::from_secs(2))
        .call()
        .map(|r| r.status() == 200)
        .unwrap_or(false)
}

/// 读取版本、集合数、点位总数
fn probe(port: u16) -> (String, u64, u64) {
    let mut version = String::new();
    let mut collections = 0u64;
    let mut points = 0u64;

    if let Ok(resp) = crate::outbound::agent().get(&format!("http://127.0.0.1:{port}/"))
        .timeout(std::time::Duration::from_secs(3))
        .call()
    {
        if let Ok(v) = resp.into_json::<serde_json::Value>() {
            version = v
                .get("version")
                .and_then(|x| x.as_str())
                .unwrap_or("")
                .to_string();
        }
    }

    if let Ok(resp) = crate::outbound::agent().get(&format!("http://127.0.0.1:{port}/collections"))
        .timeout(std::time::Duration::from_secs(3))
        .call()
    {
        if let Ok(v) = resp.into_json::<serde_json::Value>() {
            if let Some(list) = v
                .get("result")
                .and_then(|r| r.get("collections"))
                .and_then(|c| c.as_array())
            {
                collections = list.len() as u64;
                // 每个集合的点位数要单独查，只查前 20 个避免拖慢
                for c in list.iter().take(20) {
                    if let Some(name) = c.get("name").and_then(|n| n.as_str()) {
                        let url = format!("http://127.0.0.1:{port}/collections/{name}");
                        if let Ok(r) = crate::outbound::agent().get(&url)
                            .timeout(std::time::Duration::from_secs(2))
                            .call()
                        {
                            if let Ok(j) = r.into_json::<serde_json::Value>() {
                                points += j
                                    .get("result")
                                    .and_then(|x| x.get("points_count"))
                                    .and_then(|x| x.as_u64())
                                    .unwrap_or(0);
                            }
                        }
                    }
                }
            }
        }
    }

    (version, collections, points)
}

// ───────────────────────────── Qdrant 客户端 ─────────────────────────────
//
// 只实现记忆/知识库需要的四个操作，不追求覆盖 Qdrant 全 API。
// 全部走 HTTP REST，避免再引一个 gRPC 依赖。

pub const MEMORY_COLLECTION: &str = "remindai_memory";

fn http_put(url: &str, body: &serde_json::Value) -> Result<(), String> {
    match crate::outbound::agent().put(url)
        .timeout(std::time::Duration::from_secs(15))
        .set("Content-Type", "application/json")
        .send_json(body.clone())
    {
        Ok(r) if r.status() < 300 => Ok(()),
        Ok(r) => Err(format!("Qdrant PUT 返回 {}", r.status())),
        Err(e) => Err(format!("Qdrant PUT 失败：{e}")),
    }
}

fn http_post(url: &str, body: &serde_json::Value) -> Result<serde_json::Value, String> {
    match crate::outbound::agent().post(url)
        .timeout(std::time::Duration::from_secs(15))
        .set("Content-Type", "application/json")
        .send_json(body.clone())
    {
        Ok(r) => r
            .into_json::<serde_json::Value>()
            .map_err(|e| format!("Qdrant 响应不是 JSON：{e}")),
        Err(e) => Err(format!("Qdrant POST 失败：{e}")),
    }
}

/// 确保集合存在。维度变了就重建（换嵌入模型时会发生）。
pub fn ensure_collection(port: u16, dim: usize) -> Result<(), String> {
    let base = format!("http://127.0.0.1:{port}/collections/{MEMORY_COLLECTION}");

    // 已存在则检查维度
    if let Ok(resp) = crate::outbound::agent().get(&base)
        .timeout(std::time::Duration::from_secs(5))
        .call()
    {
        if resp.status() == 200 {
            if let Ok(v) = resp.into_json::<serde_json::Value>() {
                let cur = v
                    .get("result")
                    .and_then(|r| r.get("config"))
                    .and_then(|c| c.get("params"))
                    .and_then(|p| p.get("vectors"))
                    .and_then(|x| x.get("size"))
                    .and_then(|x| x.as_u64())
                    .unwrap_or(0);
                if cur as usize == dim {
                    return Ok(());
                }
                // 维度不匹配：旧向量对这个嵌入模型没用了，重建
                let _ = crate::outbound::agent().delete(&base)
                    .timeout(std::time::Duration::from_secs(10))
                    .call();
            }
        }
    }

    http_put(
        &base,
        &serde_json::json!({
            "vectors": { "size": dim, "distance": "Cosine" }
        }),
    )
}

/// 写入或更新一个点
pub fn upsert_point(
    port: u16,
    id: i64,
    vector: &[f32],
    payload: serde_json::Value,
) -> Result<(), String> {
    let url = format!(
        "http://127.0.0.1:{}/collections/{}/points?wait=true",
        port, MEMORY_COLLECTION
    );
    http_put(
        &url,
        &serde_json::json!({
            "points": [{ "id": id, "vector": vector, "payload": payload }]
        }),
    )
}

/// 按 scope 过滤的向量检索，返回 (id, score)
pub fn search(
    port: u16,
    vector: &[f32],
    scope: &str,
    limit: usize,
) -> Result<Vec<(i64, f32)>, String> {
    let url = format!(
        "http://127.0.0.1:{}/collections/{}/points/search",
        port, MEMORY_COLLECTION
    );
    let resp = http_post(
        &url,
        &serde_json::json!({
            "vector": vector,
            "limit": limit,
            "with_payload": false,
            "filter": {
                "must": [{ "key": "scope", "match": { "value": scope } }]
            }
        }),
    )?;

    let mut out = Vec::new();
    if let Some(arr) = resp.get("result").and_then(|r| r.as_array()) {
        for hit in arr {
            let id = hit.get("id").and_then(|x| x.as_i64()).unwrap_or(0);
            let score = hit.get("score").and_then(|x| x.as_f64()).unwrap_or(0.0) as f32;
            if id != 0 {
                out.push((id, score));
            }
        }
    }
    Ok(out)
}

/// 删掉一个点
pub fn delete_point(port: u16, id: i64) -> Result<(), String> {
    let url = format!(
        "http://127.0.0.1:{}/collections/{}/points/delete?wait=true",
        port, MEMORY_COLLECTION
    );
    http_post(&url, &serde_json::json!({ "points": [id] })).map(|_| ())
}

/// 清空某个 scope 的全部点
pub fn delete_scope(port: u16, scope: &str) -> Result<(), String> {
    let url = format!(
        "http://127.0.0.1:{}/collections/{}/points/delete?wait=true",
        port, MEMORY_COLLECTION
    );
    http_post(
        &url,
        &serde_json::json!({
            "filter": { "must": [{ "key": "scope", "match": { "value": scope } }] }
        }),
    )
    .map(|_| ())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn default_port_is_not_qdrant_default() {
        // 用 6333 会和用户自己跑的 Qdrant 撞车
        assert_ne!(DEFAULT_PORT, 6333);
    }

    #[test]
    fn http_ok_false_on_dead_port() {
        assert!(!http_ok(1));
    }

    #[test]
    fn new_manager_is_not_running() {
        let m = QdrantManager::new();
        assert!(!m.is_running());
        assert_eq!(m.port.load(Ordering::SeqCst), DEFAULT_PORT);
    }

    #[test]
    fn bundled_binary_exists_in_source_tree() {
        // 二进制已经随仓库提供，构建机上也应当能找到
        // 所有内置可执行文件统一在 resources/bin/ 下
        let p = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("resources")
            .join("bin")
            .join("qdrant.exe");
        assert!(p.is_file(), "缺少 resources/bin/qdrant.exe：{}", p.display());
    }

    /// 真实联调：起一个临时 Qdrant，写入向量再检索回来。
    ///
    /// 二进制缺失或端口被占时自动跳过（不假失败）——
    /// 它验证的是「随包二进制可用 + 客户端协议正确」这两件事，
    /// 只有真的跑过才算数。
    #[test]
    fn live_roundtrip_upsert_and_search() {
        let bin = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("resources")
            .join("qdrant")
            .join("qdrant.exe");
        if !bin.is_file() {
            eprintln!("跳过：没有 qdrant.exe");
            return;
        }

        let port: u16 = 16433;
        if http_ok(port) {
            eprintln!("跳过：端口 {port} 已被占用");
            return;
        }

        let dir = std::env::temp_dir().join(format!("qdrant-test-{}", std::process::id()));
        let _ = std::fs::create_dir_all(&dir);

        let mut cmd = Command::new(&bin);
    cmd.quiet();
        cmd.env("QDRANT__STORAGE__STORAGE_PATH", &dir)
            .env("QDRANT__SERVICE__HTTP_PORT", port.to_string())
            .env("QDRANT__SERVICE__GRPC_PORT", (port + 1).to_string())
            .env("QDRANT__SERVICE__HOST", "127.0.0.1")
            .env("QDRANT__TELEMETRY_DISABLED", "true")
            .env("QDRANT__LOG_LEVEL", "error")
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x0800_0000);
        }

        let mut child = match cmd.spawn() {
            Ok(c) => c,
            Err(e) => {
                eprintln!("跳过：起不来 {e}");
                return;
            }
        };

        // 等就绪
        let mut ready = false;
        for _ in 0..120 {
            if http_ok(port) {
                ready = true;
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(250));
        }

        if ready {
            let dim = 4;
            assert!(ensure_collection(port, dim).is_ok(), "建集合失败");

            // 三个向量：两个落在同一 scope，一个在别处
            let a = [1.0f32, 0.0, 0.0, 0.0];
            let b = [0.9f32, 0.1, 0.0, 0.0];
            let c = [0.0f32, 1.0, 0.0, 0.0];

            assert!(upsert_point(port, 1, &a, serde_json::json!({"scope":"s1"})).is_ok());
            assert!(upsert_point(port, 2, &b, serde_json::json!({"scope":"s1"})).is_ok());
            assert!(upsert_point(port, 3, &c, serde_json::json!({"scope":"s2"})).is_ok());

            // Qdrant 写入是异步索引，给一点时间
            std::thread::sleep(std::time::Duration::from_millis(800));

            let hits = search(port, &a, "s1", 5).unwrap_or_default();
            assert!(!hits.is_empty(), "检索没有结果，说明写入或查询有问题");

            // scope 过滤必须生效：s2 的 id=3 不能出现
            assert!(
                hits.iter().all(|(id, _)| *id != 3),
                "scope 过滤失效，检索到了别的工作区的记忆"
            );

            // 删掉 scope=s1 后应查不到
            assert!(delete_scope(port, "s1").is_ok());
            std::thread::sleep(std::time::Duration::from_millis(500));
            let after = search(port, &a, "s1", 5).unwrap_or_default();
            assert!(after.is_empty(), "按 scope 清空后仍有残留");

            // 集合确实建出来了
            let (_, collections, _) = probe(port);
            assert!(collections >= 1, "集合数应为 1");
        }

        let _ = child.kill();
        let _ = child.wait();
        let _ = std::fs::remove_dir_all(&dir);

        assert!(ready, "Qdrant 30 秒内没有就绪");
    }

    #[test]
    fn candidates_cover_all_layouts() {
        let res = Path::new("C:/app/resources_root");
        let exe = Path::new("C:/app");
        let man = Path::new("C:/src/src-tauri");

        let c = build_candidates(Some(res), Some(exe), man);
        let s: Vec<String> = c.iter().map(|p| p.display().to_string().replace('\\', "/")).collect();

        // 资源目录
        assert!(s.iter().any(|x| x.ends_with("resources_root/resources/qdrant/qdrant.exe")));
        // 便携版：exe 同级
        assert!(s.iter().any(|x| x.ends_with("app/resources/qdrant/qdrant.exe")));
        // 开发：源码树
        assert!(s.iter().any(|x| x.ends_with("src-tauri/resources/qdrant/qdrant.exe")));
    }

    #[test]
    fn candidates_dedup_keeps_order() {
        let c = build_candidates(Some(Path::new("C:/a")), Some(Path::new("C:/a")), Path::new("C:/a"));
        let n = c.len();
        let uniq: std::collections::HashSet<_> = c.iter().collect();
        assert_eq!(n, uniq.len(), "候选里有重复路径");
    }

    #[test]
    fn candidates_work_with_missing_dirs() {
        // resource_dir / exe_dir 拿不到时也不能崩，且必须仍然包含源码树候选
        let c = build_candidates(None, None, Path::new("C:/src/src-tauri"));
        assert!(!c.is_empty());
        assert!(
            c.iter()
                .any(|p| p.display().to_string().contains("src-tauri")),
            "缺少源码树候选：{:?}",
            c
        );
    }

    #[test]
    fn source_tree_candidate_really_exists() {
        // 这一条最直接：源码树里的候选必须真的能找到文件
        let man = Path::new(env!("CARGO_MANIFEST_DIR"));
        let c = build_candidates(None, None, man);
        assert!(
            c.iter().any(|p| p.is_file()),
            "源码树里的候选找不到 qdrant.exe：{:?}",
            c
        );
    }

    #[test]
    fn stop_without_start_is_ok() {
        let m = QdrantManager::new();
        assert!(m.stop().is_ok());
    }
}
