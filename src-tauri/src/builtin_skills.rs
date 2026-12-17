//! 内置技能。
//!
//! 和「工作区技能」的区别：
//!   · 工作区技能 = 用户自己往 <工作区>/.toolshell/skills/ 丢的目录，只在该工作区生效
//!   · 内置技能   = 随软件分发，开关在设置里，开了就所有工作区都生效，不可删除
//!
//! 内置技能不放工作区，避免用户不小心删掉或改坏。

use std::path::{Path, PathBuf};
use tauri::Manager;

use crate::workspace::{parse_frontmatter, SkillLink};

/// 内置技能可能的存放位置（按优先级）。
///
/// 打包后资源在 resource_dir；开发期在 CARGO_MANIFEST_DIR 下的 resources。
/// 多列几个候选，免得换个打包方式就找不到。
pub fn roots(app: &tauri::AppHandle) -> Vec<PathBuf> {
    let mut out: Vec<PathBuf> = Vec::new();

    if let Ok(dir) = app.path().resource_dir() {
        out.push(dir.join("resources").join("skills"));
        out.push(dir.join("skills"));
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            out.push(dir.join("resources").join("skills"));
            out.push(dir.join("skills"));
        }
    }
    // 开发期兜底
    out.push(
        PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("resources")
            .join("skills"),
    );

    out
}

/// 某个内置技能的目录
pub fn find(app: &tauri::AppHandle, name: &str) -> Option<PathBuf> {
    if name.is_empty() || name.contains("..") || name.contains('/') || name.contains('\\') {
        return None;
    }
    for root in roots(app) {
        let dir = root.join(name);
        if dir.is_dir() {
            return Some(dir);
        }
    }
    None
}

fn read_meta(dir: &Path) -> (String, usize) {
    let md = std::fs::read_to_string(dir.join("SKILL.md")).unwrap_or_default();
    let (_, desc) = parse_frontmatter(&md);
    (desc.unwrap_or_default(), md.chars().count())
}

/// 列出全部内置技能。是否启用由前端按设置过滤 —— 这一层只管「有哪些」。
pub fn list(app: &tauri::AppHandle) -> Vec<SkillLink> {
    let mut seen: Vec<String> = Vec::new();
    let mut out: Vec<SkillLink> = Vec::new();

    for root in roots(app) {
        let Ok(entries) = std::fs::read_dir(&root) else {
            continue;
        };
        for entry in entries.flatten() {
            let dir = entry.path();
            if !dir.is_dir() {
                continue;
            }
            let dir_name = dir
                .file_name()
                .map(|s| s.to_string_lossy().to_string())
                .unwrap_or_default();
            if dir_name.is_empty() || seen.contains(&dir_name) {
                continue;
            }
            if !dir.join("SKILL.md").is_file() {
                continue;
            }
            seen.push(dir_name.clone());
            let (description, body_chars) = read_meta(&dir);
            out.push(SkillLink {
                name: dir_name,
                link_path: dir.to_string_lossy().to_string(),
                target_path: dir.to_string_lossy().to_string(),
                valid: true,
                description,
                body_chars,
            });
        }
    }

    out.sort_by(|a, b| a.name.cmp(&b.name));
    out
}

/// 读内置技能的 SKILL.md 正文
pub fn read_body(app: &tauri::AppHandle, name: &str) -> Result<String, String> {
    let dir = find(app, name).ok_or_else(|| format!("没有内置技能 {name}"))?;
    std::fs::read_to_string(dir.join("SKILL.md")).map_err(|e| format!("读取失败：{e}"))
}
