// 随包附带的外部可执行文件（resources/bin）。
//
// 为什么单独一个目录：qdrant / ripgrep / rtk 都是「本应用的内置工具」，
// 混在 resources 根下（比如 resources/qdrant/qdrant.exe）不好管理，
// 也容易和用户自己的安装冲突。统一放 bin/ 下按名字查找。
//
// 查找顺序和 qdrant 那套保持一致：资源目录 → exe 同级 → 源码树。

use serde::Serialize;
use std::path::{Path, PathBuf};
use tauri::{AppHandle, Manager};

use crate::{err, ok, ApiResult};

/// 在 resources/bin 下找某个可执行文件。
pub fn find(app: &AppHandle, file: &str) -> Option<PathBuf> {
    let mut out: Vec<PathBuf> = Vec::new();

    if let Ok(dir) = app.path().resource_dir() {
        out.push(dir.join("resources").join("bin").join(file));
        out.push(dir.join("bin").join(file));
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(d) = exe.parent() {
            out.push(d.join("resources").join("bin").join(file));
            out.push(d.join("bin").join(file));
        }
    }
    out.push(
        Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("resources")
            .join("bin")
            .join(file),
    );

    out.into_iter().find(|p| p.is_file())
}

pub fn rg_path(app: &AppHandle) -> Option<PathBuf> {
    find(app, if cfg!(windows) { "rg.exe" } else { "rg" })
}

pub fn rtk_path(app: &AppHandle) -> Option<PathBuf> {
    find(app, if cfg!(windows) { "rtk.exe" } else { "rtk" })
}

#[derive(Serialize)]
pub struct RgHit {
    pub path: String,
    pub line: u32,
    pub text: String,
}

/// PowerShell 单引号字符串：内部单引号翻倍即可，不做变量展开。
fn ps_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "''"))
}

/// 用随包的 ripgrep 搜索。
///
/// 比纯 Rust 实现快一个数量级，而且支持正则、多模式、glob 过滤、上下文行。
/// rg 缺失时返回错误，由前端回退到 fs_search（纯 Rust 实现）。
#[tauri::command]
pub async fn rg_search(
    job_id: Option<String>,
    app: AppHandle,
    workspace: String,
    pattern: String,
    path: Option<String>,
    glob: Option<String>,
    max_results: Option<usize>,
    case_insensitive: Option<bool>,
    fixed_strings: Option<bool>,
    context: Option<u32>,
) -> ApiResult<serde_json::Value> {
    let Some(rg) = rg_path(&app) else {
        return err("安装包内没有找到 rg.exe".to_string());
    };
    let max = max_results.unwrap_or(80).clamp(1, 500);
    // 直接传 argv，保留 rg 的 0 / 1 / 2，不让 PowerShell 合并退出码。
    let ws = PathBuf::from(&workspace);
    let mut args: Vec<String> = ["--json", "--max-filesize", "4M", "--no-config"]
        .into_iter()
        .map(String::from)
        .collect();
    if case_insensitive.unwrap_or(false) {
        args.push("-i".into());
    }
    if fixed_strings.unwrap_or(false) {
        args.push("-F".into());
    }
    if let Some(c) = context.filter(|n| *n > 0) {
        args.extend(["-C".into(), c.min(10).to_string()]);
    }
    if let Some(g) = glob.filter(|s| !s.trim().is_empty()) {
        args.extend(["-g".into(), g]);
    }
    for skip in [
        "!node_modules",
        "!target",
        "!dist",
        "!.git",
        "!release",
        "!venv",
        "!__pycache__",
    ] {
        args.extend(["-g".into(), skip.into()]);
    }
    // 多取一条才能区分“刚好命中 max 条”和“确实截断”。
    args.extend([
        "--max-count".into(),
        (max + 1).to_string(),
        "--".into(),
        pattern,
    ]);
    let out = tauri::async_runtime::spawn_blocking(move || {
        let target = search_target(&ws, path.as_deref().unwrap_or("."))?;
        args.push(target.to_string_lossy().into_owned());
        let job = crate::foreground::Job::register(job_id)?;
        crate::proc::exec_program_for(&job, &rg.to_string_lossy(), &args, 30_000)
    })
    .await;

    let exec = match out {
        Ok(Ok(v)) => v,
        Ok(Err(e)) => return err(e),
        Err(e) => return err(format!("搜索失败：{e}")),
    };

    summarize_search(exec, &workspace, max)
}

fn search_target(ws: &Path, relative: &str) -> Result<PathBuf, String> {
    let raw = Path::new(relative);
    if raw.has_root()
        || raw
            .components()
            .any(|c| matches!(c, std::path::Component::Prefix(_)))
    {
        return Err("path 请填写工作区内的相对路径".into());
    }
    let target = crate::fs_ops::resolve(ws, relative).map_err(|e| e.to_string())?;
    let root = ws
        .canonicalize()
        .map_err(|e| format!("无法打开工作区：{e}"))?;
    let real = target
        .canonicalize()
        .map_err(|e| format!("无法打开搜索路径 {relative}：{e}"))?;
    if !real.starts_with(root) || !(real.is_file() || real.is_dir()) {
        return Err("搜索目标必须是工作区内的文件或目录".into());
    }
    Ok(target)
}

fn summarize_search(
    exec: crate::proc::ExecOut,
    workspace: &str,
    max: usize,
) -> ApiResult<serde_json::Value> {
    if exec.timed_out {
        return err("rg 搜索超时，请缩小 path 或 glob 范围".into());
    }
    let mut truncated = exec.output_still_open;
    let mut hits: Vec<RgHit> = Vec::new();
    let mut context_lines: Vec<RgHit> = Vec::new();
    for line in exec.stdout.lines() {
        let Ok(v) = serde_json::from_str::<serde_json::Value>(line) else {
            truncated = true;
            continue;
        };
        let is_context = match v["type"].as_str() {
            Some("context") => true,
            Some("match") => false,
            _ => continue,
        };
        if !is_context && hits.len() >= max {
            truncated = true;
            break;
        }
        let data = &v["data"];
        let path = data["path"]["text"]
            .as_str()
            .map(|s| s.to_string())
            .unwrap_or_default();
        let lineno = data["line_number"].as_u64().unwrap_or(0) as u32;
        let text = data["lines"]["text"]
            .as_str()
            .map(|s| s.trim_end().to_string())
            .unwrap_or_default();
        let rel = Path::new(&path)
            .strip_prefix(workspace)
            .map(|p| p.to_string_lossy().to_string())
            .unwrap_or(path);
        let rows = if is_context {
            &mut context_lines
        } else {
            &mut hits
        };
        rows.push(RgHit {
            path: rel,
            line: lineno,
            text,
        });
    }
    let warning = exec.stderr.trim().chars().take(500).collect::<String>();
    let partial = !matches!(exec.exit_code, 0 | 1) || !warning.is_empty();
    if hits.is_empty() && (partial || truncated || exec.exit_code != 1) {
        return err(format!(
            "rg 搜索失败或输出不完整（exit {}）：{}。请检查路径、正则或缩小搜索范围",
            exec.exit_code, warning
        ));
    }
    let status = if partial {
        "partial"
    } else if truncated {
        "truncated"
    } else if hits.is_empty() {
        "no_match"
    } else {
        "success"
    };
    ok(serde_json::json!({
        "engine": "rg", "exit_code": exec.exit_code, "status": status,
        "context_lines": context_lines,
        "hits": hits, "count": hits.len(), "truncated": truncated, "stderr": warning,
    }))
}

#[cfg(test)]
mod search_tests {
    use super::*;
    const ROW: &str = r#"{"type":"match","data":{"path":{"text":"src/a.rs"},"line_number":1,"lines":{"text":"abc"}}}"#;

    fn output(code: i32, stdout: &str) -> crate::proc::ExecOut {
        crate::proc::ExecOut {
            stdout: stdout.into(),
            stderr: String::new(),
            exit_code: code,
            timed_out: false,
            duration_ms: 1,
            output_still_open: false,
        }
    }

    #[test]
    fn distinguishes_empty_search_errors_and_timeout() {
        let empty = summarize_search(output(1, ""), ".", 1).data.unwrap();
        assert_eq!(empty["status"], "no_match");
        assert_eq!(empty["exit_code"], 1);
        assert!(!summarize_search(output(2, ""), ".", 1).ok);
        let mut timeout = output(1, "");
        timeout.timed_out = true;
        assert!(!summarize_search(timeout, ".", 1).ok);
    }

    #[test]
    fn counts_only_matches_and_reports_incomplete_output() {
        let rows = format!("{}\n{ROW}", ROW.replace("match", "context"));
        let exact = summarize_search(output(0, &rows), ".", 1).data.unwrap();
        assert_eq!(exact["status"], "success");
        assert_eq!(exact["count"], 1);
        assert_eq!(exact["context_lines"][0]["text"], "abc");
        let extra = format!("{ROW}\n{ROW}");
        assert_eq!(
            summarize_search(output(0, &extra), ".", 1).data.unwrap()["status"],
            "truncated"
        );
        assert_eq!(
            summarize_search(output(2, ROW), ".", 1).data.unwrap()["status"],
            "partial"
        );
    }

    #[test]
    fn restricts_target_to_workspace() {
        let root = Path::new(env!("CARGO_MANIFEST_DIR"));
        assert!(search_target(root, "src").is_ok());
        assert!(search_target(root, "src/bins.rs").is_ok());
        assert!(search_target(root, "../package.json").is_err());
        assert!(search_target(root, "src/*.rs").is_err());
    }
}

/// 用随包的 rtk 跑命令，输出已经过它的 token 压缩。
///
/// rtk 是「CLI 代理」：同样是 `ls` / `git status` / `test`，
/// 它输出的是压缩过的摘要（省 60~90% token）。凡是噪音大的命令都该走这里。
#[tauri::command]
pub async fn rtk_run(
    job_id: Option<String>,
    app: AppHandle,
    workspace: String,
    command: String,
    timeout_ms: Option<u64>,
) -> ApiResult<crate::proc::ExecOut> {
    let Some(rtk) = rtk_path(&app) else {
        return err("安装包内没有找到 rtk.exe".to_string());
    };
    if command.trim().is_empty() {
        return err("command 不能为空".to_string());
    }
    // 把内置 bin 目录塞进子进程的 PATH：
    // rtk 的很多子命令是「代理原生命令」（rg / git / dotnet …），
    // 不注入 PATH 的话连我们自己带的 rg.exe 都找不到。
    let mut path_prefix = String::new();
    if let Some(dir) = rtk.parent() {
        path_prefix = format!(
            "$env:PATH = {} + [IO.Path]::PathSeparator + $env:PATH; ",
            ps_quote(&dir.to_string_lossy())
        );
    }
    let full = format!(
        "{}& {} {}",
        path_prefix,
        ps_quote(&rtk.to_string_lossy()),
        command.trim()
    );
    let ws = PathBuf::from(&workspace);
    let ms = timeout_ms.unwrap_or(120_000);
    match tauri::async_runtime::spawn_blocking(move || {
        let job = crate::foreground::Job::register(job_id)?;
        crate::proc::exec(&job, &ws, &full, ms)
    }).await {
        Ok(Ok(v)) => ok(v),
        Ok(Err(e)) => err(e),
        Err(e) => err(format!("执行失败：{e}")),
    }
}
