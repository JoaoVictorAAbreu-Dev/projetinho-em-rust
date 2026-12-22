//! Versioned configuration.
//!
//! * Stored as human-editable TOML with an explicit `schema_version`.
//! * Older versions are migrated step by step (`migrate_value`) before deserialization.
//! * Writes are atomic (temp + fsync + rename) and the previous file is rotated into
//!   `config-backups/` (last `MAX_BACKUPS` kept).
//! * Loading never fails hard: a file that does not parse or validate is quarantined
//!   (`config.toml.corrupt-<ts>`), then the newest backup that loads cleanly is used,
//!   then defaults. What happened is reported in [`LoadReport`] and surfaced in the UI.
//! * A config written by a *newer* FORGE is loaded best-effort but marked read-only so
//!   we never clobber settings we do not understand.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, RwLock};
use serde::{Deserialize, Serialize};
use crate::{paths::atomic_write, Error, Result};

pub const CONFIG_VERSION: u32 = 2;
pub const MAX_BACKUPS: usize = 10;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(default)]
pub struct Config {
    pub schema_version: u32,
    pub workspace: WorkspaceConfig,
    pub monitor: MonitorConfig,
    pub exec: ExecConfig,
    pub automation: AutomationConfig,
    pub plugins: PluginsConfig,
    pub ui: UiConfig,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(default)]
pub struct WorkspaceConfig {
    pub roots: Vec<PathBuf>,
    pub scan_depth: usize,
    pub ignore_dirs: Vec<String>,
    pub auto_scan_interval_secs: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(default)]
pub struct MonitorConfig {
    pub enabled: bool,
    /// Sampling period while a UI client is connected.
    pub sample_interval_ms: u64,
    /// Sampling period when nobody is watching (adaptive back-off).
    pub idle_sample_interval_ms: u64,
    /// Process table refresh is the expensive part; done less often.
    pub process_interval_ms: u64,
    pub retention_hours: u64,
    pub cpu_alert_percent: f64,
    pub mem_alert_percent: f64,
    pub disk_alert_percent: f64,
    pub process_cpu_alert_percent: f64,
    pub sustained_samples: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(default)]
pub struct ExecConfig {
    /// Programs the command layer may launch. Shells are deliberately absent by default.
    pub allowed_programs: Vec<String>,
    pub default_timeout_secs: u64,
    pub max_output_bytes: usize,
    pub max_concurrent: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(default)]
pub struct AutomationConfig {
    pub enabled: bool,
    pub max_parallel_runs: usize,
    pub max_chain_depth: u32,
    pub max_runs_per_minute: u32,
    pub history_per_workflow: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(default)]
pub struct PluginsConfig {
    pub enabled: bool,
    /// Refuse to run plugins when no OS sandbox (bubblewrap) is available.
    pub require_sandbox: bool,
    pub request_timeout_ms: u64,
    pub max_restarts: u32,
    pub memory_limit_mb: u64,
    pub cpu_time_limit_secs: u64,
    /// Local folders containing plugin folders, browsable in the plugin catalog.
    pub catalog_dirs: Vec<PathBuf>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(default)]
pub struct UiConfig {
    pub theme: String,
    pub shortcuts: BTreeMap<String, String>,
    /// Event kinds (prefixes) that raise toast notifications in the UI.
    pub notify_on: Vec<String>,
    pub sidebar_collapsed: bool,
    pub density: String,
}

impl Default for Config {
    fn default() -> Self {
        Config {
            schema_version: CONFIG_VERSION,
            workspace: WorkspaceConfig::default(),
            monitor: MonitorConfig::default(),
            exec: ExecConfig::default(),
            automation: AutomationConfig::default(),
            plugins: PluginsConfig::default(),
            ui: UiConfig::default(),
        }
    }
}

impl Default for WorkspaceConfig {
    fn default() -> Self {
        let home = crate::paths::home_dir();
        let roots = ["Projects", "Projetos", "projects", "dev", "code", "src", "workspace", "development"]
            .iter().map(|d| home.join(d)).filter(|p| p.is_dir()).collect();
        WorkspaceConfig {
            roots,
            scan_depth: 4,
            ignore_dirs: ["node_modules", "target", ".git", "dist", "build", ".venv", "venv", "__pycache__",
                ".next", ".cache", "vendor", ".gradle", ".idea", ".tox", "Pods"]
                .iter().map(|s| s.to_string()).collect(),
            auto_scan_interval_secs: 900,
        }
    }
}

impl Default for MonitorConfig {
    fn default() -> Self {
        MonitorConfig {
            enabled: true, sample_interval_ms: 2000, idle_sample_interval_ms: 10_000, process_interval_ms: 10_000,
            retention_hours: 48, cpu_alert_percent: 90.0, mem_alert_percent: 90.0, disk_alert_percent: 92.0,
            process_cpu_alert_percent: 80.0, sustained_samples: 5,
        }
    }
}

impl Default for ExecConfig {
    fn default() -> Self {
        ExecConfig {
            allowed_programs: ["git", "cargo", "rustc", "npm", "npx", "pnpm", "yarn", "node", "bun", "deno",
                "python3", "python", "pip", "pytest", "uv", "poetry", "make", "go", "docker", "mvn", "gradle",
                "dotnet", "echo", "true", "false", "ls", "du", "sleep"]
                .iter().map(|s| s.to_string()).collect(),
            default_timeout_secs: 600,
            max_output_bytes: 1 << 20,
            max_concurrent: 4,
        }
    }
}

impl Default for AutomationConfig {
    fn default() -> Self {
        AutomationConfig { enabled: true, max_parallel_runs: 4, max_chain_depth: 8, max_runs_per_minute: 30, history_per_workflow: 200 }
    }
}

impl Default for PluginsConfig {
    fn default() -> Self {
        PluginsConfig { enabled: true, require_sandbox: true, request_timeout_ms: 5000, max_restarts: 3, memory_limit_mb: 512, cpu_time_limit_secs: 300, catalog_dirs: vec![] }
    }
}

impl Default for UiConfig {
    fn default() -> Self {
        let shortcuts = [
            ("palette", "mod+k"), ("projects.search", "mod+p"), ("goto.settings", "mod+,"), ("workspace.new", "mod+shift+n"),
            ("goto.dashboard", "g d"), ("goto.projects", "g p"), ("goto.search", "/"), ("goto.automations", "g a"),
            ("goto.system", "g s"), ("goto.plugins", "g x"), ("goto.commands", "g c"), ("toggle.sidebar", "mod+b"),
            ("toggle.theme", "mod+shift+l"), ("workspace.scan", "mod+shift+r"), ("notifications", "mod+shift+i"),
        ].iter().map(|(a, b)| (a.to_string(), b.to_string())).collect();
        UiConfig { theme: "dark".into(), shortcuts, notify_on: vec!["notification".into(), "system.anomaly".into(), "plugin.crashed".into(),
            "plugin.quarantined".into(), "automation.run.finished".into(), "task.finished".into(), "automation.guard".into()],
            sidebar_collapsed: false, density: "comfortable".into() }
    }
}

impl Config {
    /// Semantic validation. Returns human-readable problems; empty = valid.
    pub fn validate(&self) -> Vec<String> {
        let mut p = vec![];
        if !(1..=20).contains(&self.workspace.scan_depth) { p.push("workspace.scan_depth must be 1..=20".into()); }
        if self.monitor.sample_interval_ms < 250 { p.push("monitor.sample_interval_ms must be >= 250".into()); }
        if self.monitor.idle_sample_interval_ms < self.monitor.sample_interval_ms { p.push("monitor.idle_sample_interval_ms must be >= sample_interval_ms".into()); }
        if self.monitor.process_interval_ms < 1000 { p.push("monitor.process_interval_ms must be >= 1000".into()); }
        for (n, v) in [("cpu", self.monitor.cpu_alert_percent), ("mem", self.monitor.mem_alert_percent), ("disk", self.monitor.disk_alert_percent)] {
            if !(1.0..=100.0).contains(&v) { p.push(format!("monitor.{n}_alert_percent must be 1..=100")); }
        }
        if self.exec.max_output_bytes < 1024 { p.push("exec.max_output_bytes must be >= 1024".into()); }
        if self.exec.max_concurrent == 0 { p.push("exec.max_concurrent must be >= 1".into()); }
        for prog in &self.exec.allowed_programs {
            if prog.is_empty() || prog.contains('\0') { p.push(format!("exec.allowed_programs contains invalid entry {prog:?}")); }
        }
        if self.automation.max_parallel_runs == 0 { p.push("automation.max_parallel_runs must be >= 1".into()); }
        if !(1..=64).contains(&self.automation.max_chain_depth) { p.push("automation.max_chain_depth must be 1..=64".into()); }
        if self.plugins.request_timeout_ms < 100 { p.push("plugins.request_timeout_ms must be >= 100".into()); }
        if !["system", "dark", "light"].contains(&self.ui.theme.as_str()) { p.push("ui.theme must be system|dark|light".into()); }
        if !["comfortable", "compact"].contains(&self.ui.density.as_str()) { p.push("ui.density must be comfortable|compact".into()); }
        for (k, v) in &self.ui.shortcuts { if v.trim().is_empty() || v.len() > 40 { p.push(format!("shortcut {k} is invalid")); } }
        p
    }
}

/// Migrate a raw TOML document from its declared version to `CONFIG_VERSION`.
/// Each step is a pure function of the previous document.
pub fn migrate_value(mut v: toml::Value) -> Result<(toml::Value, u32)> {
    let table = v.as_table_mut().ok_or_else(|| Error::invalid("config root must be a table"))?;
    let from = table.get("schema_version").and_then(|x| x.as_integer()).unwrap_or(1) as u32;
    let mut ver = from;
    if ver == 1 {
        // v1 → v2: `monitor.interval_secs` became `monitor.sample_interval_ms`;
        // `exec.timeout` became `exec.default_timeout_secs`.
        if let Some(m) = table.get_mut("monitor").and_then(|m| m.as_table_mut()) {
            if let Some(s) = m.remove("interval_secs").and_then(|x| x.as_integer()) {
                m.insert("sample_interval_ms".into(), toml::Value::Integer(s * 1000));
            }
        }
        if let Some(e) = table.get_mut("exec").and_then(|m| m.as_table_mut()) {
            if let Some(t) = e.remove("timeout") { e.insert("default_timeout_secs".into(), t); }
        }
        ver = 2;
    }
    table.insert("schema_version".into(), toml::Value::Integer(ver.max(from) as i64));
    Ok((v, from))
}

#[derive(Debug, Clone, Serialize, Default)]
pub struct LoadReport {
    pub source: String,             // "file" | "backup:<name>" | "defaults" | "created"
    pub migrated_from: Option<u32>,
    pub quarantined: Option<PathBuf>,
    pub problems: Vec<String>,
    pub read_only: bool,
}

fn parse_config(text: &str) -> Result<(Config, Option<u32>, bool)> {
    let raw: toml::Value = toml::from_str(text).map_err(|e| Error::invalid(format!("TOML parse error: {e}")))?;
    let (migrated, from) = migrate_value(raw)?;
    let mut cfg: Config = migrated.try_into().map_err(|e: toml::de::Error| Error::invalid(format!("config schema error: {e}")))?;
    // Actions added in newer versions get their default binding; user bindings are kept.
    for (k, v) in UiConfig::default().shortcuts { cfg.ui.shortcuts.entry(k).or_insert(v); }
    let problems = cfg.validate();
    if !problems.is_empty() { return Err(Error::invalid(problems.join("; "))); }
    let newer = from > CONFIG_VERSION;
    Ok((cfg, if from < CONFIG_VERSION { Some(from) } else { None }, newer))
}

pub struct ConfigStore {
    path: PathBuf,
    backups: PathBuf,
    inner: RwLock<Config>,
    pub report: RwLock<LoadReport>,
}

impl ConfigStore {
    pub fn load(path: &Path, backups: &Path) -> Result<Arc<Self>> {
        std::fs::create_dir_all(backups)?;
        let mut report = LoadReport::default();
        let cfg = match std::fs::read_to_string(path) {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                report.source = "created".into();
                let c = Config::default();
                atomic_write(path, toml::to_string_pretty(&c).map_err(|e| Error::Other(e.to_string()))?.as_bytes(), 0o600)?;
                c
            }
            Err(e) => return Err(e.into()),
            Ok(text) => match parse_config(&text) {
                Ok((c, migrated_from, newer)) => {
                    report.source = "file".into();
                    report.migrated_from = migrated_from;
                    report.read_only = newer;
                    if newer { report.problems.push(format!("config schema is newer than v{CONFIG_VERSION}; opened read-only")); }
                    c
                }
                Err(err) => {
                    tracing::error!(error = %err, "config file is corrupt; recovering");
                    report.problems.push(err.to_string());
                    let q = path.with_extension(format!("toml.corrupt-{}", crate::util::now_ms()));
                    std::fs::rename(path, &q)?;
                    report.quarantined = Some(q);
                    match Self::newest_valid_backup(backups) {
                        Some((name, c)) => { report.source = format!("backup:{name}"); c }
                        None => { report.source = "defaults".into(); Config::default() }
                    }
                }
            },
        };
        let store = Arc::new(ConfigStore { path: path.into(), backups: backups.into(), inner: RwLock::new(cfg.clone()), report: RwLock::new(report.clone()) });
        // Persist recovered/migrated config so the next start is clean.
        if !report.read_only && (report.quarantined.is_some() || report.migrated_from.is_some()) {
            store.write_file(&cfg)?;
        }
        Ok(store)
    }

    fn newest_valid_backup(dir: &Path) -> Option<(String, Config)> {
        let mut entries: Vec<_> = std::fs::read_dir(dir).ok()?.filter_map(|e| e.ok()).collect();
        entries.sort_by_key(|e| std::cmp::Reverse(e.file_name()));
        for e in entries {
            if let Ok(t) = std::fs::read_to_string(e.path()) {
                if let Ok((c, _, false)) = parse_config(&t) { return Some((e.file_name().to_string_lossy().into(), c)); }
            }
        }
        None
    }

    pub fn get(&self) -> Config { self.inner.read().unwrap_or_else(|p| p.into_inner()).clone() }

    /// Validate, back up the current file, atomically write the new one, then swap in memory.
    pub fn update(&self, f: impl FnOnce(&mut Config)) -> Result<Config> {
        if self.report.read_only() { return Err(Error::Conflict("configuration is read-only (written by a newer FORGE)".into())); }
        let mut guard = self.inner.write().unwrap_or_else(|p| p.into_inner());
        let mut next = guard.clone();
        f(&mut next);
        next.schema_version = CONFIG_VERSION;
        let problems = next.validate();
        if !problems.is_empty() { return Err(Error::invalid(problems.join("; "))); }
        self.write_file(&next)?;
        *guard = next.clone();
        Ok(next)
    }

    pub fn replace(&self, c: Config) -> Result<Config> { self.update(|x| *x = c) }

    fn write_file(&self, c: &Config) -> Result<()> {
        if self.path.exists() {
            let name = format!("config-{:015}.toml", crate::util::now_ms());
            let _ = std::fs::copy(&self.path, self.backups.join(name));
            self.prune_backups();
        }
        let text = toml::to_string_pretty(c).map_err(|e| Error::Other(e.to_string()))?;
        atomic_write(&self.path, text.as_bytes(), 0o600)
    }

    fn prune_backups(&self) {
        if let Ok(rd) = std::fs::read_dir(&self.backups) {
            let mut v: Vec<_> = rd.filter_map(|e| e.ok()).map(|e| e.path()).collect();
            v.sort();
            while v.len() > MAX_BACKUPS { let p = v.remove(0); let _ = std::fs::remove_file(p); }
        }
    }

    pub fn list_backups(&self) -> Vec<String> {
        let mut v: Vec<String> = std::fs::read_dir(&self.backups).map(|rd| rd.filter_map(|e| e.ok()).map(|e| e.file_name().to_string_lossy().into()).collect()).unwrap_or_default();
        v.sort(); v.reverse(); v
    }

    pub fn restore_backup(&self, name: &str) -> Result<Config> {
        if name.contains('/') || name.contains("..") { return Err(Error::Security("invalid backup name".into())); }
        let text = std::fs::read_to_string(self.backups.join(name)).map_err(|_| Error::not_found(name))?;
        let (c, _, _) = parse_config(&text)?;
        self.replace(c)
    }

    pub fn path(&self) -> &Path { &self.path }
}

trait ReadOnly { fn read_only(&self) -> bool; }
impl ReadOnly for RwLock<LoadReport> { fn read_only(&self) -> bool { self.read().map(|r| r.read_only).unwrap_or(false) } }
