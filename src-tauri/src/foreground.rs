//! Cancellation belongs to one foreground invocation, never to a PID supplied by
//! the UI, a workspace, a model's tool_call_id or the background job manager.
use crate::{ok, ApiResult};
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Duration, Instant};

enum Entry {
    Active(Arc<AtomicBool>),
    // A synchronous cancel can overtake an async command queued by Tauri.
    Cancelled(Instant),
}

static JOBS: LazyLock<Mutex<HashMap<String, Entry>>> = LazyLock::new(Default::default);

fn jobs() -> std::sync::MutexGuard<'static, HashMap<String, Entry>> {
    let mut map = JOBS.lock().unwrap();
    map.retain(
        |_, entry| !matches!(entry, Entry::Cancelled(t) if t.elapsed() > Duration::from_secs(120)),
    );
    map
}

#[tauri::command]
pub(crate) fn foreground_cancel(job_id: String) -> ApiResult<bool> {
    let mut map = jobs();
    match map.get(&job_id) {
        Some(Entry::Active(flag)) => flag.store(true, Ordering::Release),
        _ => {
            map.insert(job_id, Entry::Cancelled(Instant::now()));
        }
    }
    ok(true)
}

#[derive(Default)]
pub(crate) struct Job {
    id: Option<String>,
    flag: Arc<AtomicBool>,
}

impl Job {
    pub(crate) fn register(id: Option<String>) -> Result<Self, String> {
        let Some(key) = id else {
            return Ok(Self::default());
        };
        let mut map = jobs();
        match map.get(&key) {
            Some(Entry::Cancelled(_)) => return Err("前台工具已取消".into()),
            Some(Entry::Active(_)) => return Err("前台工具编号重复".into()),
            None => {}
        }
        let flag = Arc::new(AtomicBool::new(false));
        map.insert(key.clone(), Entry::Active(flag.clone()));
        Ok(Self {
            id: Some(key),
            flag,
        })
    }

    pub(crate) fn cancelled(&self) -> bool {
        self.flag.load(Ordering::Acquire)
    }

    pub(crate) fn recv<T>(
        &self,
        rx: &std::sync::mpsc::Receiver<T>,
        timeout: Duration,
    ) -> Result<T, std::sync::mpsc::RecvTimeoutError> {
        use std::sync::mpsc::RecvTimeoutError;
        let end = Instant::now() + timeout;
        loop {
            let left = end.saturating_duration_since(Instant::now());
            if self.cancelled() || left.is_zero() {
                return Err(RecvTimeoutError::Timeout);
            }
            match rx.recv_timeout(left.min(Duration::from_millis(50))) {
                Err(RecvTimeoutError::Timeout) => continue,
                result => return result,
            }
        }
    }

    pub(crate) fn check(&self) -> Result<(), String> {
        if self.cancelled() {
            Err("前台工具已取消".into())
        } else {
            Ok(())
        }
    }
}

impl Drop for Job {
    fn drop(&mut self) {
        if let Some(id) = &self.id {
            jobs().remove(id);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(windows)]
    #[test]
    fn stop_one_process_tree_preserves_other_foreground_and_background() {
        use crate::proc;
        use std::{fs, thread};
        let root = std::env::temp_dir().canonicalize().unwrap();
        let dir = root.join(format!(
            "remindai-stop-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir(&dir).unwrap();
        let mgr = proc::JobManager::new();
        let bg = proc::exec_background(&mgr, &dir,
            "for ($i=0; $i -lt 120; $i++) { if (Test-Path resume) { Set-Content background 1; exit 0 }; Start-Sleep -Milliseconds 100 }; exit 1").unwrap();
        thread::scope(|scope| {
            let first = scope.spawn(|| {
                let job = Job::register(Some("stop-tree".into())).unwrap();
                proc::exec(&job, &dir,
                    "& powershell.exe -NoProfile -NonInteractive -Command 'Set-Content started 1; Start-Sleep -Seconds 3; Set-Content escaped 1'",
                    15_000)
            });
            let second = scope.spawn(|| {
                let job = Job::register(Some("keep-tree".into())).unwrap();
                proc::exec(&job, &dir,
                    "Set-Content second 1; for ($i=0; $i -lt 120; $i++) { if (Test-Path resume) { Write-Output preserved; exit 0 }; Start-Sleep -Milliseconds 100 }; exit 1",
                    15_000)
            });
            let start = Instant::now();
            while !(dir.join("started").exists() && dir.join("second").exists()) {
                assert!(start.elapsed() < Duration::from_secs(10));
                thread::sleep(Duration::from_millis(20));
            }
            let stop = Instant::now();
            foreground_cancel("stop-tree".into());
            assert!(matches!(first.join().unwrap(), Err(e) if e.contains("取消")));
            println!("stop latency = {:?}", stop.elapsed());
            assert!(stop.elapsed() < Duration::from_secs(3));
            assert!(proc::job_info(&mgr, &bg).unwrap().alive);
            fs::write(dir.join("resume"), b"1").unwrap();
            assert!(second.join().unwrap().unwrap().stdout.contains("preserved"));
            while stop.elapsed() < Duration::from_millis(3400) {
                thread::sleep(Duration::from_millis(50));
            }
            assert!(
                !dir.join("escaped").exists(),
                "descendant survived cancellation"
            );
            assert!(dir.join("background").exists());
            assert_eq!(proc::job_info(&mgr, &bg).unwrap().exit_code, Some(0));
        });
        assert_eq!(dir.canonicalize().unwrap().parent(), Some(root.as_path()));
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn cancellation_is_scoped_and_can_arrive_before_start() {
        foreground_cancel("early".into());
        assert!(Job::register(Some("early".into())).is_err());
        let one = Job::register(Some("one".into())).unwrap();
        let two = Job::register(Some("two".into())).unwrap();
        assert!(Job::register(Some("one".into())).is_err());
        foreground_cancel("one".into());
        assert!(one.cancelled());
        assert!(!two.cancelled());
        drop(one);
        assert!(!jobs().contains_key("one"));
    }
}
