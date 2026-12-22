#![allow(dead_code)]
//! Shared test helpers. Every test gets its own temporary FORGE_HOME and workspace,
//! and runs against the real implementation (real SQLite, real processes, real git,
//! real bubblewrap sandbox) — no mocks.

use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Arc;
use std::time::{Duration, Instant};
use forge_core::config::Config;
use forge_core::paths::AppPaths;
use forge_core::{Core, StartOptions};

pub struct Env { pub tmp: tempfile::TempDir, pub paths: AppPaths, pub ws: PathBuf }

pub fn env() -> Env { env_with(|_| {}) }

/// Temp data dir + workspace root; config written before start so nothing touches $HOME.
pub fn env_with(f: impl FnOnce(&mut Config)) -> Env {
    let tmp = tempfile::tempdir().unwrap();
    let paths = AppPaths::at(tmp.path().join("data"));
    paths.ensure().unwrap();
    let ws = tmp.path().join("ws");
    std::fs::create_dir_all(&ws).unwrap();
    let mut c = Config::default();
    c.workspace.roots = vec![ws.canonicalize().unwrap()];
    c.workspace.auto_scan_interval_secs = 3600;
    c.exec.allowed_programs.push("sh".into()); // tests need a way to script behaviour
    c.plugins.request_timeout_ms = 3000;
    f(&mut c);
    std::fs::write(&paths.config, toml::to_string_pretty(&c).unwrap()).unwrap();
    Env { tmp, paths, ws }
}

pub fn quiet() -> StartOptions { StartOptions { monitor: false, background: true, auto_scan: false, plugins: true } }

pub async fn start(e: &Env) -> Arc<Core> { Core::start(e.paths.clone(), quiet()).await.expect("core start") }

pub fn git(dir: &Path, args: &[&str]) {
    let st = Command::new("git").arg("-C").arg(dir).args(args)
        .env("GIT_AUTHOR_NAME", "t").env("GIT_AUTHOR_EMAIL", "t@t").env("GIT_COMMITTER_NAME", "t").env("GIT_COMMITTER_EMAIL", "t@t")
        .output().unwrap();
    assert!(st.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&st.stderr));
}

pub fn write(p: &Path, content: &str) {
    if let Some(d) = p.parent() { std::fs::create_dir_all(d).unwrap(); }
    std::fs::write(p, content).unwrap();
}

/// A committed git repo with the given files.
pub fn repo(dir: &Path, files: &[(&str, &str)]) {
    std::fs::create_dir_all(dir).unwrap();
    for (f, c) in files { write(&dir.join(f), c); }
    git(dir, &["init", "-q", "-b", "main"]);
    git(dir, &["add", "-A"]);
    git(dir, &["commit", "-q", "-m", "initial commit"]);
}

/// Assemble a fixture plugin (fixture dir + SDK) in a temp dir ready to install.
pub fn plugin_src(e: &Env, fixture: &str) -> PathBuf {
    let root = Path::new(env!("CARGO_MANIFEST_DIR"));
    let src = root.join("tests/fixtures/plugins").join(fixture);
    let dst = e.tmp.path().join("plugin-src").join(fixture);
    std::fs::create_dir_all(&dst).unwrap();
    for f in std::fs::read_dir(&src).unwrap() { let f = f.unwrap(); std::fs::copy(f.path(), dst.join(f.file_name())).unwrap(); }
    std::fs::copy(root.join("../../plugins/sdk/forge_plugin.py"), dst.join("forge_plugin.py")).unwrap();
    dst
}

pub async fn wait_until<F: FnMut() -> bool>(timeout: Duration, mut f: F) -> bool {
    let end = Instant::now() + timeout;
    while Instant::now() < end { if f() { return true; } tokio::time::sleep(Duration::from_millis(25)).await; }
    f()
}

pub fn sandbox_available() -> bool { forge_core::plugins::bubblewrap_available() }
