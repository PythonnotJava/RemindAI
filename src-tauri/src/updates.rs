//! Manual release checks. Use the installed app's version, independent of the HTTP identity.
use crate::commands_memory::{err, ok, Env};
use semver::Version;
use serde::{Deserialize, Serialize};
use std::time::Duration;

const LATEST: &str = "https://api.github.com/repos/PythonnotJava/RemindAI/releases/latest";
const RELEASES: &str = "https://github.com/PythonnotJava/RemindAI/releases";

#[derive(Serialize)]
pub struct UpdateInfo {
    current: String,
    latest: String,
    has_update: bool,
    changelog: String,
    url: String,
}

#[derive(Deserialize)]
struct Release {
    tag_name: String,
    body: Option<String>,
    #[serde(default)]
    draft: bool,
    #[serde(default)]
    prerelease: bool,
}

#[tauri::command]
pub async fn check_update(app: tauri::AppHandle) -> Env<UpdateInfo> {
    let current = app.package_info().version.clone();
    let task = tauri::async_runtime::spawn_blocking(move || {
        let release = fetch_release()?;
        update_info(&current, release)
    });
    match task.await {
        Ok(Ok(info)) => ok(info),
        Ok(Err(message)) => err(message),
        Err(e) => err(format!("检查更新任务异常：{e}")),
    }
}

fn fetch_release() -> Result<Release, String> {
    let response = crate::outbound::agent()
        .get(LATEST)
        .set("Accept", "application/vnd.github+json")
        .set("Cache-Control", "no-cache")
        .timeout(Duration::from_secs(12))
        .call()
        .map_err(|e| match e {
            ureq::Error::Status(429, _) => "GitHub 请求过于频繁，请稍后重试（HTTP 429）".to_owned(),
            ureq::Error::Status(403, r) if r.header("X-RateLimit-Remaining") == Some("0") => {
                "GitHub API 请求额度已用完，请稍后重试（HTTP 403）".to_owned()
            }
            ureq::Error::Status(404, _) => "GitHub 未找到公开的正式发布版本（HTTP 404）".to_owned(),
            other => format!("请求 GitHub 失败：{other}"),
        })?;
    response
        .into_json()
        .map_err(|e| format!("无法读取 GitHub 发布信息：{e}"))
}

fn parse_tag(tag: &str) -> Result<Version, String> {
    let tag = tag.trim();
    let bare = tag
        .strip_prefix('v')
        .or_else(|| tag.strip_prefix('V'))
        .unwrap_or(tag);
    // Older releases may use a shortened major or major.minor tag.
    let (core, suffix) = bare.split_at(bare.find(['-', '+']).unwrap_or(bare.len()));
    let padding = match core.split('.').count() {
        1 => ".0.0",
        2 => ".0",
        _ => "",
    };
    Version::parse(&format!("{core}{padding}{suffix}"))
        .map_err(|_| format!("无法识别 GitHub 发布标签「{tag}」"))
}

fn update_info(current: &Version, release: Release) -> Result<UpdateInfo, String> {
    let tag = release.tag_name.trim();
    let latest = parse_tag(tag)?;
    if release.draft || release.prerelease || !latest.pre.is_empty() {
        return Err("GitHub 未返回正式发布版本".to_owned());
    }
    Ok(UpdateInfo {
        current: current.to_string(),
        latest: latest.to_string(),
        has_update: latest.cmp_precedence(current).is_gt(),
        changelog: release.body.unwrap_or_default(),
        // Use the exact case of the validated tag on the project's own release page.
        url: format!("{RELEASES}/tag/{tag}"),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn check(current: &str, tag: &str) -> Result<UpdateInfo, String> {
        let release = serde_json::from_value(serde_json::json!({
            "tag_name": tag, "body": null, "html_url": "https://example.org/"
        }))
        .unwrap();
        update_info(&Version::parse(current).unwrap(), release)
    }

    #[test]
    fn published_uppercase_tag_works_and_keeps_its_url() {
        let result = check("2.0.0", "V2.0.1").unwrap();
        assert!(result.has_update);
        assert_eq!(result.latest, "2.0.1");
        assert_eq!(result.url, format!("{RELEASES}/tag/V2.0.1"));
        assert!(result.changelog.is_empty());
        assert!(!check("2.0.1", "V2.0.1").unwrap().has_update);
        assert!(check("2.0.1", "V2.0.2").unwrap().has_update);
    }

    #[test]
    fn compare_by_precedence_and_support_short_tags() {
        for (current, tag, expected) in [
            ("2.0.1", "2", false),
            ("2.0.9", "v2.1", true),
            ("2.0.9", "V2.0.10", true),
            ("2.9.9", "3.0.0", true),
            ("2.0.1-rc.1", "v2.0.1", true),
            ("2.0.1", "V2.0.1+build.3", false),
        ] {
            assert_eq!(check(current, tag).unwrap().has_update, expected, "{tag}");
        }
    }

    #[test]
    fn invalid_and_non_stable_responses_are_not_reported_as_current() {
        for tag in [
            "",
            "v",
            "VV2.0.1",
            "2..0",
            "release",
            "V3.0.0-beta.1",
            "2.0.1/path",
        ] {
            assert!(check("2.0.1", tag).is_err(), "{tag}");
        }
        assert!(serde_json::from_str::<Release>("{}").is_err());
        for (draft, prerelease) in [(true, false), (false, true)] {
            let release = Release {
                tag_name: "V3.0.0".into(),
                body: None,
                draft,
                prerelease,
            };
            assert!(update_info(&Version::new(2, 0, 1), release).is_err());
        }
    }
}
