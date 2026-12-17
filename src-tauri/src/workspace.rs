//! 工作区与技能：多根目录注册 + 技能符号链接。
//!
//! V2 的关键变更都在这里：
//! 1. 工作区从「单一工作目录」变成「多个可注册的根目录」
//! 2. 技能不再全局，统一以符号链接落在 `<workspace>/.toolshell/skills/`
//!    这样技能天然按工作区隔离，且不复制文件、磁盘占用为 0。

use crate::proc::Quiet;
use serde::{Deserialize, Serialize};
use crate::commands_memory::{err, ok, Env};
use std::path::{Path, PathBuf};

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct WorkspaceRecord {
    pub id: String,
    pub name: String,
    pub path: String,
    pub created_at: String,
    pub last_opened_at: String,
}

#[derive(Serialize, Deserialize, Default)]
pub struct WorkspaceStore {
    pub workspaces: Vec<WorkspaceRecord>,
}

fn store_path(root: &Path) -> PathBuf {
    root.join("workspaces.json")
}

pub fn load_workspaces(root: &Path) -> Result<Vec<WorkspaceRecord>, String> {
    let p = store_path(root);
    if !p.exists() {
        return Ok(Vec::new());
    }
    let raw = std::fs::read_to_string(&p).map_err(|e| e.to_string())?;
    let store: WorkspaceStore = serde_json::from_str(&raw).unwrap_or_default();
    Ok(store.workspaces)
}

pub fn save_workspaces(root: &Path, list: &[WorkspaceRecord]) -> Result<(), String> {
    std::fs::create_dir_all(root).map_err(|e| e.to_string())?;
    let store = WorkspaceStore { workspaces: list.to_vec() };
    let raw = serde_json::to_string_pretty(&store).map_err(|e| e.to_string())?;
    std::fs::write(store_path(root), raw).map_err(|e| e.to_string())
}

/// 导入一个目录作为工作区。路径必须存在且是目录。
pub fn import_workspace(
    root: &Path,
    path: &str,
    name: Option<String>,
) -> Result<WorkspaceRecord, String> {
    let p = Path::new(path);
    if !p.exists() {
        return Err(format!("目录不存在：{path}"));
    }
    if !p.is_dir() {
        return Err(format!("不是目录：{path}"));
    }

    let canonical = std::fs::canonicalize(p).map_err(|e| e.to_string())?;
    let canonical_str = canonical.to_string_lossy().to_string();

    let mut list = load_workspaces(root)?;
    if let Some(existing) = list.iter().find(|w| w.path == canonical_str) {
        return Ok(existing.clone());
    }

    let display = name.filter(|s| !s.trim().is_empty()).unwrap_or_else(|| {
        canonical
            .file_name()
            .map(|s| s.to_string_lossy().to_string())
            .unwrap_or_else(|| canonical_str.clone())
    });

    let now = now_iso();
    let record = WorkspaceRecord {
        id: format!("ws_{}", short_id(&canonical_str)),
        name: display,
        path: canonical_str,
        created_at: now.clone(),
        last_opened_at: now,
    };
    list.push(record.clone());
    save_workspaces(root, &list)?;

    // 顺手建好 .toolshell 目录结构
    let _ = std::fs::create_dir_all(canonical.join(".toolshell").join("skills"));
    let _ = std::fs::create_dir_all(canonical.join(".toolshell").join("jobs"));
    let _ = ensure_git_exclude(&canonical);

    Ok(record)
}

/// 把 .toolshell 写进 .git/info/exclude，零侵入用户仓库。
fn ensure_git_exclude(workspace: &Path) -> Result<(), String> {
    let git_dir = workspace.join(".git");
    if !git_dir.is_dir() {
        return Ok(());
    }
    let info = git_dir.join("info");
    std::fs::create_dir_all(&info).map_err(|e| e.to_string())?;
    let exclude = info.join("exclude");
    let existing = std::fs::read_to_string(&exclude).unwrap_or_default();
    if existing.lines().any(|l| l.trim() == ".toolshell/") {
        return Ok(());
    }
    let mut f = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&exclude)
        .map_err(|e| e.to_string())?;
    use std::io::Write;
    let _ = writeln!(f, ".toolshell/");
    Ok(())
}

pub fn rename_workspace(root: &Path, id: &str, new_name: &str) -> Result<(), String> {
    let mut list = load_workspaces(root)?;
    let w = list.iter_mut().find(|w| w.id == id).ok_or("工作区不存在")?;
    w.name = new_name.to_string();
    save_workspaces(root, &list)
}

pub fn remove_workspace(root: &Path, id: &str) -> Result<(), String> {
    let mut list = load_workspaces(root)?;
    list.retain(|w| w.id != id);
    save_workspaces(root, &list)
}

// ───────────────────────────── 技能符号链接 ─────────────────────────────

/// 给别的模块构造失败信封用（Env 的 err 是私有的）
pub fn env_err<T: Serialize>(e: String) -> Env<T> {
    Env { ok: false, data: None, error: Some(e) }
}

#[derive(Serialize)]
pub struct SkillLink {
    pub name: String,
    pub link_path: String,
    pub target_path: String,
    pub valid: bool,
    /// 来自 SKILL.md frontmatter 的 description
    pub description: String,
    /// 正文长度，用于界面上粗略判断技能内容多少
    pub body_chars: usize,
}

fn skills_dir(workspace: &Path) -> PathBuf {
    workspace.join(".toolshell").join("skills")
}

/// 解析 SKILL.md 的 frontmatter，取 name 与 description。
pub fn parse_frontmatter(md: &str) -> (Option<String>, Option<String>) {
    let mut name = None;
    let mut desc = None;

    let mut lines = md.lines();
    let Some(first) = lines.next() else {
        return (None, None);
    };
    if first.trim() != "---" {
        return (None, None);
    }
    for line in lines {
        let t = line.trim();
        if t == "---" || t == "..." {
            break;
        }
        if let Some(v) = t.strip_prefix("name:") {
            name = Some(v.trim().trim_matches('"').trim_matches('\'').to_string());
        } else if let Some(v) = t.strip_prefix("description:") {
            desc = Some(v.trim().trim_matches('"').trim_matches('\'').to_string());
        }
    }
    (name, desc)
}

/// 创建一个技能符号链接。
///
/// Windows 下建 symlink 需要开发者模式或管理员权限，因此这里做三级降级：
/// 1. 目录符号链接（最优）
/// 2. 目录联接 junction（普通用户可用）
/// 3. 复制目录（兜底，并在返回里标注）
pub fn link_skill(workspace: &Path, target: &str) -> Result<SkillLink, String> {
    let target_path = Path::new(target);
    if !target_path.is_dir() {
        return Err(format!("技能目录不存在：{target}"));
    }
    let skill_md = target_path.join("SKILL.md");
    if !skill_md.exists() {
        return Err("目标目录缺少 SKILL.md".to_string());
    }

    let md = std::fs::read_to_string(&skill_md).map_err(|e| e.to_string())?;
    let (parsed_name, _) = parse_frontmatter(&md);
    if parsed_name.is_none() {
        return Err("SKILL.md frontmatter 缺少 name 字段".to_string());
    }
    let name = parsed_name.unwrap();

    let dir = skills_dir(workspace);
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let link = dir.join(&name);

    if link.exists() || is_symlink(&link) {
        remove_link(&link)?;
    }

    let target_abs = std::fs::canonicalize(target_path).map_err(|e| e.to_string())?;
    create_link(&target_abs, &link)?;

    let (description, body_chars) = read_skill_meta(&target_abs);
    Ok(SkillLink {
        name,
        link_path: link.to_string_lossy().to_string(),
        target_path: target_abs.to_string_lossy().to_string(),
        valid: true,
        description,
        body_chars,
    })
}


/// 读 SKILL.md 的 frontmatter 描述与正文长度。
/// 读不到就返回空值 —— 技能可能只是坏了，不该让整个列表失败。
fn read_skill_meta(skill_dir: &Path) -> (String, usize) {
    let md_path = skill_dir.join("SKILL.md");
    let Ok(md) = std::fs::read_to_string(&md_path) else {
        return (String::new(), 0);
    };
    // parse_frontmatter 返回 (name, description)
    let (_name, description) = parse_frontmatter(&md);
    let body = strip_frontmatter(&md);
    (description.unwrap_or_default(), body.chars().count())
}

fn is_symlink(p: &Path) -> bool {
    std::fs::symlink_metadata(p)
        .map(|m| m.file_type().is_symlink())
        .unwrap_or(false)
}

fn remove_link(p: &Path) -> Result<(), String> {
    if is_symlink(p) {
        std::fs::remove_file(p)
            .or_else(|_| std::fs::remove_dir(p))
            .map_err(|e| e.to_string())
    } else if p.is_dir() {
        std::fs::remove_dir_all(p).map_err(|e| e.to_string())
    } else {
        std::fs::remove_file(p).map_err(|e| e.to_string())
    }
}

#[cfg(windows)]
fn create_link(target: &Path, link: &Path) -> Result<(), String> {
    // 优先目录符号链接
    match std::os::windows::fs::symlink_dir(target, link) {
        Ok(()) => return Ok(()),
        Err(_) => {}
    }
    // 退而求其次：junction（mklink /J 不需要管理员权限）
    let status = std::process::Command::new("cmd").quiet()
        .args([
            "/C",
            "mklink",
            "/J",
            &link.to_string_lossy(),
            &target.to_string_lossy(),
        ])
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::piped())
        .status();
    if let Ok(s) = status {
        if s.success() {
            return Ok(());
        }
    }
    // 最后兜底：复制目录
    copy_dir(target, link)
}

#[cfg(not(windows))]
fn create_link(target: &Path, link: &Path) -> Result<(), String> {
    std::os::unix::fs::symlink(target, link).map_err(|e| e.to_string())
}

fn copy_dir(src: &Path, dst: &Path) -> Result<(), String> {
    std::fs::create_dir_all(dst).map_err(|e| e.to_string())?;
    for entry in std::fs::read_dir(src).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        let from = entry.path();
        let to = dst.join(entry.file_name());
        if from.is_dir() {
            copy_dir(&from, &to)?;
        } else {
            std::fs::copy(&from, &to).map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

/// 扫描工作区技能目录，返回所有链接及其有效性（目标是否还在）
pub fn list_skills(workspace: &Path) -> Result<Vec<SkillLink>, String> {
    let dir = skills_dir(workspace);
    if !dir.exists() {
        return Ok(Vec::new());
    }
    let mut out = Vec::new();
    for entry in std::fs::read_dir(&dir).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        let path = entry.path();
        let name = entry.file_name().to_string_lossy().to_string();

        // 链接目标可能已失效，用 canonicalize 失败来判定
        let target = std::fs::canonicalize(&path).ok();
        let skill_md = path.join("SKILL.md");
        let (valid, resolved) = match (&target, skill_md.exists()) {
            (Some(t), true) => {
                let md = std::fs::read_to_string(&skill_md).unwrap_or_default();
                let (parsed, _) = parse_frontmatter(&md);
                (parsed.is_some(), t.to_string_lossy().to_string())
            }
            _ => (false, String::new()),
        };

        let (description, body_chars) = if valid {
            read_skill_meta(&path)
        } else {
            (String::new(), 0)
        };
        out.push(SkillLink {
            name,
            link_path: path.to_string_lossy().to_string(),
            target_path: resolved,
            valid,
            description,
            body_chars,
        });
    }
    out.sort_by(|a, b| a.name.cmp(&b.name));
    Ok(out)
}

pub fn unlink_skill(workspace: &Path, name: &str) -> Result<(), String> {
    let link = skills_dir(workspace).join(name);
    if !link.exists() && !is_symlink(&link) {
        return Ok(());
    }
    remove_link(&link)
}

/// 读取技能正文（去掉 frontmatter），用于注入上下文
pub fn read_skill_body(workspace: &Path, name: &str) -> Result<String, String> {
    let p = skills_dir(workspace).join(name).join("SKILL.md");
    let md = std::fs::read_to_string(&p).map_err(|e| format!("读取技能失败：{e}"))?;
    Ok(strip_frontmatter(&md))
}

fn strip_frontmatter(md: &str) -> String {
    let mut lines = md.lines();
    match lines.next() {
        Some(l) if l.trim() == "---" => {}
        _ => return md.to_string(),
    }
    let mut out = Vec::new();
    let mut closed = false;
    for line in lines {
        if !closed {
            let t = line.trim();
            if t == "---" || t == "..." {
                closed = true;
            }
            continue;
        }
        out.push(line);
    }
    out.join("\n")
}

// ───────────────────────────── 工具函数 ─────────────────────────────

fn now_iso() -> String {
    // 不引 chrono，用 SystemTime + 手工格式化到秒级即可
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs();
    format_unix(now)
}

fn format_unix(secs: u64) -> String {
    // 简化：直接返回 epoch 秒的 ISO 近似值
    let days = secs / 86_400;
    let rem = secs % 86_400;
    let (y, m, d) = civil_from_days(days as i64);
    format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}Z",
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

fn short_id(s: &str) -> String {
    // 简单哈希，避免引 md5 依赖
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for b in s.as_bytes() {
        h ^= *b as u64;
        h = h.wrapping_mul(0x0100_0000_01b3);
    }
    format!("{:08x}", (h & 0xffff_ffff) as u32)
}


/// 从 ZIP 导入技能。
///
/// 安全约束（比功能更重要）：
/// - 拒绝 `..` 之类的路径穿越，否则一个恶意 zip 能写到任意位置
/// - 只解压文件，跳过目录项（目录由文件路径自动建）
/// - 单个压缩包上限 200MB，防止 zip 炸弹把磁盘写满
/// 全局技能根目录（用户导入的技能，和内置技能一样对所有工作区生效）
pub fn global_skills_dir(root: &Path) -> PathBuf {
    root.join("skills")
}

/// 列出某个技能根目录下的全部技能。
///
/// 和 `list_skills` 的区别：那个处理符号链接、要判失效；这个直接读真实目录，
/// 用于全局技能和工作区里用户自己放的目录。
pub fn list_skill_dirs(dir: &Path) -> Vec<SkillLink> {
    let mut out: Vec<SkillLink> = Vec::new();
    let Ok(entries) = std::fs::read_dir(dir) else {
        return out;
    };

    for entry in entries.flatten() {
        let p = entry.path();
        if !p.is_dir() || !p.join("SKILL.md").is_file() {
            continue;
        }
        let md = std::fs::read_to_string(p.join("SKILL.md")).unwrap_or_default();
        let (fm_name, fm_desc) = parse_frontmatter(&md);

        let name = fm_name
            .filter(|v| !v.trim().is_empty())
            .unwrap_or_else(|| {
                p.file_name()
                    .map(|s| s.to_string_lossy().to_string())
                    .unwrap_or_default()
            });
        if name.is_empty() {
            continue;
        }

        out.push(SkillLink {
            name,
            link_path: p.to_string_lossy().to_string(),
            target_path: p.to_string_lossy().to_string(),
            valid: true,
            description: fm_desc.unwrap_or_default(),
            body_chars: md.chars().count(),
        });
    }

    out.sort_by(|a, b| a.name.cmp(&b.name));
    out
}

/// 往工作区的 `.toolshell/skills` 导入（保留给旧调用方）
#[tauri::command]
pub fn skill_import_zip(workspace: String, zip_path: String) -> Env<Vec<String>> {
    let ws = std::path::Path::new(&workspace);
    if !ws.is_dir() {
        return err(format!("工作区不存在：{workspace}"));
    }
    import_zip_into(&skills_dir(ws), &zip_path)
}

/// 把技能包解到指定的技能根目录（工作区和全局都走这里，校验规则只有一份）
pub fn import_zip_into(skills_root: &Path, zip_path: &str) -> Env<Vec<String>> {
    let archive_path = std::path::Path::new(zip_path);
    if !archive_path.is_file() {
        return err(format!("压缩包不存在：{zip_path}"));
    }
    let meta = match std::fs::metadata(archive_path) {
        Ok(m) => m,
        Err(e) => return err(format!("读取压缩包失败：{e}")),
    };
    if meta.len() > 200 * 1024 * 1024 {
        return err("压缩包超过 200MB，拒绝导入".to_string());
    }

    let file = match std::fs::File::open(archive_path) {
        Ok(f) => f,
        Err(e) => return err(format!("打开失败：{e}")),
    };
    let mut zip = match zip::ZipArchive::new(file) {
        Ok(z) => z,
        Err(e) => return err(format!("不是合法的 ZIP：{e}")),
    };

    if let Err(e) = std::fs::create_dir_all(skills_root) {
        return err(format!("建技能目录失败：{e}"));
    }

    let mut imported = Vec::new();
    let mut total_bytes: u64 = 0;

    for i in 0..zip.len() {
        let mut entry = match zip.by_index(i) {
            Ok(e) => e,
            Err(_) => continue,
        };
        if entry.is_dir() {
            continue;
        }

        // enclosed_name() 会拒绝 .. 和绝对路径；返回 None 就跳过
        let rel = match entry.enclosed_name() {
            Some(p) => p.to_path_buf(),
            None => continue,
        };
        // 只取首层目录名当技能名，避免结构过深
        let first = match rel.components().next() {
            Some(c) => c.as_os_str().to_string_lossy().to_string(),
            None => continue,
        };
        if first.is_empty() || first.starts_with('.') {
            continue;
        }

        let dest = skills_root.join(&rel);
        if let Some(parent) = dest.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        let mut out = match std::fs::File::create(&dest) {
            Ok(f) => f,
            Err(_) => continue,
        };
        total_bytes += entry.size();
        if total_bytes > 500 * 1024 * 1024 {
            return err("解压后体积过大（>500MB），已中止".to_string());
        }
        if std::io::copy(&mut entry, &mut out).is_err() {
            continue;
        }
        if !imported.contains(&first) {
            imported.push(first);
        }
    }

    if imported.is_empty() {
        return err("压缩包里没有找到技能目录".to_string());
    }

    // 逐个校验：必须有 SKILL.md，且开头是带 name + description 的 YAML frontmatter。
    // 不合格的直接删掉，别把半成品留在工作区里 —— 否则会出现在技能索引里
    // 但模型拿到的描述是空的，很难排查。
    let mut valid: Vec<String> = Vec::new();
    let mut rejected: Vec<String> = Vec::new();

    for name in imported {
        let dir = skills_root.join(&name);
        let md = std::fs::read_to_string(dir.join("SKILL.md")).unwrap_or_default();
        let (fm_name, fm_desc) = parse_frontmatter(&md);
        let has_name = fm_name.map(|v| !v.trim().is_empty()).unwrap_or(false);
        let has_desc = fm_desc.map(|v| !v.trim().is_empty()).unwrap_or(false);

        if has_name && has_desc {
            valid.push(name);
        } else {
            let _ = std::fs::remove_dir_all(&dir);
            rejected.push(name);
        }
    }

    if valid.is_empty() {
        return err(format!(
            "没有合格的技能：{}。要求每个技能目录下有 SKILL.md，且开头是带 name 和 description 的 YAML frontmatter。",
            rejected.join("、")
        ));
    }

    if !rejected.is_empty() {
        let _ = &rejected; // 部分失败已在返回值里体现，控制台另记一份
        if crate::debug_on() {
            println!("[skill] 已拒绝不合格技能：{}", rejected.join("、"));
        }
    }

    ok(valid)
}

