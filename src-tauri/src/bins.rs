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
    app: AppHandle,
    workspace: String,
    pattern: String,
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
    let mut cmd = String::new();
    cmd.push_str("& ");
    cmd.push_str(&ps_quote(&rg.to_string_lossy()));
    cmd.push_str(" --json --max-filesize 4M --no-config");
    if case_insensitive.unwrap_or(false) {
        cmd.push_str(" -i");
    }
    if fixed_strings.unwrap_or(false) {
        cmd.push_str(" -F");
    }
    if let Some(c) = context {
        if c > 0 {
            cmd.push_str(&format!(" -C {}", c.min(10)));
        }
    }
    if let Some(g) = glob.as_deref() {
        if !g.trim().is_empty() {
            cmd.push_str(&format!(" -g {}", ps_quote(g)));
        }
    }
    // 常见的噪音目录直接跳过，省得每次都写进结果
    for skip in [
        "!node_modules",
        "!target",
        "!dist",
        "!.git",
        "!release",
        "!venv",
        "!__pycache__",
    ] {
        cmd.push_str(&format!(" -g {}", ps_quote(skip)));
    }
    cmd.push_str(&format!(" --max-count {}", max));
    cmd.push_str(&format!(" -- {}", ps_quote(&pattern)));
    cmd.push(' ');
    cmd.push_str(&ps_quote(&workspace));

    let ws = PathBuf::from(&workspace);
    let out = tauri::async_runtime::spawn_blocking(move || {
        crate::proc::exec(&ws, &cmd, 30_000)
    })
    .await;

    let exec = match out {
        Ok(Ok(v)) => v,
        Ok(Err(e)) => return err(e),
        Err(e) => return err(format!("搜索失败：{e}")),
    };

    if exec.exit_code != 0 && exec.exit_code != 1 {
        // rg 用 1 表示"没找到"，其它非 0 才是错误
        return err(format!(
            "rg 退出码 {}：{}",
            exec.exit_code,
            exec.stderr.trim().chars().take(400).collect::<String>()
        ));
    }

    let mut hits: Vec<RgHit> = Vec::new();
    for line in exec.stdout.lines() {
        let Ok(v) = serde_json::from_str::<serde_json::Value>(line) else {
            continue;
        };
        if v.get("type").and_then(|t| t.as_str()) != Some("match") {
            continue;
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
            .strip_prefix(&workspace)
            .map(|p| p.to_string_lossy().to_string())
            .unwrap_or(path);
        hits.push(RgHit {
            path: rel,
            line: lineno,
            text,
        });
        if hits.len() >= max {
            break;
        }
    }

    ok(serde_json::json!({
        "engine": "rg",
        "hits": hits,
        "count": hits.len(),
        "truncated": hits.len() >= max,
    }))
}

/// 用随包的 rtk 跑命令，输出已经过它的 token 压缩。
///
/// rtk 是「CLI 代理」：同样是 `ls` / `git status` / `test`，
/// 它输出的是压缩过的摘要（省 60~90% token）。凡是噪音大的命令都该走这里。
#[tauri::command]
pub async fn rtk_run(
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
    match tauri::async_runtime::spawn_blocking(move || crate::proc::exec(&ws, &full, ms)).await {
        Ok(Ok(v)) => ok(v),
        Ok(Err(e)) => err(e),
        Err(e) => err(format!("执行失败：{e}")),
    }
}
