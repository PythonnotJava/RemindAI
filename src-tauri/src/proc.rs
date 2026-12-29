
//! 进程执行：前台命令、后台任务、取消。
//!
//! 设计要点：
//! - 输出用 head+tail 双端保留，构建失败的根因通常在开头
//! - 超时/取消时杀整个进程树（Windows 用 taskkill /T /F）
//! - 后台任务日志落盘，支持按字节读尾

use crate::foreground::Job as Foreground;
use serde::Serialize;
use std::collections::HashMap;
use std::io::{BufReader, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

/// 头尾各保留的字节数。中间部分用提示替代。
const HEAD_BYTES: usize = 16_000;
const TAIL_BYTES: usize = 24_000;

#[derive(Serialize)]
pub struct ExecOut {
    pub stdout: String,
    pub stderr: String,
    pub exit_code: i32,
    pub timed_out: bool,
    pub duration_ms: u64,
    /// 主进程已经退出（或被超时杀掉），但 stdout/stderr 的管道**还被人占着** ——
    /// 典型是它派生出的守护进程继承了句柄（`adb devices -l` 起的 adb server）。
    /// 这时我们不再等 EOF，已经抓到的输出就是全部能拿到的部分。
    pub output_still_open: bool,
}

/// 头尾保留的收集器：内存占用与输出总量无关。
#[derive(Default)]
struct HeadTail {
    head: Vec<u8>,
    tail: Vec<u8>,
    total: usize,
}

/// 子进程输出的解码。
///
/// Windows 上 PowerShell / cmd / 很多原生命令按控制台代码页（中文系统是 GBK / CP936）
/// 输出，不是 UTF-8。以前一律 `from_utf8_lossy` → 中文全变 `�ַ���ȱ����ֹ��`：
/// 报错原文没法看，喂给模型也没法用。
/// 所以先按 UTF-8 试，不合法就按 GBK 解。
pub fn decode_output(bytes: &[u8]) -> String {
    match std::str::from_utf8(bytes) {
        Ok(s) => s.to_string(),
        Err(_) => {
            let (cow, _, _) = encoding_rs::GBK.decode(bytes);
            cow.into_owned()
        }
    }
}

impl HeadTail {
    fn push(&mut self, chunk: &[u8]) {
        self.total += chunk.len();
        // 头尾两段必须**互不重叠**：先填 head，超出的才进 tail。
        // 以前两边都塞整块 → 小输出（< 16K）在 finish() 里会被 head+tail
        // 原样吐两遍（`adb devices -l` 里一台设备解析出两条就是它）。
        let mut rest = chunk;
        if self.head.len() < HEAD_BYTES {
            let need = HEAD_BYTES - self.head.len();
            let take = need.min(rest.len());
            self.head.extend_from_slice(&rest[..take]);
            rest = &rest[take..];
        }
        if !rest.is_empty() {
            self.tail.extend_from_slice(rest);
            if self.tail.len() > TAIL_BYTES {
                let cut = self.tail.len() - TAIL_BYTES;
                self.tail.drain(..cut);
            }
        }
    }

    fn finish(self) -> String {
        if self.total <= self.head.len() + self.tail.len() {
            // 没有省略段：拼成一条再解码（分开解会把边界上的多字节字符截断）
            let mut all = self.head;
            all.extend_from_slice(&self.tail);
            return decode_output(&all);
        }
        let omitted = self.total - self.head.len() - self.tail.len();
        format!(
            "{}{}{}",
            decode_output(&self.head),
            tail_marker(omitted),
            decode_output(&self.tail)
        )
    }
}

fn tail_marker(omitted: usize) -> String {
    format!("\n…[中间省略 {omitted} 字节]…\n")
}

/// 单例后台任务管理器
#[derive(Default)]
pub struct JobManager {
    jobs: Mutex<HashMap<String, JobHandle>>,
    next_id: AtomicU64,
}

struct JobHandle {
    child: Arc<Mutex<Child>>,
    log_path: PathBuf,
}

impl JobManager {
    pub(crate) fn has_running(&self) -> bool {
        let Ok(jobs) = self.jobs.lock() else { return true };
        jobs.values().any(|job| match job.child.lock() {
            Ok(mut child) => !matches!(child.try_wait(), Ok(Some(_))),
            Err(_) => true,
        })
    }

    pub fn new() -> Self {
        Self::default()
    }
}

fn shell_command(command: &str, cwd: &Path) -> Command {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        /// CREATE_NO_WINDOW：不弹控制台窗口。
        /// 不设这个，每次执行命令都会闪一个黑窗 —— 一对话就疯狂闪，
        /// 因为它背后在跑 git / python / node 一堆子进程。
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;

        let mut c = Command::new("powershell");
        c.args(["-NoProfile", "-NonInteractive", "-Command", command]);
        c.current_dir(cwd);
        c.creation_flags(CREATE_NO_WINDOW);
        c
    }
    #[cfg(not(windows))]
    {
        let mut c = Command::new("sh");
        c.args(["-c", command]);
        c.current_dir(cwd);
        c
    }
}

pub fn exec(
    job: &Foreground,
    cwd: &Path,
    command: &str,
    timeout_ms: u64,
) -> Result<ExecOut, String> {
    let cmd = shell_command(command, cwd);
    run_cmd(cmd, timeout_ms, job)
}

/// 直接跑一个程序（不经 shell，参数按数组传）。
///
/// 给 adb 这类工具用：参数里可能有空格、坐标、带引号的 shell 片段 ——
/// 拼成 shell 字符串是给自己找麻烦（PowerShell 还要再剥一层引号）。这里直接 argv。
pub fn exec_program(program: &str, args: &[String], timeout_ms: u64) -> Result<ExecOut, String> {
    exec_program_for(&Foreground::default(), program, args, timeout_ms)
}

pub fn exec_program_for(job: &Foreground, program: &str, args: &[String], timeout_ms: u64) -> Result<ExecOut, String> {
    let mut c = Command::new(program);
    c.args(args).stdin(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        c.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    run_cmd(c, timeout_ms, job)
}

fn run_cmd(mut cmd: Command, timeout_ms: u64, job: &Foreground) -> Result<ExecOut, String> {
    job.check()?;
    let start = std::time::Instant::now();
    cmd.stdout(Stdio::piped()).stderr(Stdio::piped());
    let mut child = cmd.spawn().map_err(|e| format!("启动失败：{e}"))?;
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();

    // 两个流并行读，避免管道缓冲区写满导致死锁。
    //
    // 读到的内容存进 Arc<Mutex<HeadTail>>（而不是靠 join() 的返回值）——
    // 因为**不能无脑 join**，原因见下面。
    let out_acc = Arc::new(Mutex::new(HeadTail::default()));
    let err_acc = Arc::new(Mutex::new(HeadTail::default()));
    let out_acc_r = out_acc.clone();
    let err_acc_r = err_acc.clone();
    let out_handle = std::thread::spawn(move || {
        if let Some(s) = stdout {
            let mut r = BufReader::new(s);
            let mut buf = [0u8; 8192];
            while let Ok(n) = r.read(&mut buf) {
                if n == 0 {
                    break;
                }
                if let Ok(mut acc) = out_acc_r.lock() {
                    acc.push(&buf[..n]);
                }
            }
        }
    });
    let err_handle = std::thread::spawn(move || {
        if let Some(s) = stderr {
            let mut r = BufReader::new(s);
            let mut buf = [0u8; 8192];
            while let Ok(n) = r.read(&mut buf) {
                if n == 0 {
                    break;
                }
                if let Ok(mut acc) = err_acc_r.lock() {
                    acc.push(&buf[..n]);
                }
            }
        }
    });

    // 轮询等待，支持超时
    let deadline = std::time::Instant::now() + std::time::Duration::from_millis(timeout_ms);
    let mut timed_out = false;
    let exit_code = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status.code().unwrap_or(-1),
            Ok(None) => {
                if job.cancelled() {
                    kill_tree(&mut child);
                    let _ = child.wait();
                    return Err("前台命令已取消".into());
                }
                if std::time::Instant::now() >= deadline {
                    timed_out = true;
                    kill_tree(&mut child);
                    break -1;
                }
                std::thread::sleep(std::time::Duration::from_millis(50));
            }
            Err(e) => return Err(format!("等待进程失败：{e}")),
        }
    };

    // 等读线程把最后一点吐完 —— **但有上限，不能 join() 等死**。
    //
    // 真实事故：`adb devices -l` 会让 adb 起一个 adb server（守护进程），
    // 它继承了 stdout/stderr 的管道句柄 → 主进程早就退出了（try_wait 拿到
    // exit code），但读端永远等不到 EOF → join() 永远返回不了 → 整个 run 卡死。
    // 所以给 1 秒宽限，还没收完就拿已经抓到的部分返回，并标记 output_still_open。
    let grace = std::time::Instant::now() + std::time::Duration::from_millis(1000);
    while !(out_handle.is_finished() && err_handle.is_finished())
        && !job.cancelled() && std::time::Instant::now() < grace
    {
        std::thread::sleep(std::time::Duration::from_millis(20));
    }
    let output_still_open = !(out_handle.is_finished() && err_handle.is_finished());
    let stdout_s = take_acc(&out_acc);
    let stderr_s = take_acc(&err_acc);

    Ok(ExecOut {
        stdout: stdout_s,
        stderr: stderr_s,
        exit_code,
        timed_out,
        duration_ms: start.elapsed().as_millis() as u64,
        output_still_open,
    })
}

/// 把读线程的累加器取出来（不 join：线程可能还卡在 read 上）。
fn take_acc(acc: &Arc<Mutex<HeadTail>>) -> String {
    let mut g = match acc.lock() {
        Ok(g) => g,
        Err(poisoned) => poisoned.into_inner(),
    };
    std::mem::take(&mut *g).finish()
}

pub(crate) fn kill_tree(child: &mut Child) {
    let pid = child.id();
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let _ = Command::new("taskkill")
            .args(["/T", "/F", "/PID", &pid.to_string()])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .creation_flags(0x0800_0000) // CREATE_NO_WINDOW
            .status();
    }
    #[cfg(not(windows))]
    {
        let _ = Command::new("kill").args(["-9", &pid.to_string()]).status();
    }
    let _ = child.kill();
}

/// 启动后台任务，日志落盘到 `<workspace>/.toolshell/jobs/<id>.log`
pub fn exec_background(
    mgr: &JobManager,
    cwd: &Path,
    command: &str,
) -> Result<String, String> {
    let id = format!("job-{}", mgr.next_id.fetch_add(1, Ordering::SeqCst) + 1);

    let jobs_dir = cwd.join(".toolshell").join("jobs");
    std::fs::create_dir_all(&jobs_dir).map_err(|e| format!("建目录失败：{e}"))?;
    let log_path = jobs_dir.join(format!("{id}.log"));

    let log = std::fs::File::create(&log_path).map_err(|e| format!("建日志失败：{e}"))?;
    let log_err = log.try_clone().map_err(|e| format!("复制句柄失败：{e}"))?;

    let mut cmd = shell_command(command, cwd);
    cmd.stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .stdin(Stdio::null());

    let mut child = cmd.spawn().map_err(|e| format!("启动失败：{e}"))?;

    // 把 stdout/stderr 写到同一个日志文件
    if let Some(out) = child.stdout.take() {
        let mut log = log;
        std::thread::spawn(move || {
            let mut r = BufReader::new(out);
            let mut buf = [0u8; 4096];
            while let Ok(n) = r.read(&mut buf) {
                if n == 0 {
                    break;
                }
                let _ = log.write_all(&buf[..n]);
                let _ = log.flush();
            }
        });
    }
    if let Some(err) = child.stderr.take() {
        let mut log = log_err;
        std::thread::spawn(move || {
            let mut r = BufReader::new(err);
            let mut buf = [0u8; 4096];
            while let Ok(n) = r.read(&mut buf) {
                if n == 0 {
                    break;
                }
                let _ = log.write_all(&buf[..n]);
                let _ = log.flush();
            }
        });
    }

    let handle = JobHandle {
        child: Arc::new(Mutex::new(child)),
        log_path,
    };
    mgr.jobs.lock().unwrap().insert(id.clone(), handle);
    Ok(id)
}

/// 读后台任务日志的尾部
pub fn job_output(mgr: &JobManager, id: &str, tail_bytes: u64) -> Result<String, String> {
    let jobs = mgr.jobs.lock().unwrap();
    let job = jobs.get(id).ok_or_else(|| format!("任务不存在：{id}"))?;

    let mut f = std::fs::File::open(&job.log_path).map_err(|e| format!("打开日志失败：{e}"))?;
    let len = f.metadata().map(|m| m.len()).unwrap_or(0);
    let start = len.saturating_sub(tail_bytes);
    f.seek(SeekFrom::Start(start)).map_err(|e| format!("定位失败：{e}"))?;
    let mut buf = String::new();
    f.read_to_string(&mut buf).map_err(|e| format!("读取失败：{e}"))?;
    Ok(buf)
}

pub fn job_kill(mgr: &JobManager, id: &str) -> Result<(), String> {
    let jobs = mgr.jobs.lock().unwrap();
    let job = jobs.get(id).ok_or_else(|| format!("任务不存在：{id}"))?;
    let mut child = job.child.lock().unwrap();
    kill_tree(&mut child);
    Ok(())
}

/// 一个后台任务的现状（给 Agent 拿 PID / 判断死活用）。
#[derive(serde::Serialize, Debug)]
pub struct JobInfo {
    pub id: String,
    /// 子进程 PID —— 可以拿去 `process_list` / `window_list` 对号，或直接 taskkill
    pub pid: u32,
    /// 还在跑吗
    pub alive: bool,
    /// 已经结束时的退出码
    pub exit_code: Option<i32>,
    /// 日志文件绝对路径
    pub log_path: String,
}

/// 查一个后台任务的状态。
///
/// 以前 `shell_exec_background` 只回一个 job id —— 想拿被调试程序的 PID 只能
/// 再 `process_list` 按名字过滤（同名进程一多就懵），或者让命令自己写文件。
/// 这里把 JobHandle 里握着的那点信息（Child 的 pid / 是否退出 / 日志路径）暴露出来。
pub fn job_info(mgr: &JobManager, id: &str) -> Result<JobInfo, String> {
    let jobs = mgr.jobs.lock().unwrap();
    let job = jobs.get(id).ok_or_else(|| format!("任务不存在：{id}"))?;
    let mut child = job.child.lock().unwrap();
    let pid = child.id();
    let mut alive = true;
    let mut exit_code = None;
    match child.try_wait() {
        Ok(None) => {}
        Ok(Some(st)) => {
            alive = false;
            exit_code = st.code();
        }
        Err(_) => {
            alive = false;
        }
    }
    Ok(JobInfo {
        id: id.to_string(),
        pid,
        alive,
        exit_code,
        log_path: job.log_path.to_string_lossy().to_string(),
    })
}


/// 让子进程不弹控制台窗口。
///
/// Windows 上每次 spawn 一个控制台程序（powershell / pandoc / pdftotext /
/// qdrant / git ...）都会闪一个黑窗。之前只修了 shell_command 一处，
/// 其余调用点仍在闪 —— 文档处理时尤其明显，因为 pandoc 会被反复调用。
///
/// 用法：`Command::new("pandoc").quiet().args([...]).output()`
#[cfg(windows)]
pub trait Quiet {
    fn quiet(&mut self) -> &mut Self;
}

#[cfg(windows)]
impl Quiet for std::process::Command {
    fn quiet(&mut self) -> &mut Self {
        use std::os::windows::process::CommandExt;
        /// CREATE_NO_WINDOW
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        self.creation_flags(CREATE_NO_WINDOW);
        self
    }
}

#[cfg(test)]
mod exec_tests {
    use super::*;

    /// 主进程退出后，若它派生的后台进程还占着 stdout 管道，exec 不能挂死。
    ///
    /// 真实事故：`adb devices -l` 让 adb 起了一个 adb server（守护进程），
    /// 它继承了 stdout/stderr 的管道句柄 → powershell 早就退出了（try_wait 拿到
    /// exit code），可读端永远等不到 EOF → 原来的 `join()` 永远不返回 →
    /// 整个 run 卡在那儿十几分钟，界面上那个工具卡一直转圈。
    #[cfg(windows)]
    #[test]
    fn grandchild_holding_the_pipe_does_not_hang_exec() {
        let cwd = std::env::temp_dir();
        // start /b：起一个继承标准句柄的后台 ping，主进程立刻退出
        let t0 = std::time::Instant::now();
        let out = exec(
            &crate::foreground::Job::default(),
            &cwd,
            r#"cmd /c "start /b ping -n 8 127.0.0.1 & echo done""#,
            30_000,
        )
        .expect("exec");
        let elapsed = t0.elapsed();
        println!(
            "elapsed={:?} still_open={} exit={} stdout={:?}",
            elapsed, out.output_still_open, out.exit_code, out.stdout
        );
        // 关键断言：不挂死（原来的实现这里会永远卡住）
        assert!(elapsed.as_secs() < 15, "exec 挂住了：{elapsed:?}");
        assert!(out.stdout.contains("done"), "stdout={:?}", out.stdout);
    }

    #[test]
    fn head_tail_小输出不重复() {
        let mut h = HeadTail::default();
        h.push(b"hello ");
        h.push(b"world");
        assert_eq!(h.finish(), "hello world");
    }

    #[test]
    fn head_tail_大输出只留头尾且中段标省略() {
        let big = "x".repeat(HEAD_BYTES + TAIL_BYTES + 100);
        let mut h = HeadTail::default();
        h.push(big.as_bytes());
        let s = h.finish();
        assert_eq!(s.matches("中间省略").count(), 1);
        assert!(s.contains("省略 100 字节"), "应标出省略 100 字节");
        // 头 + 标记 + 尾 = 16000 + ~20 + 24000
        assert!(s.len() < big.len());
    }

    /// 中文 Windows 的 PowerShell/原生命令按 GBK 输出 —— 以前 from_utf8_lossy 解成乱码。
    #[test]
    fn gbk_输出能解成中文而不是乱码() {
        let (gbk, _, _) = encoding_rs::GBK.encode("字符串缺少终止符：\"");
        assert_eq!(decode_output(&gbk), "字符串缺少终止符：\"");
        // 本来就是 UTF-8 的输出照旧
        assert_eq!(decode_output("中文 utf8".as_bytes()), "中文 utf8");
        // 经 HeadTail 走一遍也要对
        let mut h = HeadTail::default();
        h.push(&gbk);
        assert_eq!(h.finish(), "字符串缺少终止符：\"");
    }

}
