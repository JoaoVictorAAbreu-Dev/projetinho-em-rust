//! Plugin ecosystem.
//!
//! Plugins are separate processes speaking newline-delimited JSON-RPC 2.0 over stdio.
//! Process isolation means a plugin crash, panic, memory blow-up or infinite loop can
//! never take down the core (challenge "handle plugin crashes"). Untrusted code is
//! additionally confined by an OS sandbox (bubblewrap): fresh mount/PID/IPC/UTS/net
//! namespaces, the user's home directory and FORGE's data directory are simply *not
//! present* in the plugin's filesystem view, the network is unavailable unless the
//! `net` permission is granted, and `/usr` etc. are read-only.
//!
//! The only way to reach user data is the host API, and every call is checked against
//! the permissions the user explicitly granted (a subset of what the manifest
//! requested); denials are audited. Data returned is minimized (e.g. project list
//! exposes names/paths/languages, not git authors or config).
//!
//! Compatibility: manifests declare `forge_api = "<semver req>"`; incompatible plugins
//! are recorded as `incompatible` and never started. Installed content is hashed, and
//! the hash is verified before each start to detect tampering.

use std::collections::{HashMap, VecDeque};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tokio::io::{AsyncBufRead, AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::sync::{mpsc, oneshot};
use tokio_util::sync::CancellationToken;
use crate::config::ConfigStore;
use crate::db::Db;
use crate::events::{Event, EventBus, Source};
use crate::util::{kind_matches, now_ms};
use crate::{Error, Result};

pub const HOST_API_VERSION: &str = "1.1.0";
pub const MANIFEST_FILE: &str = "forge-plugin.toml";
const MAX_LINE: usize = 1024 * 1024;
const MAX_PLUGIN_BYTES: u64 = 20 * 1024 * 1024;
const MAX_PLUGIN_FILES: usize = 2000;
const HOST_CALLS_PER_SEC: u32 = 100;

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Hash)]
pub enum Permission {
    #[serde(rename = "projects:read")] ProjectsRead,
    #[serde(rename = "fs:projects")] FsProjects,
    #[serde(rename = "notify")] Notify,
    #[serde(rename = "events:emit")] EventsEmit,
    #[serde(rename = "events:subscribe")] EventsSubscribe,
    #[serde(rename = "storage")] Storage,
    #[serde(rename = "net")] Net,
}

impl Permission {
    pub fn describe(&self) -> &'static str {
        match self {
            Permission::ProjectsRead => "Read the list of projects (name, path, languages, branch)",
            Permission::FsProjects => "Read-only access to files inside your workspace roots",
            Permission::Notify => "Show notifications",
            Permission::EventsEmit => "Emit events (namespaced plugin.<name>.*) that can trigger automations",
            Permission::EventsSubscribe => "Receive FORGE events it subscribes to",
            Permission::Storage => "Store its own small key/value data",
            Permission::Net => "Access the network",
        }
    }
    pub fn all() -> &'static [Permission] {
        &[Permission::ProjectsRead, Permission::FsProjects, Permission::Notify, Permission::EventsEmit, Permission::EventsSubscribe, Permission::Storage, Permission::Net]
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct PluginCommand { pub id: String, pub title: String, #[serde(default)] pub description: String }

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Manifest {
    pub name: String,
    pub version: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub author: String,
    /// Free-form grouping shown in the plugin browser (e.g. "analysis", "automation").
    #[serde(default)]
    pub category: String,
    pub forge_api: String,
    /// Program and arguments, resolved inside the sandbox (cwd = plugin dir).
    pub entry: Vec<String>,
    #[serde(default)]
    pub permissions: Vec<Permission>,
    #[serde(default)]
    pub subscribes: Vec<String>,
    #[serde(default)]
    pub commands: Vec<PluginCommand>,
}

impl Manifest {
    pub fn load(dir: &Path) -> Result<Manifest> {
        let p = dir.join(MANIFEST_FILE);
        let meta = std::fs::symlink_metadata(&p).map_err(|_| Error::invalid(format!("{MANIFEST_FILE} not found in {}", dir.display())))?;
        if !meta.is_file() || meta.len() > 64 * 1024 { return Err(Error::invalid("manifest must be a regular file <= 64KB")); }
        let m: Manifest = toml::from_str(&std::fs::read_to_string(p)?).map_err(|e| Error::invalid(format!("invalid manifest: {e}")))?;
        m.validate()?;
        Ok(m)
    }

    pub fn validate(&self) -> Result<()> {
        let name_ok = regex::Regex::new(r"^[a-z0-9][a-z0-9-]{1,40}$").unwrap().is_match(&self.name);
        if !name_ok { return Err(Error::invalid("plugin name must match ^[a-z0-9][a-z0-9-]{1,40}$")); }
        semver::Version::parse(&self.version).map_err(|e| Error::invalid(format!("version: {e}")))?;
        semver::VersionReq::parse(&self.forge_api).map_err(|e| Error::invalid(format!("forge_api: {e}")))?;
        if self.entry.is_empty() || self.entry.iter().any(|a| a.contains('\0')) { return Err(Error::invalid("entry must be a non-empty argv")); }
        if !self.subscribes.is_empty() && !self.permissions.contains(&Permission::EventsSubscribe) {
            return Err(Error::invalid("subscribes requires the events:subscribe permission"));
        }
        for c in &self.commands { if c.id.is_empty() || c.id.len() > 64 { return Err(Error::invalid("invalid command id")); } }
        if self.category.len() > 40 { return Err(Error::invalid("category too long")); }
        Ok(())
    }

    pub fn compatibility(&self) -> std::result::Result<(), String> {
        let req = semver::VersionReq::parse(&self.forge_api).map_err(|e| e.to_string())?;
        let host = semver::Version::parse(HOST_API_VERSION).unwrap();
        if req.matches(&host) { Ok(()) } else { Err(format!("plugin requires FORGE API {} but this host provides {}", self.forge_api, HOST_API_VERSION)) }
    }
}

/// Deterministic hash of a directory tree (relative paths + contents). Rejects symlinks
/// and oversized trees so that installing a plugin cannot be used to exfiltrate or
/// reference files outside its directory.
pub fn hash_tree(dir: &Path) -> Result<String> {
    let mut files = vec![];
    let mut total = 0u64;
    let mut stack = vec![dir.to_path_buf()];
    while let Some(d) = stack.pop() {
        for e in std::fs::read_dir(&d)? {
            let e = e?;
            let ft = e.file_type()?;
            if ft.is_symlink() { return Err(Error::Security(format!("plugin contains a symlink: {}", e.path().display()))); }
            if ft.is_dir() { if e.file_name() != "__pycache__" { stack.push(e.path()); } continue; }
            if !ft.is_file() { return Err(Error::Security("plugin contains a special file".into())); }
            total += e.metadata()?.len();
            files.push(e.path());
            if files.len() > MAX_PLUGIN_FILES || total > MAX_PLUGIN_BYTES { return Err(Error::invalid("plugin exceeds size limits")); }
        }
    }
    files.sort();
    let mut h = Sha256::new();
    for f in files {
        let rel = f.strip_prefix(dir).unwrap().to_string_lossy().to_string();
        h.update((rel.len() as u64).to_le_bytes()); h.update(rel.as_bytes());
        let data = std::fs::read(&f)?;
        h.update((data.len() as u64).to_le_bytes()); h.update(&data);
    }
    Ok(hex::encode(h.finalize()))
}

fn copy_tree(src: &Path, dst: &Path) -> Result<()> {
    std::fs::create_dir_all(dst)?;
    for e in std::fs::read_dir(src)? {
        let e = e?; let ft = e.file_type()?;
        if ft.is_symlink() { return Err(Error::Security("symlink in plugin".into())); }
        if e.file_name() == "__pycache__" { continue; }
        let to = dst.join(e.file_name());
        if ft.is_dir() { copy_tree(&e.path(), &to)?; } else if ft.is_file() { std::fs::copy(e.path(), &to)?; }
    }
    Ok(())
}

// ------------------------------------------------------------------ sandbox

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "snake_case")]
pub enum SandboxMode { Bubblewrap, None }

static BWRAP_OK: OnceLock<bool> = OnceLock::new();

pub fn bubblewrap_available() -> bool {
    *BWRAP_OK.get_or_init(|| {
        if std::env::var("FORGE_DISABLE_BWRAP").is_ok() { return false; }
        std::process::Command::new("bwrap").args(["--ro-bind", "/", "/", "--unshare-all", "true"])
            .stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).status().map(|s| s.success()).unwrap_or(false)
    })
}

/// Build the command line for launching a plugin. Exposed for tests/inspection.
pub fn build_command(dir: &Path, m: &Manifest, granted: &[Permission], fs_roots: &[PathBuf], mode: &SandboxMode) -> (String, Vec<String>) {
    match mode {
        SandboxMode::Bubblewrap => {
            let mut a: Vec<String> = vec!["--die-with-parent", "--new-session", "--unshare-all", "--clearenv", "--cap-drop", "ALL"].into_iter().map(String::from).collect();
            if granted.contains(&Permission::Net) { a.push("--share-net".into()); }
            let mut ro = |src: &str, dst: &str, try_: bool| { a.push(if try_ { "--ro-bind-try" } else { "--ro-bind" }.into()); a.push(src.into()); a.push(dst.into()); };
            ro("/usr", "/usr", false);
            for p in ["/etc/ld.so.cache", "/etc/ld.so.conf", "/etc/ld.so.conf.d", "/etc/alternatives", "/etc/localtime", "/etc/ssl", "/etc/ca-certificates", "/etc/mime.types"] { ro(p, p, true); }
            if granted.contains(&Permission::Net) { for p in ["/etc/resolv.conf", "/etc/hosts", "/etc/nsswitch.conf"] { ro(p, p, true); } }
            let mut extra: Vec<String> = vec![];
            for d in ["/bin", "/sbin", "/lib", "/lib64", "/lib32"] {
                match std::fs::read_link(d) {
                    Ok(t) => { extra.extend(["--symlink".into(), t.to_string_lossy().to_string(), d.to_string()]); }
                    Err(_) if Path::new(d).is_dir() => { extra.extend(["--ro-bind".into(), d.to_string(), d.to_string()]); }
                    Err(_) => {}
                }
            }
            a.extend(extra);
            a.extend(["--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp"].map(String::from));
            a.extend(["--ro-bind".into(), dir.to_string_lossy().to_string(), "/plugin".into()]);
            if granted.contains(&Permission::FsProjects) {
                for r in fs_roots { if let Ok(c) = r.canonicalize() { let s = c.to_string_lossy().to_string(); a.extend(["--ro-bind".into(), s.clone(), s]); } }
            }
            a.extend(["--setenv", "PATH", "/usr/local/bin:/usr/bin:/bin", "--setenv", "HOME", "/tmp", "--setenv", "LANG", "C.UTF-8", "--setenv", "PYTHONDONTWRITEBYTECODE", "1",
                "--setenv", "FORGE_PLUGIN", &m.name, "--setenv", "FORGE_API_VERSION", HOST_API_VERSION, "--chdir", "/plugin", "--"].map(String::from));
            a.extend(m.entry.iter().cloned());
            ("bwrap".into(), a)
        }
        SandboxMode::None => (m.entry[0].clone(), m.entry[1..].to_vec()),
    }
}

// ------------------------------------------------------------------ runtime

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PluginInfo {
    pub name: String, pub version: String, pub manifest: Manifest, pub enabled: bool, pub granted: Vec<Permission>,
    pub status: String, pub crash_count: i64, pub last_error: Option<String>, pub installed_at: i64,
    pub compatible: bool, pub compat_error: Option<String>, pub running: bool, pub sandbox: Option<String>, pub pid: Option<u32>,
}

struct Running {
    stdin: mpsc::Sender<String>,
    pending: Arc<Mutex<HashMap<u64, oneshot::Sender<Result<Value>>>>>,
    next_id: AtomicU64,
    stop: CancellationToken,
    pid: Option<u32>,
    sandbox: SandboxMode,
    granted: Vec<Permission>,
    subscribes: Vec<String>,
    consecutive_timeouts: AtomicU64,
}

pub struct PluginManager {
    db: Db,
    bus: EventBus,
    cfg: Arc<ConfigStore>,
    dir: PathBuf,
    running: Mutex<HashMap<String, Arc<Running>>>,
    logs: Mutex<HashMap<String, VecDeque<String>>>,
    crash_times: Mutex<HashMap<String, VecDeque<Instant>>>,
    shutdown: CancellationToken,
}

impl PluginManager {
    pub fn new(db: Db, bus: EventBus, cfg: Arc<ConfigStore>, dir: PathBuf, shutdown: CancellationToken) -> Arc<Self> {
        Arc::new(PluginManager { db, bus, cfg, dir, running: Mutex::new(HashMap::new()), logs: Mutex::new(HashMap::new()), crash_times: Mutex::new(HashMap::new()), shutdown })
    }

    fn log(&self, name: &str, line: impl Into<String>) {
        let mut l = self.logs.lock().unwrap();
        let q = l.entry(name.into()).or_default();
        q.push_back(format!("{} {}", chrono::Local::now().format("%H:%M:%S"), line.into()));
        while q.len() > 300 { q.pop_front(); }
    }
    pub fn logs(&self, name: &str) -> Vec<String> { self.logs.lock().unwrap().get(name).map(|q| q.iter().cloned().collect()).unwrap_or_default() }

    /// Register plugin directories that exist on disk but are unknown to the DB, and
    /// flag DB entries whose directory vanished.
    pub fn discover(&self) -> Result<Vec<String>> {
        let mut found = vec![];
        if let Ok(rd) = std::fs::read_dir(&self.dir) {
            for e in rd.flatten() {
                if !e.file_type().map(|t| t.is_dir()).unwrap_or(false) { continue; }
                let known: bool = self.db.with(|c| Ok(c.query_row("SELECT EXISTS(SELECT 1 FROM plugins WHERE path=?1)", [e.path().to_string_lossy()], |r| r.get(0))?))?;
                if known { continue; }
                match Manifest::load(&e.path()).and_then(|m| Ok((hash_tree(&e.path())?, m))) {
                    Ok((hash, m)) => { self.register(&m, &e.path(), &hash, "discovered")?; found.push(m.name); }
                    Err(err) => tracing::warn!(dir = %e.path().display(), error = %err, "ignoring invalid plugin directory"),
                }
            }
        }
        Ok(found)
    }

    fn register(&self, m: &Manifest, path: &Path, hash: &str, status: &str) -> Result<()> {
        let status = if m.compatibility().is_err() { "incompatible" } else { status };
        self.db.with(|c| {
            c.execute("INSERT INTO plugins(name,version,path,manifest,content_hash,enabled,granted,status,installed_at,updated_at) VALUES (?1,?2,?3,?4,?5,0,'[]',?6,?7,?7)
                ON CONFLICT(name) DO UPDATE SET version=?2,path=?3,manifest=?4,content_hash=?5,status=?6,enabled=0,granted='[]',crash_count=0,last_error=NULL,updated_at=?7",
                rusqlite::params![m.name, m.version, path.to_string_lossy(), serde_json::to_string(m)?, hash, status, now_ms()])?; Ok(())
        })
    }

    /// Install (or upgrade) from a source directory. The plugin starts disabled with no
    /// permissions; the user must grant them explicitly.
    pub async fn install_from_dir(self: &Arc<Self>, src: &Path) -> Result<PluginInfo> {
        let m = Manifest::load(src)?;
        let src_hash = hash_tree(src)?; // also rejects symlinks/size before copying
        if let Err(e) = m.compatibility() { return Err(Error::Incompatible(e)); }
        self.stop(&m.name).await;
        let dest = self.dir.join(&m.name);
        let staging = self.dir.join(format!(".staging-{}", crate::util::new_id()));
        copy_tree(src, &staging)?;
        let hash = hash_tree(&staging)?;
        if hash != src_hash { let _ = std::fs::remove_dir_all(&staging); return Err(Error::Conflict("plugin source changed during install".into())); }
        if dest.exists() { std::fs::remove_dir_all(&dest)?; }
        std::fs::rename(&staging, &dest)?;
        self.register(&m, &dest, &hash, "installed")?;
        self.db.audit("user", "plugin.install", json!({"name": m.name, "version": m.version, "requested": m.permissions}), "allowed");
        self.bus.emit("plugin.installed", json!({"name": m.name, "version": m.version}));
        self.info(&m.name)
    }

    pub fn list(&self) -> Result<Vec<PluginInfo>> {
        let names: Vec<String> = self.db.read(|c| { let mut st = c.prepare("SELECT name FROM plugins ORDER BY name")?; let v = st.query_map([], |r| r.get(0))?.collect::<rusqlite::Result<_>>()?; Ok(v) })?;
        names.iter().map(|n| self.info(n)).collect()
    }

    pub fn info(&self, name: &str) -> Result<PluginInfo> {
        let mut info = self.db.read(|c| c.query_row("SELECT name,version,manifest,enabled,granted,status,crash_count,last_error,installed_at FROM plugins WHERE name=?1", [name], |r| {
            let manifest: Manifest = serde_json::from_str(&r.get::<_, String>(2)?).map_err(|e| rusqlite::Error::FromSqlConversionFailure(2, rusqlite::types::Type::Text, Box::new(e)))?;
            Ok(PluginInfo { name: r.get(0)?, version: r.get(1)?, compatible: manifest.compatibility().is_ok(), compat_error: manifest.compatibility().err(), manifest,
                enabled: r.get::<_, i64>(3)? != 0, granted: serde_json::from_str(&r.get::<_, String>(4)?).unwrap_or_default(), status: r.get(5)?,
                crash_count: r.get(6)?, last_error: r.get(7)?, installed_at: r.get(8)?, running: false, sandbox: None, pid: None })
        }).map_err(|_| Error::not_found(format!("plugin {name}"))))?;
        if let Some(r) = self.running.lock().unwrap().get(name) { info.running = true; info.pid = r.pid; info.sandbox = Some(format!("{:?}", r.sandbox).to_lowercase()); }
        Ok(info)
    }

    pub async fn enable(self: &Arc<Self>, name: &str, grant: Vec<Permission>) -> Result<PluginInfo> {
        let info = self.info(name)?;
        if let Some(e) = &info.compat_error { return Err(Error::Incompatible(e.clone())); }
        for p in &grant {
            if !info.manifest.permissions.contains(p) { return Err(Error::PermissionDenied(format!("{p:?} was not requested by the plugin manifest"))); }
        }
        self.db.with(|c| { c.execute("UPDATE plugins SET enabled=1, granted=?2, status='enabled', crash_count=0, last_error=NULL, updated_at=?3 WHERE name=?1", rusqlite::params![name, serde_json::to_string(&grant)?, now_ms()])?; Ok(()) })?;
        self.crash_times.lock().unwrap().remove(name);
        self.db.audit("user", "plugin.enable", json!({"name": name, "granted": grant}), "allowed");
        self.start(name).await?;
        self.info(name)
    }

    pub async fn disable(&self, name: &str) -> Result<()> {
        self.info(name)?;
        self.stop(name).await;
        self.db.with(|c| { c.execute("UPDATE plugins SET enabled=0, status='disabled', updated_at=?2 WHERE name=?1", rusqlite::params![name, now_ms()])?; Ok(()) })?;
        self.db.audit("user", "plugin.disable", json!({"name": name}), "allowed");
        Ok(())
    }

    pub async fn uninstall(&self, name: &str) -> Result<()> {
        let info = self.info(name)?;
        self.stop(name).await;
        let path = self.db.with(|c| Ok(c.query_row("SELECT path FROM plugins WHERE name=?1", [name], |r| r.get::<_, String>(0))?))?;
        // Only ever delete inside our own plugins directory.
        let p = PathBuf::from(&path);
        if p.starts_with(&self.dir) && p.exists() { std::fs::remove_dir_all(&p)?; }
        self.db.with(|c| { c.execute("DELETE FROM plugins WHERE name=?1", [name])?; Ok(()) })?;
        self.db.audit("user", "plugin.uninstall", json!({"name": info.name}), "allowed");
        Ok(())
    }

    pub async fn start_enabled(self: &Arc<Self>) {
        let Ok(list) = self.list() else { return };
        for p in list.into_iter().filter(|p| p.enabled) {
            if let Err(e) = self.start(&p.name).await { tracing::error!(plugin = %p.name, error = %e, "failed to start plugin"); }
        }
    }

    async fn stop(&self, name: &str) {
        let r = self.running.lock().unwrap().remove(name);
        if let Some(r) = r {
            r.stop.cancel();
            for (_, tx) in r.pending.lock().unwrap().drain() { let _ = tx.send(Err(Error::Plugin("plugin stopped".into()))); }
        }
    }

    pub async fn restart(self: &Arc<Self>, name: &str) -> Result<()> {
        self.stop(name).await;
        self.crash_times.lock().unwrap().remove(name);
        self.db.with(|c| { c.execute("UPDATE plugins SET crash_count=0, status='enabled' WHERE name=?1 AND enabled=1", [name])?; Ok(()) })?;
        self.start(name).await
    }

    fn start(self: &Arc<Self>, name: &str) -> crate::automation::BoxFuture<'_, Result<()>> {
        let name = name.to_string();
        Box::pin(async move {
            let pc = self.cfg.get().plugins;
            if !pc.enabled { return Err(Error::Plugin("plugins are disabled in settings".into())); }
            let (path, hash, manifest, granted): (String, String, Manifest, Vec<Permission>) = self.db.with(|c| c.query_row(
                "SELECT path, content_hash, manifest, granted FROM plugins WHERE name=?1 AND enabled=1", [&name],
                |r| Ok((r.get(0)?, r.get(1)?, serde_json::from_str(&r.get::<_, String>(2)?).unwrap_or_else(|_| empty_manifest()), serde_json::from_str(&r.get::<_, String>(3)?).unwrap_or_default())))
                .map_err(|_| Error::not_found("enabled plugin")))?;
            if let Err(e) = manifest.compatibility() { self.set_status(&name, "incompatible", Some(&e)); return Err(Error::Incompatible(e)); }
            let dir = PathBuf::from(&path);
            let now_hash = hash_tree(&dir)?;
            if now_hash != hash {
                self.set_status(&name, "tampered", Some("plugin files changed since installation; reinstall to trust the new content"));
                self.db.audit("system", "plugin.tamper", json!({"name": name}), "denied");
                return Err(Error::Security("plugin content hash mismatch (tampered?)".into()));
            }
            let mode = if bubblewrap_available() { SandboxMode::Bubblewrap } else if pc.require_sandbox {
                self.set_status(&name, "blocked", Some("no OS sandbox available (bubblewrap) and plugins.require_sandbox = true"));
                return Err(Error::Security("refusing to run plugin without sandbox (install bubblewrap or set plugins.require_sandbox=false)".into()));
            } else { SandboxMode::None };
            let roots = self.cfg.get().workspace.roots.clone();
            let (prog, args) = build_command(&dir, &manifest, &granted, &roots, &mode);
            let mut cmd = tokio::process::Command::new(&prog);
            cmd.args(&args).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(true).process_group(0);
            if mode == SandboxMode::None { cmd.current_dir(&dir).env_clear().env("PATH", "/usr/local/bin:/usr/bin:/bin").env("HOME", &dir).env("FORGE_PLUGIN", &name); }
            let mem = pc.memory_limit_mb * 1024 * 1024; let cpu = pc.cpu_time_limit_secs; let no_sandbox = mode == SandboxMode::None;
            unsafe {
                cmd.pre_exec(move || {
                    let set = |res, v: u64| { let l = libc::rlimit { rlim_cur: v as libc::rlim_t, rlim_max: v as libc::rlim_t }; libc::setrlimit(res, &l); };
                    set(libc::RLIMIT_AS, mem); set(libc::RLIMIT_CPU, cpu); set(libc::RLIMIT_NOFILE, 256); set(libc::RLIMIT_CORE, 0);
                    if no_sandbox { libc::prctl(libc::PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0); }
                    Ok(())
                });
            }
            let mut child = cmd.spawn().map_err(|e| Error::Plugin(format!("spawn failed: {e}")))?;
            let pid = child.id();
            let stdin = child.stdin.take().unwrap();
            let stdout = child.stdout.take().unwrap();
            let stderr = child.stderr.take().unwrap();
            let (tx, mut rx) = mpsc::channel::<String>(256);
            let stop = self.shutdown.child_token();
            let run = Arc::new(Running { stdin: tx, pending: Arc::new(Mutex::new(HashMap::new())), next_id: AtomicU64::new(1), stop: stop.clone(), pid,
                sandbox: mode.clone(), granted: granted.clone(), subscribes: manifest.subscribes.clone(), consecutive_timeouts: AtomicU64::new(0) });
            self.running.lock().unwrap().insert(name.clone(), run.clone());
            self.log(&name, format!("started pid={} sandbox={mode:?} granted={}", pid.map(|p| p.to_string()).unwrap_or_else(|| "?".into()),
                granted.iter().map(|g| serde_json::to_value(g).ok().and_then(|v| v.as_str().map(String::from)).unwrap_or_default()).collect::<Vec<_>>().join(",")));

            // writer
            let mut stdin = stdin;
            tokio::spawn(async move { while let Some(l) = rx.recv().await { if stdin.write_all(l.as_bytes()).await.is_err() || stdin.write_all(b"\n").await.is_err() || stdin.flush().await.is_err() { break; } } });
            // stderr → log ring
            { let me = self.clone(); let n = name.clone(); tokio::spawn(async move {
                let mut r = BufReader::new(stderr);
                loop { match read_line_limited(&mut r, 8192).await { Ok(Some(l)) => me.log(&n, format!("stderr: {}", String::from_utf8_lossy(&l))), Ok(None) => break, Err(_) => continue } }
            }); }
            // reader / dispatcher / supervisor
            { let me = self.clone(); let n = name.clone(); let run2 = run.clone(); tokio::spawn(async move {
                let mut r = BufReader::new(stdout);
                let mut window = (Instant::now(), 0u32);
                let reason: String = loop {
                    let line = tokio::select! { l = read_line_limited(&mut r, MAX_LINE) => l, _ = stop.cancelled() => break "stopped".into() };
                    match line {
                        Ok(None) => break "process exited".into(),
                        Err(e) => break format!("protocol violation: {e}"),
                        Ok(Some(bytes)) => {
                            let Ok(msg) = serde_json::from_slice::<Value>(&bytes) else { me.log(&n, "ignored non-JSON line on stdout"); continue };
                            if window.0.elapsed() >= Duration::from_secs(1) { window = (Instant::now(), 0); }
                            window.1 += 1;
                            me.handle_message(&n, &run2, msg, window.1 > HOST_CALLS_PER_SEC).await;
                        }
                    }
                };
                // Teardown: kill the whole process group, collect exit status.
                if let Some(p) = pid { unsafe { libc::kill(-(p as i32), libc::SIGKILL); } }
                let status = tokio::time::timeout(Duration::from_secs(3), child.wait()).await.ok().and_then(|r| r.ok());
                for (_, tx) in run2.pending.lock().unwrap().drain() { let _ = tx.send(Err(Error::Plugin(format!("plugin terminated: {reason}")))); }
                let was_current = { let mut g = me.running.lock().unwrap(); match g.get(&n) { Some(cur) if Arc::ptr_eq(cur, &run2) => { g.remove(&n); true } _ => false } };
                if reason == "stopped" || me.shutdown.is_cancelled() || !was_current { me.log(&n, "stopped"); return; }
                me.on_crash(&n, &format!("{reason} (status: {status:?})")).await;
            }); }

            // Handshake: must answer `initialize` within the timeout or it is killed.
            // Cold start (interpreter + sandbox setup) gets a more generous budget than calls.
            let init = self.request_with_timeout(&name, &run, "initialize", json!({"api_version": HOST_API_VERSION, "plugin": name, "granted": granted}),
                Duration::from_millis(pc.request_timeout_ms).max(Duration::from_secs(10))).await;
            match init {
                Ok(v) => {
                    self.set_status(&name, "running", None);
                    self.log(&name, format!("initialized: {v}"));
                    self.bus.emit("plugin.started", json!({"name": name}));
                    Ok(())
                }
                Err(e) => {
                    self.log(&name, format!("handshake failed: {e}"));
                    self.stop(&name).await;
                    self.set_status(&name, "error", Some(&format!("handshake failed: {e}")));
                    Err(Error::Plugin(format!("handshake failed: {e}")))
                }
            }
        })
    }

    async fn on_crash(self: &Arc<Self>, name: &str, reason: &str) {
        let tail = self.logs(name).into_iter().rev().take(5).collect::<Vec<_>>().into_iter().rev().collect::<Vec<_>>().join("\n");
        let err = format!("{reason}\n{tail}");
        let max = self.cfg.get().plugins.max_restarts as usize;
        let n_recent = {
            let mut ct = self.crash_times.lock().unwrap();
            let q = ct.entry(name.into()).or_default();
            q.push_back(Instant::now());
            while q.front().is_some_and(|t| t.elapsed() > Duration::from_secs(300)) { q.pop_front(); }
            q.len()
        };
        let _ = self.db.with(|c| { c.execute("UPDATE plugins SET crash_count=crash_count+1, last_error=?2 WHERE name=?1", rusqlite::params![name, crate::util::truncate(&err, 4000)])?; Ok(()) });
        tracing::warn!(plugin = name, reason, recent_crashes = n_recent, "plugin crashed");
        self.log(name, format!("CRASH: {reason}"));
        self.bus.emit("plugin.crashed", json!({"name": name, "reason": reason, "recent_crashes": n_recent}));
        if n_recent > max {
            self.set_status(name, "quarantined", Some(&format!("crashed {n_recent} times in 5 minutes; not restarting automatically. {reason}")));
            self.bus.emit("plugin.quarantined", json!({"name": name}));
            return;
        }
        self.set_status(name, "restarting", Some(reason));
        let delay = Duration::from_millis(500 * (1u64 << n_recent.min(6)));
        let me = self.clone(); let n = name.to_string();
        tokio::spawn(async move {
            tokio::select! { _ = tokio::time::sleep(delay) => {}, _ = me.shutdown.cancelled() => return }
            if let Err(e) = me.start(&n).await { tracing::error!(plugin = %n, error = %e, "restart failed"); }
        });
    }

    fn set_status(&self, name: &str, status: &str, err: Option<&str>) {
        let _ = self.db.with(|c| { c.execute("UPDATE plugins SET status=?2, last_error=COALESCE(?3,last_error), updated_at=?4 WHERE name=?1", rusqlite::params![name, status, err, now_ms()])?; Ok(()) });
    }

    async fn request_on(&self, name: &str, run: &Arc<Running>, method: &str, params: Value) -> Result<Value> {
        let timeout = Duration::from_millis(self.cfg.get().plugins.request_timeout_ms);
        self.request_with_timeout(name, run, method, params, timeout).await
    }

    async fn request_with_timeout(&self, name: &str, run: &Arc<Running>, method: &str, params: Value, timeout: Duration) -> Result<Value> {
        let id = run.next_id.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = oneshot::channel();
        run.pending.lock().unwrap().insert(id, tx);
        let msg = json!({"jsonrpc": "2.0", "id": id, "method": method, "params": params}).to_string();
        if run.stdin.send(msg).await.is_err() { run.pending.lock().unwrap().remove(&id); return Err(Error::Plugin("plugin is not accepting input".into())); }
        match tokio::time::timeout(timeout, rx).await {
            Ok(Ok(r)) => { run.consecutive_timeouts.store(0, Ordering::Relaxed); r }
            Ok(Err(_)) => Err(Error::Plugin("plugin terminated".into())),
            Err(_) => {
                run.pending.lock().unwrap().remove(&id);
                let n = run.consecutive_timeouts.fetch_add(1, Ordering::Relaxed) + 1;
                self.log(name, format!("request '{method}' timed out ({n} consecutive)"));
                if n >= 3 { self.log(name, "unresponsive; killing"); if let Some(p) = run.pid { unsafe { libc::kill(-(p as i32), libc::SIGKILL); } } }
                Err(Error::Timeout(format!("plugin {name} did not answer '{method}' within {timeout:?}")))
            }
        }
    }

    /// Invoke a plugin command declared in its manifest.
    pub async fn invoke(&self, name: &str, command: &str, params: Value) -> Result<Value> {
        let run = self.running.lock().unwrap().get(name).cloned().ok_or_else(|| Error::Plugin(format!("plugin {name} is not running")))?;
        let info = self.info(name)?;
        if !info.manifest.commands.iter().any(|c| c.id == command) { return Err(Error::not_found(format!("plugin {name} has no command {command:?}"))); }
        self.request_on(name, &run, "command", json!({"command": command, "params": params})).await
    }

    async fn handle_message(&self, name: &str, run: &Arc<Running>, msg: Value, rate_limited: bool) {
        // Response to one of our requests?
        if msg.get("method").is_none() {
            if let Some(id) = msg.get("id").and_then(|v| v.as_u64()) {
                if let Some(tx) = run.pending.lock().unwrap().remove(&id) {
                    let r = match msg.get("error") { Some(e) => Err(Error::Plugin(e.get("message").and_then(|m| m.as_str()).unwrap_or("plugin error").to_string())), None => Ok(msg.get("result").cloned().unwrap_or(Value::Null)) };
                    let _ = tx.send(r);
                }
            }
            return;
        }
        let method = msg["method"].as_str().unwrap_or("").to_string();
        let id = msg.get("id").cloned();
        let params = msg.get("params").cloned().unwrap_or(Value::Null);
        let result = if rate_limited { Err((-32005, "rate limited".to_string())) } else { self.host_call(name, run, &method, params).await };
        if let Some(id) = id {
            let resp = match result { Ok(v) => json!({"jsonrpc":"2.0","id":id,"result":v}), Err((code, m)) => json!({"jsonrpc":"2.0","id":id,"error":{"code":code,"message":m}}) };
            let _ = run.stdin.send(resp.to_string()).await;
        }
    }

    /// The host API exposed to plugins. Every method is permission-gated.
    async fn host_call(&self, name: &str, run: &Arc<Running>, method: &str, params: Value) -> std::result::Result<Value, (i64, String)> {
        let need = |p: Permission| -> std::result::Result<(), (i64, String)> {
            if run.granted.contains(&p) { Ok(()) } else {
                self.db.audit(&format!("plugin:{name}"), method, json!({"required": p}), "denied");
                self.log(name, format!("DENIED {method}: missing permission {p:?}"));
                Err((-32001, format!("permission denied: {method} requires {}", serde_json::to_value(p).unwrap().as_str().unwrap_or(""))))
            }
        };
        match method {
            "log" => { self.log(name, format!("log: {}", crate::util::truncate(params.get("message").and_then(|m| m.as_str()).unwrap_or(""), 2000))); Ok(Value::Null) }
            "projects.list" => {
                need(Permission::ProjectsRead)?;
                let db = self.db.clone();
                let list = tokio::task::spawn_blocking(move || crate::workspace::list(&db)).await
                    .map_err(|e| (-32000, e.to_string()))?.map_err(|e| (-32000, e.to_string()))?;
                Ok(Value::Array(list.into_iter().filter(|p| !p.missing).map(|p| json!({"id": p.id, "name": p.name, "path": p.path,
                    "languages": p.languages.iter().map(|l| l.name.clone()).collect::<Vec<_>>(), "frameworks": p.frameworks,
                    "branch": p.git.and_then(|g| g.branch)})).collect()))
            }
            "notify" => {
                need(Permission::Notify)?;
                let t = params.get("title").and_then(|v| v.as_str()).unwrap_or("").chars().take(200).collect::<String>();
                let m = params.get("message").and_then(|v| v.as_str()).unwrap_or("").chars().take(2000).collect::<String>();
                self.bus.publish(Event::new("notification", json!({"title": t, "message": m, "level": "info", "plugin": name}), Source::Plugin { name: name.into() }));
                Ok(json!({"ok": true}))
            }
            "events.emit" => {
                need(Permission::EventsEmit)?;
                let kind = params.get("kind").and_then(|v| v.as_str()).unwrap_or("");
                if kind.is_empty() || kind.len() > 100 || !kind.chars().all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '_' || c == '-') { return Err((-32602, "invalid kind".into())); }
                let payload = params.get("payload").cloned().unwrap_or(Value::Null);
                if payload.to_string().len() > 64 * 1024 { return Err((-32602, "payload too large".into())); }
                // Namespacing: a plugin can never impersonate core events like `project.discovered`.
                let e = self.bus.publish(Event::new(format!("plugin.{name}.{kind}"), payload, Source::Plugin { name: name.into() }));
                Ok(json!({"id": e.id, "kind": e.kind}))
            }
            "storage.get" | "storage.set" | "storage.delete" => {
                need(Permission::Storage)?;
                let key = params.get("key").and_then(|v| v.as_str()).unwrap_or("").to_string();
                if key.is_empty() || key.len() > 200 { return Err((-32602, "invalid key".into())); }
                let n = name.to_string();
                let r = match method {
                    "storage.get" => self.db.with(|c| Ok(c.query_row("SELECT value FROM plugin_kv WHERE plugin=?1 AND key=?2", [&n, &key], |r| r.get::<_, String>(0)).ok()))
                        .map(|v| v.and_then(|s| serde_json::from_str(&s).ok()).unwrap_or(Value::Null)),
                    "storage.set" => {
                        let v = params.get("value").cloned().unwrap_or(Value::Null).to_string();
                        if v.len() > 256 * 1024 { return Err((-32602, "value too large".into())); }
                        self.db.with(|c| {
                            let count: i64 = c.query_row("SELECT COUNT(*) FROM plugin_kv WHERE plugin=?1", [&n], |r| r.get(0))?;
                            if count >= 1000 { return Err(Error::invalid("storage quota exceeded (1000 keys)")); }
                            c.execute("INSERT INTO plugin_kv(plugin,key,value) VALUES (?1,?2,?3) ON CONFLICT(plugin,key) DO UPDATE SET value=?3", [&n, &key, &v])?; Ok(Value::Bool(true)) })
                    }
                    _ => self.db.with(|c| { c.execute("DELETE FROM plugin_kv WHERE plugin=?1 AND key=?2", [&n, &key])?; Ok(Value::Bool(true)) }),
                };
                r.map_err(|e| (-32000, e.to_string()))
            }
            _ => Err((-32601, format!("unknown method {method}"))),
        }
    }

    /// Plugins available in the configured local catalog folders (`plugins.catalog_dirs`),
    /// annotated with install state, compatibility and whether an update is available.
    /// Offline by design: a catalog is any folder of plugin folders.
    pub fn catalog(&self) -> Result<Vec<CatalogEntry>> {
        let installed: HashMap<String, String> = self.list()?.into_iter().map(|p| (p.name, p.version)).collect();
        let mut out = vec![];
        for dir in self.cfg.get().plugins.catalog_dirs {
            let Ok(rd) = std::fs::read_dir(&dir) else { continue };
            for e in rd.flatten() {
                if !e.file_type().map(|t| t.is_dir()).unwrap_or(false) { continue; }
                let Ok(m) = Manifest::load(&e.path()) else { continue };
                let iv = installed.get(&m.name).cloned();
                let update = iv.as_ref().is_some_and(|v| match (semver::Version::parse(v), semver::Version::parse(&m.version)) { (Ok(a), Ok(b)) => b > a, _ => false });
                out.push(CatalogEntry { compatible: m.compatibility().is_ok(), compat_error: m.compatibility().err(), path: e.path().display().to_string(),
                    installed_version: iv, update_available: update, manifest: m });
            }
        }
        out.sort_by(|a, b| a.manifest.name.cmp(&b.manifest.name));
        out.dedup_by(|a, b| a.manifest.name == b.manifest.name);
        Ok(out)
    }

    /// Forward bus events to subscribed plugins (never a plugin's own events → no echo loops).
    pub fn start_event_forwarding(self: &Arc<Self>) {
        let me = self.clone();
        let mut rx = self.bus.subscribe();
        tokio::spawn(async move {
            loop {
                let ev = tokio::select! { r = rx.recv() => r, _ = me.shutdown.cancelled() => break };
                let ev = match ev { Ok(e) => e, Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue, Err(_) => break };
                if ev.ephemeral { continue; }
                let targets: Vec<(String, Arc<Running>)> = me.running.lock().unwrap().iter()
                    .filter(|(n, r)| r.granted.contains(&Permission::EventsSubscribe) && r.subscribes.iter().any(|p| kind_matches(p, &ev.kind))
                        && ev.source != Source::Plugin { name: (*n).clone() })
                    .map(|(n, r)| (n.clone(), r.clone())).collect();
                for (_, r) in targets {
                    let msg = json!({"jsonrpc":"2.0","method":"event","params": {"kind": ev.kind, "payload": ev.payload, "ts": ev.ts}}).to_string();
                    let _ = r.stdin.try_send(msg); // drop if the plugin is not keeping up
                }
            }
        });
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct CatalogEntry {
    pub manifest: Manifest,
    pub path: String,
    pub installed_version: Option<String>,
    pub update_available: bool,
    pub compatible: bool,
    pub compat_error: Option<String>,
}

fn empty_manifest() -> Manifest {
    Manifest { name: String::new(), version: "0.0.0".into(), description: String::new(), author: String::new(), category: String::new(), forge_api: "0".into(), entry: vec![], permissions: vec![], subscribes: vec![], commands: vec![] }
}

/// Read one `\n`-terminated line, failing (instead of allocating without bound) if it
/// exceeds `max` bytes. Protects the host from memory-exhaustion by a hostile plugin.
pub async fn read_line_limited<R: AsyncBufRead + Unpin>(r: &mut R, max: usize) -> std::io::Result<Option<Vec<u8>>> {
    let mut out = Vec::new();
    loop {
        let buf = r.fill_buf().await?;
        if buf.is_empty() { return Ok(if out.is_empty() { None } else { Some(out) }); }
        if let Some(i) = buf.iter().position(|b| *b == b'\n') {
            if out.len() + i > max { return Err(std::io::Error::new(std::io::ErrorKind::InvalidData, "line too long")); }
            out.extend_from_slice(&buf[..i]);
            r.consume(i + 1);
            return Ok(Some(out));
        }
        let n = buf.len();
        if out.len() + n > max { return Err(std::io::Error::new(std::io::ErrorKind::InvalidData, "line too long")); }
        out.extend_from_slice(buf);
        r.consume(n);
    }
}
