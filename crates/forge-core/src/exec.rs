//! Command execution layer.
//!
//! Injection defense is structural, not filter-based:
//! 1. **No shell is ever invoked.** Commands are an explicit `program + argv` vector;
//!    each argument reaches `execve` as one opaque string, so metacharacters such as
//!    `; | $( ) \` &&` have no meaning.
//! 2. **Program allowlist.** Only bare names from `exec.allowed_programs` (resolved via
//!    PATH) or exact absolute paths listed there may run. Shells are not in the default list.
//! 3. **Working directory confinement.** `cwd` is canonicalized (resolving symlinks and
//!    `..`) and must lie inside a known project/workspace root.
//! 4. **Environment sanitization.** The child starts from an empty environment plus a
//!    small allowlist; variables that inject code into child processes (`LD_PRELOAD`,
//!    `NODE_OPTIONS`, `BASH_ENV`, …) are rejected.
//! 5. **Containment.** Each command runs in its own process group; timeout or
//!    cancellation kills the whole group (SIGTERM, then SIGKILL), so grandchildren do
//!    not leak. Output is capped to bound memory.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::{Duration, Instant};
use serde::{Deserialize, Serialize};
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::sync::{mpsc, Semaphore};
use tokio_util::sync::CancellationToken;
use crate::{Error, Result};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct CommandSpec {
    pub program: String,
    #[serde(default)]
    pub args: Vec<String>,
    pub cwd: PathBuf,
    #[serde(default)]
    pub env: BTreeMap<String, String>,
    #[serde(default)]
    pub timeout_secs: Option<u64>,
}

#[derive(Debug, Clone)]
pub struct ExecPolicy {
    pub allowed_programs: Vec<String>,
    pub allowed_roots: Vec<PathBuf>,
    pub default_timeout: Duration,
    pub max_output_bytes: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "snake_case")]
pub enum ExitKind { Exited, Signaled, Timeout, Cancelled }

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ExecResult {
    pub kind: ExitKind,
    pub exit_code: Option<i32>,
    pub output: String,
    pub truncated: bool,
    pub duration_ms: u64,
}

impl ExecResult {
    pub fn success(&self) -> bool { self.kind == ExitKind::Exited && self.exit_code == Some(0) }
}

const MAX_ARGS: usize = 512;
const MAX_ARG_LEN: usize = 32 * 1024;
const PASSTHROUGH_ENV: &[&str] = &[
    "PATH", "HOME", "USER", "LOGNAME", "LANG", "LC_ALL", "LC_CTYPE", "TERM", "TMPDIR", "TZ",
    "CARGO_HOME", "RUSTUP_HOME", "GOPATH", "GOROOT", "JAVA_HOME", "NVM_DIR", "PYENV_ROOT", "VIRTUAL_ENV",
    "XDG_CACHE_HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME",
];

fn env_key_denied(k: &str) -> bool {
    let up = k.to_ascii_uppercase();
    up.starts_with("LD_") || up.starts_with("DYLD_")
        || ["BASH_ENV", "ENV", "PROMPT_COMMAND", "NODE_OPTIONS", "PYTHONSTARTUP", "PYTHONPATH", "PERL5OPT",
            "PERL5LIB", "RUBYOPT", "GIT_SSH_COMMAND", "GIT_EXTERNAL_DIFF", "GIT_PAGER", "SHELLOPTS", "IFS", "GIT_CONFIG_PARAMETERS"]
            .contains(&up.as_str())
}

fn valid_env_key(k: &str) -> bool {
    let mut ch = k.chars();
    matches!(ch.next(), Some(c) if c.is_ascii_alphabetic() || c == '_')
        && ch.all(|c| c.is_ascii_alphanumeric() || c == '_') && k.len() <= 128
}

/// Resolve a bare program name against PATH (no shell involved).
pub fn which(program: &str) -> Option<PathBuf> {
    let path = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path) {
        let cand = dir.join(program);
        if is_executable(&cand) { return Some(cand); }
    }
    None
}

fn is_executable(p: &Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    std::fs::metadata(p).map(|m| m.is_file() && m.permissions().mode() & 0o111 != 0).unwrap_or(false)
}

/// Check whether `path` is inside any of `roots` after canonicalization.
pub fn confine(path: &Path, roots: &[PathBuf]) -> Result<PathBuf> {
    let canon = path.canonicalize().map_err(|e| Error::invalid(format!("working directory {}: {e}", path.display())))?;
    if !canon.is_dir() { return Err(Error::invalid(format!("{} is not a directory", canon.display()))); }
    for r in roots {
        if let Ok(rc) = r.canonicalize() {
            if canon.starts_with(&rc) { return Ok(canon); }
        }
    }
    Err(Error::Security(format!("working directory {} is outside the allowed workspace roots", canon.display())))
}

pub struct Validated { pub program: PathBuf, pub cwd: PathBuf, pub env: Vec<(String, String)>, pub timeout: Duration }

pub fn validate(spec: &CommandSpec, policy: &ExecPolicy) -> Result<Validated> {
    let prog = spec.program.as_str();
    if prog.is_empty() || prog.contains('\0') || prog.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err(Error::Security(format!("invalid program name {prog:?}")));
    }
    let program = if prog.contains('/') {
        // Absolute paths only if listed verbatim; relative paths with separators never.
        if !Path::new(prog).is_absolute() || !policy.allowed_programs.iter().any(|a| a == prog) {
            return Err(Error::Security(format!("program {prog:?} is not in the allowlist")));
        }
        PathBuf::from(prog)
    } else {
        if !policy.allowed_programs.iter().any(|a| a == prog) {
            return Err(Error::Security(format!("program {prog:?} is not in the allowlist (exec.allowed_programs)")));
        }
        which(prog).ok_or_else(|| Error::NotFound(format!("program {prog:?} not found on PATH")))?
    };
    if spec.args.len() > MAX_ARGS { return Err(Error::invalid("too many arguments")); }
    for a in &spec.args {
        if a.contains('\0') { return Err(Error::Security("argument contains NUL byte".into())); }
        if a.len() > MAX_ARG_LEN { return Err(Error::invalid("argument too long")); }
    }
    let cwd = confine(&spec.cwd, &policy.allowed_roots)?;
    let mut env: Vec<(String, String)> = PASSTHROUGH_ENV.iter()
        .filter_map(|k| std::env::var(k).ok().map(|v| (k.to_string(), v))).collect();
    for (k, v) in &spec.env {
        if !valid_env_key(k) { return Err(Error::Security(format!("invalid environment variable name {k:?}"))); }
        if env_key_denied(k) { return Err(Error::Security(format!("environment variable {k} is not allowed (code injection vector)"))); }
        if v.contains('\0') { return Err(Error::Security("environment value contains NUL".into())); }
        env.retain(|(ek, _)| ek != k);
        env.push((k.clone(), v.clone()));
    }
    let timeout = spec.timeout_secs.map(Duration::from_secs).unwrap_or(policy.default_timeout).min(Duration::from_secs(24 * 3600));
    Ok(Validated { program, cwd, env, timeout })
}

fn kill_group(pgid: i32, sig: i32) {
    if pgid > 0 { unsafe { libc::kill(-pgid, sig); } }
}

/// Run a validated command. `on_line` receives output lines as they arrive (for live UIs).
pub async fn run(
    spec: &CommandSpec,
    policy: &ExecPolicy,
    cancel: CancellationToken,
    on_line: Option<mpsc::UnboundedSender<String>>,
) -> Result<ExecResult> {
    let v = validate(spec, policy)?;
    let started = Instant::now();
    let mut cmd = tokio::process::Command::new(&v.program);
    cmd.args(&spec.args).current_dir(&v.cwd).env_clear().envs(v.env.iter().map(|(a, b)| (a, b)))
        .stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped())
        .process_group(0).kill_on_drop(true);
    let mut child = cmd.spawn().map_err(|e| Error::Other(format!("failed to spawn {}: {e}", spec.program)))?;
    let pgid = child.id().map(|p| p as i32).unwrap_or(0);

    let (ltx, mut lrx) = mpsc::unbounded_channel::<String>();
    let out = child.stdout.take().unwrap();
    let err = child.stderr.take().unwrap();
    let t1 = { let ltx = ltx.clone(); tokio::spawn(async move { let mut r = BufReader::new(out).lines(); while let Ok(Some(l)) = r.next_line().await { if ltx.send(l).is_err() { break; } } }) };
    let t2 = tokio::spawn(async move { let mut r = BufReader::new(err).lines(); while let Ok(Some(l)) = r.next_line().await { if ltx.send(l).is_err() { break; } } });

    let max = policy.max_output_bytes;
    let collector = tokio::spawn(async move {
        let mut buf = String::new(); let mut truncated = false;
        while let Some(l) = lrx.recv().await {
            if let Some(tx) = &on_line { let _ = tx.send(l.clone()); }
            if buf.len() + l.len() + 1 > max { truncated = true; continue; }
            buf.push_str(&l); buf.push('\n');
        }
        (buf, truncated)
    });

    let (kind, code) = tokio::select! {
        st = child.wait() => {
            let st = st?;
            use std::os::unix::process::ExitStatusExt;
            match st.code() { Some(c) => (ExitKind::Exited, Some(c)), None => (ExitKind::Signaled, st.signal()) }
        }
        _ = tokio::time::sleep(v.timeout) => { terminate(&mut child, pgid).await; (ExitKind::Timeout, None) }
        _ = cancel.cancelled() => { terminate(&mut child, pgid).await; (ExitKind::Cancelled, None) }
    };
    // Make sure no stray group members keep the pipes open.
    if kind == ExitKind::Exited || kind == ExitKind::Signaled { kill_group(pgid, libc::SIGKILL); }
    let _ = tokio::time::timeout(Duration::from_secs(2), async { let _ = t1.await; let _ = t2.await; }).await;
    let (output, truncated) = tokio::time::timeout(Duration::from_secs(2), collector).await
        .ok().and_then(|r| r.ok()).unwrap_or_default();
    Ok(ExecResult { kind, exit_code: code, output, truncated, duration_ms: started.elapsed().as_millis() as u64 })
}

async fn terminate(child: &mut tokio::process::Child, pgid: i32) {
    kill_group(pgid, libc::SIGTERM);
    if tokio::time::timeout(Duration::from_millis(1500), child.wait()).await.is_err() {
        kill_group(pgid, libc::SIGKILL);
        let _ = child.wait().await;
    }
}

/// Concurrency-limited executor bound to the live configuration.
#[derive(Clone)]
pub struct Executor {
    sem: Arc<Semaphore>,
}

impl Executor {
    pub fn new(max_concurrent: usize) -> Self { Executor { sem: Arc::new(Semaphore::new(max_concurrent.max(1))) } }
    pub async fn run(&self, spec: &CommandSpec, policy: &ExecPolicy, cancel: CancellationToken, on_line: Option<mpsc::UnboundedSender<String>>) -> Result<ExecResult> {
        let _permit = tokio::select! {
            p = self.sem.acquire() => p.map_err(|_| Error::Cancelled)?,
            _ = cancel.cancelled() => return Err(Error::Cancelled),
        };
        run(spec, policy, cancel, on_line).await
    }
    pub fn available(&self) -> usize { self.sem.available_permits() }
}
