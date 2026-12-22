//! FORGE core engine.
//!
//! ```text
//!            ┌────────────── EventBus (broadcast + durable batcher) ───────────────┐
//!            │                                                                      │
//!  Workspace ─┤  Monitor ─┤  Automation Engine ─┤  Plugin Manager ─┤  Task runner ─┤
//!            │                                                                      │
//!            └──────────── Db (SQLite WAL, migrations) · ConfigStore (TOML) ───────┘
//! ```
//! `Core` owns all modules and is the single composition root. The HTTP server and the
//! CLI are thin adapters over it.

pub mod analytics;
pub mod automation;
pub mod config;
pub mod db;
pub mod error;
pub mod events;
pub mod exec;
pub mod monitor;
pub mod paths;
pub mod plugins;
pub mod search;
pub mod util;
pub mod workspace;

pub use error::{Error, Result};

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use serde::Serialize;
use serde_json::{json, Value};
use tokio_util::sync::CancellationToken;
use automation::{ActionHost, BoxFuture, Engine};
use config::ConfigStore;
use db::Db;
use events::{Event, EventBus, Source};
use exec::{CommandSpec, ExecPolicy, ExecResult, Executor};
use monitor::Monitor;
use paths::AppPaths;
use plugins::PluginManager;
use util::now_ms;

#[derive(Debug, Clone)]
pub struct StartOptions {
    pub monitor: bool,
    /// Automation listeners + scheduler.
    pub background: bool,
    /// Periodic workspace scanning.
    pub auto_scan: bool,
    pub plugins: bool,
}
impl Default for StartOptions { fn default() -> Self { StartOptions { monitor: true, background: true, auto_scan: true, plugins: true } } }

#[derive(Debug, Clone, Serialize)]
pub struct TaskRun { pub id: String, pub project_id: Option<i64>, pub label: String, pub command: Vec<String>, pub cwd: String, pub status: String, pub exit_code: Option<i32>, pub output: String, pub started_at: i64, pub finished_at: Option<i64> }

pub struct Core {
    pub paths: AppPaths,
    pub db: Db,
    pub bus: EventBus,
    pub config: Arc<ConfigStore>,
    pub monitor: Arc<Monitor>,
    pub engine: Arc<Engine>,
    pub plugins: Arc<PluginManager>,
    pub exec: Executor,
    pub shutdown: CancellationToken,
    pub started_at: i64,
    pub recovery_log: Mutex<Vec<String>>,
    scan_lock: tokio::sync::Mutex<()>,
    tasks: Mutex<HashMap<String, CancellationToken>>,
    _lock: std::fs::File,
}

/// Exclusive advisory lock on `run/forge.lock`: two FORGE daemons on the same data
/// directory would double-fire schedules and race on plugin processes.
fn acquire_instance_lock(paths: &AppPaths) -> Result<std::fs::File> {
    use std::os::unix::io::AsRawFd;
    let f = std::fs::OpenOptions::new().create(true).truncate(false).write(true).open(paths.run.join("forge.lock"))?;
    let r = unsafe { libc::flock(f.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) };
    if r != 0 { return Err(Error::Conflict(format!("another FORGE instance is using {}", paths.root.display()))); }
    Ok(f)
}

impl Core {
    pub async fn start(paths: AppPaths, opts: StartOptions) -> Result<Arc<Core>> {
        paths.ensure()?;
        let lock = acquire_instance_lock(&paths)?;
        let config = ConfigStore::load(&paths.config, &paths.config_backups)?;
        let mut recovery = vec![];
        {
            let r = config.report.read().unwrap();
            if let Some(q) = &r.quarantined { recovery.push(format!("Configuration was corrupt; quarantined to {} and restored from {}", q.display(), r.source)); }
            if let Some(v) = r.migrated_from { recovery.push(format!("Configuration migrated from schema v{v} to v{}", config::CONFIG_VERSION)); }
        }
        let p = paths.db.clone();
        let db = tokio::task::spawn_blocking(move || Db::open(&p)).await.map_err(|e| Error::Other(e.to_string()))??;
        let ic = db.integrity_check()?;
        if ic != "ok" { recovery.push(format!("Database integrity check reported: {ic}")); tracing::error!(%ic, "database integrity problem"); }
        let bus = EventBus::with_persistence(db.clone());
        let shutdown = CancellationToken::new();
        let cfg = config.get();
        let exec = Executor::new(cfg.exec.max_concurrent);
        let engine = Engine::new(db.clone(), bus.clone(), config.clone(), exec.clone(), shutdown.clone());
        let plugins = PluginManager::new(db.clone(), bus.clone(), config.clone(), paths.plugins.clone(), shutdown.clone());
        let core = Arc::new(Core {
            paths, db: db.clone(), bus: bus.clone(), config: config.clone(), monitor: Monitor::new(), engine: engine.clone(), plugins: plugins.clone(),
            exec, shutdown: shutdown.clone(), started_at: now_ms(), recovery_log: Mutex::new(vec![]), scan_lock: tokio::sync::Mutex::new(()),
            tasks: Mutex::new(HashMap::new()), _lock: lock,
        });
        engine.set_host(Arc::new(HostAdapter(Arc::downgrade(&core))));

        // ---- crash recovery (before accepting new work)
        let n = db.with(|c| Ok(c.execute("UPDATE task_runs SET status='interrupted', finished_at=?1 WHERE status='running'", [now_ms()])?))?;
        if n > 0 { recovery.push(format!("{n} task run(s) were interrupted by the previous shutdown")); }
        // Anomaly tracking state lives in the monitor's memory; anomalies left open by a
        // previous process can never be resolved by this one, so close them now.
        let closed = db.with(|c| Ok(c.execute("UPDATE anomalies SET resolved_at=?1 WHERE resolved_at IS NULL", [now_ms()])?))?;
        if closed > 0 { tracing::info!(closed, "closed anomalies left open by the previous run"); }
        for (run, action) in engine.recover()? { recovery.push(format!("Workflow run {run}: {action}")); }
        for r in &recovery { tracing::warn!(recovery = %r); }
        *core.recovery_log.lock().unwrap() = recovery;

        if opts.monitor { core.monitor.start(config.clone(), db.clone(), bus.clone(), shutdown.clone()); }
        if opts.background { engine.start(); }
        if opts.auto_scan {
            let c2 = core.clone();
            tokio::spawn(async move {
                // Initial scan shortly after start, then periodically.
                tokio::select! { _ = tokio::time::sleep(Duration::from_secs(1)) => {}, _ = c2.shutdown.cancelled() => return }
                loop {
                    if let Err(e) = c2.scan().await { if !matches!(e, Error::Conflict(_)) { tracing::error!(error = %e, "background scan failed"); } }
                    let every = c2.config.get().workspace.auto_scan_interval_secs.max(60);
                    tokio::select! { _ = tokio::time::sleep(Duration::from_secs(every)) => {}, _ = c2.shutdown.cancelled() => return }
                }
            });
        }
        if opts.plugins {
            let _ = plugins.discover();
            plugins.start_event_forwarding();
            plugins.start_enabled().await;
        }
        bus.emit("core.started", json!({"version": env!("CARGO_PKG_VERSION")}));
        Ok(core)
    }

    /// Roots a command may run in: configured workspace roots plus every known project.
    pub fn exec_policy(&self) -> ExecPolicy {
        let cfg = self.config.get();
        let mut roots: Vec<PathBuf> = cfg.workspace.roots.clone();
        if let Ok(ps) = workspace::list(&self.db) { roots.extend(ps.into_iter().filter(|p| !p.missing).map(|p| PathBuf::from(p.path))); }
        ExecPolicy { allowed_programs: cfg.exec.allowed_programs, allowed_roots: roots,
            default_timeout: Duration::from_secs(cfg.exec.default_timeout_secs), max_output_bytes: cfg.exec.max_output_bytes }
    }

    /// Single-flight workspace scan.
    pub async fn scan(&self) -> Result<workspace::ScanReport> {
        let _g = self.scan_lock.try_lock().map_err(|_| Error::Conflict("a workspace scan is already running".into()))?;
        let cfg = self.config.get().workspace;
        self.bus.emit("workspace.scan.started", json!({"roots": cfg.roots}));
        let start = std::time::Instant::now();
        let roots = cfg.roots.clone();
        let analyses = tokio::task::spawn_blocking(move || {
            let dirs = workspace::discover(&cfg.roots, cfg.scan_depth, &cfg.ignore_dirs);
            // Analyse in a small worker pool: bounded parallelism keeps the machine responsive.
            let workers = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(2).clamp(1, 4);
            let queue = Arc::new(Mutex::new(dirs));
            let out = Arc::new(Mutex::new(vec![]));
            std::thread::scope(|s| {
                for _ in 0..workers {
                    let (q, o) = (queue.clone(), out.clone());
                    s.spawn(move || loop {
                        let next = q.lock().unwrap().pop();
                        let Some(d) = next else { break };
                        let a = workspace::analyze(&d);
                        o.lock().unwrap().push(a);
                    });
                }
            });
            Arc::try_unwrap(out).map(|m| m.into_inner().unwrap()).unwrap_or_default()
        }).await.map_err(|e| Error::Other(e.to_string()))?;
        let found_paths: HashSet<String> = analyses.iter().map(|a| a.path.to_string_lossy().to_string()).collect();
        let (new_ids, missing, errors) = self.db.call(move |c| {
            let tx = c.transaction()?;
            let mut new_ids = vec![]; let mut errors = vec![];
            for a in &analyses {
                match workspace::upsert(&tx, a) { Ok((id, true)) => new_ids.push((id, a.name.clone(), a.path.to_string_lossy().to_string())), Ok(_) => {}, Err(e) => errors.push(format!("{}: {e}", a.path.display())) }
            }
            let missing = workspace::mark_missing(&tx, &roots, &found_paths)?;
            tx.commit()?;
            Ok((new_ids, missing, errors))
        }).await?;
        for (id, name, path) in &new_ids { self.bus.emit("project.discovered", json!({"project_id": id, "name": name, "path": path})); }
        let report = workspace::ScanReport { roots: self.config.get().workspace.roots.iter().map(|r| r.display().to_string()).collect(),
            found: workspace::list(&self.db)?.iter().filter(|p| !p.missing).count(), new: new_ids.len(), missing, duration_ms: start.elapsed().as_millis() as u64, errors };
        self.bus.emit("workspace.scan.completed", serde_json::to_value(&report)?);
        Ok(report)
    }

    /// Refresh a single project (e.g. after running git commands).
    pub async fn refresh_project(&self, id: i64) -> Result<workspace::Project> {
        let p = workspace::get(&self.db, id)?;
        let path = PathBuf::from(&p.path);
        let a = tokio::task::spawn_blocking(move || workspace::analyze(&path)).await.map_err(|e| Error::Other(e.to_string()))?;
        self.db.call(move |c| workspace::upsert(c, &a).map(|_| ())).await?;
        self.bus.emit("project.updated", json!({"project_id": id}));
        workspace::get(&self.db, id)
    }

    fn resolve_task(&self, project_id: i64, task_id: &str) -> Result<(workspace::Project, workspace::TaskDef)> {
        let p = workspace::get(&self.db, project_id)?;
        if p.missing { return Err(Error::NotFound("project directory no longer exists".into())); }
        // Only tasks discovered from the project itself can be run by id: callers cannot
        // smuggle arbitrary programs through this API.
        let t = p.tasks.iter().find(|t| t.id == task_id).cloned().ok_or_else(|| Error::not_found(format!("task {task_id:?} in project {}", p.name)))?;
        Ok((p, t))
    }

    async fn execute_task(&self, run_id: &str, project_id: Option<i64>, label: &str, spec: CommandSpec, cancel: CancellationToken) -> Result<ExecResult> {
        let policy = self.exec_policy();
        exec::validate(&spec, &policy)?; // fail fast, before recording a run
        let mut argv = vec![spec.program.clone()]; argv.extend(spec.args.clone());
        let (rid, lbl, cwd, cmd) = (run_id.to_string(), label.to_string(), spec.cwd.to_string_lossy().to_string(), serde_json::to_string(&argv)?);
        self.db.call(move |c| { c.execute("INSERT INTO task_runs(id,project_id,label,command,cwd,status,started_at) VALUES (?1,?2,?3,?4,?5,'running',?6)", rusqlite::params![rid, project_id, lbl, cmd, cwd, now_ms()])?; Ok(()) }).await?;
        self.db.audit("user", "task.run", json!({"run_id": run_id, "argv": argv, "cwd": spec.cwd}), "allowed");
        self.bus.emit("task.started", json!({"run_id": run_id, "project_id": project_id, "label": label}));
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<String>();
        let bus = self.bus.clone(); let rid = run_id.to_string();
        let fwd = tokio::spawn(async move { while let Some(l) = rx.recv().await { bus.publish(Event::new("task.output", json!({"run_id": rid, "line": l}), Source::System).ephemeral()); } });
        let res = self.exec.run(&spec, &policy, cancel, Some(tx)).await;
        let _ = fwd.await;
        let (status, code, output) = match &res {
            Ok(r) => (match r.kind { exec::ExitKind::Timeout => "timeout", exec::ExitKind::Cancelled => "cancelled", _ if r.success() => "succeeded", _ => "failed" }, r.exit_code, r.output.clone()),
            Err(e) => ("failed", None, e.to_string()),
        };
        let rid = run_id.to_string(); let st = status.to_string(); let out = output.clone();
        self.db.call(move |c| { c.execute("UPDATE task_runs SET status=?2, exit_code=?3, output=?4, finished_at=?5 WHERE id=?1", rusqlite::params![rid, st, code, out, now_ms()])?; Ok(()) }).await?;
        self.bus.emit("task.finished", json!({"run_id": run_id, "project_id": project_id, "label": label, "status": status, "exit_code": code}));
        res
    }

    /// Start a discovered project task in the background; returns the run id.
    pub async fn start_task(self: &Arc<Self>, project_id: i64, task_id: &str) -> Result<String> {
        let (p, t) = self.resolve_task(project_id, task_id)?;
        let spec = CommandSpec { program: t.program.clone(), args: t.args.clone(), cwd: PathBuf::from(&p.path), env: Default::default(), timeout_secs: None };
        exec::validate(&spec, &self.exec_policy())?;
        let run_id = util::new_id();
        let cancel = self.shutdown.child_token();
        self.tasks.lock().unwrap().insert(run_id.clone(), cancel.clone());
        let me = self.clone(); let rid = run_id.clone();
        tokio::spawn(async move {
            let _ = me.execute_task(&rid, Some(project_id), &format!("{} · {}", p.name, t.label), spec, cancel).await;
            me.tasks.lock().unwrap().remove(&rid);
        });
        Ok(run_id)
    }

    /// Run an ad-hoc command (argv) inside a project, in the background.
    pub async fn start_command(self: &Arc<Self>, project_id: i64, program: String, args: Vec<String>) -> Result<String> {
        let p = workspace::get(&self.db, project_id)?;
        let spec = CommandSpec { program, args, cwd: PathBuf::from(&p.path), env: Default::default(), timeout_secs: None };
        if let Err(e) = exec::validate(&spec, &self.exec_policy()) {
            self.db.audit("user", "command.run", json!({"program": spec.program, "args": spec.args}), "denied");
            return Err(e);
        }
        let run_id = util::new_id();
        let cancel = self.shutdown.child_token();
        self.tasks.lock().unwrap().insert(run_id.clone(), cancel.clone());
        let me = self.clone(); let rid = run_id.clone();
        let label = format!("{} · {} {}", p.name, spec.program, spec.args.join(" "));
        tokio::spawn(async move { let _ = me.execute_task(&rid, Some(project_id), &label, spec, cancel).await; me.tasks.lock().unwrap().remove(&rid); });
        Ok(run_id)
    }

    pub fn cancel_task(&self, run_id: &str) -> Result<()> {
        self.tasks.lock().unwrap().get(run_id).map(|c| c.cancel()).ok_or_else(|| Error::not_found("task is not running"))
    }

    pub fn task_runs(&self, limit: i64) -> Result<Vec<TaskRun>> {
        self.db.read(|c| {
            let mut st = c.prepare("SELECT id,project_id,label,command,cwd,status,exit_code,output,started_at,finished_at FROM task_runs ORDER BY started_at DESC LIMIT ?1")?;
            let v = st.query_map([limit], |r| Ok(TaskRun { id: r.get(0)?, project_id: r.get(1)?, label: r.get(2)?, command: serde_json::from_str(&r.get::<_, String>(3)?).unwrap_or_default(),
                cwd: r.get(4)?, status: r.get(5)?, exit_code: r.get(6)?, output: r.get(7)?, started_at: r.get(8)?, finished_at: r.get(9)? }))?.collect::<rusqlite::Result<_>>()?;
            Ok(v)
        })
    }

    /// Cheap aggregate counts for the status endpoint (no full project materialization).
    pub fn summary(&self) -> Result<Value> {
        self.db.read(|c| {
            let projects: i64 = c.query_row("SELECT COUNT(*) FROM projects WHERE missing=0", [], |r| r.get(0))?;
            let workflows: i64 = c.query_row("SELECT COUNT(*) FROM workflows", [], |r| r.get(0))?;
            let plugins: i64 = c.query_row("SELECT COUNT(*) FROM plugins", [], |r| r.get(0))?;
            let mut st = c.prepare("SELECT json_extract(languages,'$[0].name') AS l, COUNT(*) FROM projects WHERE missing=0 AND l IS NOT NULL GROUP BY l")?;
            let langs: serde_json::Map<String, Value> = st.query_map([], |r| Ok((r.get::<_, String>(0)?, Value::from(r.get::<_, i64>(1)?))))?.collect::<rusqlite::Result<_>>()?;
            let schema: i64 = c.query_row("SELECT COALESCE(MAX(version),0) FROM schema_migrations", [], |r| r.get(0))?;
            Ok(json!({"projects": projects, "workflows": workflows, "plugins": plugins, "languages": langs, "schema_version": schema}))
        })
    }

    pub fn recent_events(&self, limit: i64, kind_prefix: Option<&str>) -> Result<Vec<Value>> {
        self.db.read(|c| {
            let mut st = c.prepare("SELECT id,kind,payload,source,depth,ts FROM events WHERE (?2 IS NULL OR kind LIKE ?2 || '%') ORDER BY ts DESC LIMIT ?1")?;
            let v = st.query_map(rusqlite::params![limit, kind_prefix], |r| Ok(json!({"id": r.get::<_, String>(0)?, "kind": r.get::<_, String>(1)?,
                "payload": serde_json::from_str::<Value>(&r.get::<_, String>(2)?).unwrap_or_default(), "source": serde_json::from_str::<Value>(&r.get::<_, String>(3)?).unwrap_or_default(),
                "depth": r.get::<_, i64>(4)?, "ts": r.get::<_, i64>(5)?})))?.collect::<rusqlite::Result<_>>()?;
            Ok(v)
        })
    }

    pub fn audit_log(&self, limit: i64) -> Result<Vec<Value>> {
        self.db.read(|c| {
            let mut st = c.prepare("SELECT ts,actor,action,detail,outcome FROM audit_log ORDER BY id DESC LIMIT ?1")?;
            let v = st.query_map([limit], |r| Ok(json!({"ts": r.get::<_, i64>(0)?, "actor": r.get::<_, String>(1)?, "action": r.get::<_, String>(2)?,
                "detail": serde_json::from_str::<Value>(&r.get::<_, String>(3)?).unwrap_or_default(), "outcome": r.get::<_, String>(4)?})))?.collect::<rusqlite::Result<_>>()?;
            Ok(v)
        })
    }

    /// Environment and data health report for the Settings → Diagnostics view.
    pub fn diagnostics(&self) -> Result<Value> {
        let file_size = |p: &std::path::Path| std::fs::metadata(p).map(|m| m.len()).unwrap_or(0);
        let wal = std::path::PathBuf::from(format!("{}-wal", self.paths.db.display()));
        let (counts, integrity) = self.db.read(|c| {
            let n = |t: &str| -> rusqlite::Result<i64> { c.query_row(&format!("SELECT COUNT(*) FROM {t}"), [], |r| r.get(0)) };
            Ok((json!({"events": n("events")?, "task_runs": n("task_runs")?, "workflow_runs": n("workflow_runs")?, "metrics": n("metrics")?,
                "metrics_1m": n("metrics_1m")?, "anomalies": n("anomalies")?, "audit_log": n("audit_log")?, "projects": n("projects")?}),
                c.query_row("PRAGMA quick_check", [], |r| r.get::<_, String>(0))?))
        })?;
        let git_version = std::process::Command::new("git").arg("--version").output().ok().map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string());
        let bwrap_version = std::process::Command::new("bwrap").arg("--version").output().ok().map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string());
        let py = std::process::Command::new("python3").arg("--version").output().ok().map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string());
        let kernel = std::fs::read_to_string("/proc/sys/kernel/osrelease").ok().map(|s| s.trim().to_string());
        Ok(json!({
            "version": env!("CARGO_PKG_VERSION"), "uptime_ms": now_ms() - self.started_at, "data_dir": self.paths.root, "config_path": self.config.path(),
            "db": {"path": self.paths.db, "bytes": file_size(&self.paths.db), "wal_bytes": file_size(&wal), "schema_version": self.db.schema_version()?, "quick_check": integrity, "rows": counts},
            "events_dropped": self.bus.dropped_count(),
            "tools": {"git": git_version, "bubblewrap": bwrap_version, "python3": py, "sandbox_usable": plugins::bubblewrap_available()},
            "os": {"kernel": kernel, "arch": std::env::consts::ARCH, "family": std::env::consts::OS},
            "recovery": *self.recovery_log.lock().unwrap(),
        }))
    }

    /// Data maintenance actions (audited). Returns a human-readable summary.
    pub async fn maintenance(&self, action: &str) -> Result<String> {
        let a = action.to_string();
        let msg = self.db.call(move |c| Ok(match a.as_str() {
            "vacuum" => { c.execute_batch("PRAGMA wal_checkpoint(TRUNCATE); VACUUM;")?; "database compacted".to_string() }
            "clear_task_history" => format!("{} finished task runs deleted", c.execute("DELETE FROM task_runs WHERE status != 'running'", [])?),
            "clear_events" => format!("{} events deleted", c.execute("DELETE FROM events", [])?),
            "clear_resolved_anomalies" => format!("{} resolved anomalies deleted", c.execute("DELETE FROM anomalies WHERE resolved_at IS NOT NULL", [])?),
            other => return Err(Error::invalid(format!("unknown maintenance action {other:?}"))),
        })).await?;
        self.db.audit("user", "maintenance", json!({"action": action, "result": msg}), "allowed");
        Ok(msg)
    }

    /// Graceful shutdown: stop accepting work, cancel runs/tasks (recorded as interrupted),
    /// stop plugins, and give in-flight DB writes a moment to land.
    pub async fn shutdown(&self) {
        tracing::info!("shutting down");
        self.shutdown.cancel();
        for c in self.tasks.lock().unwrap().values() { c.cancel(); }
        for _ in 0..50 {
            if self.engine.active_runs().is_empty() && self.tasks.lock().unwrap().is_empty() { break; }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    }
}

/// Weak back-reference so the engine does not keep `Core` alive (no Arc cycle).
struct HostAdapter(std::sync::Weak<Core>);

impl HostAdapter { fn core(&self) -> Result<Arc<Core>> { self.0.upgrade().ok_or_else(|| Error::Other("core shut down".into())) } }

impl ActionHost for HostAdapter {
    fn exec_policy(&self) -> ExecPolicy {
        self.core().map(|c| c.exec_policy()).unwrap_or(ExecPolicy { allowed_programs: vec![], allowed_roots: vec![], default_timeout: Duration::from_secs(1), max_output_bytes: 1024 })
    }
    fn project_task(&self, project_id: i64, task_id: String, cancel: CancellationToken) -> BoxFuture<'_, Result<ExecResult>> {
        Box::pin(async move {
            let core = self.core()?;
            let (p, t) = core.resolve_task(project_id, &task_id)?;
            let spec = CommandSpec { program: t.program.clone(), args: t.args.clone(), cwd: PathBuf::from(&p.path), env: Default::default(), timeout_secs: None };
            core.execute_task(&util::new_id(), Some(project_id), &format!("{} · {} (automation)", p.name, t.label), spec, cancel).await
        })
    }
    fn invoke_plugin(&self, plugin: String, command: String, params: Value) -> BoxFuture<'_, Result<Value>> {
        Box::pin(async move { self.core()?.plugins.invoke(&plugin, &command, params).await })
    }
    fn scan(&self) -> BoxFuture<'_, Result<Value>> {
        Box::pin(async move { Ok(serde_json::to_value(self.core()?.scan().await?)?) })
    }
}
