//! System intelligence: resource sampling, anomaly detection, diagnostics.
//!
//! Cost control (engineering challenge #6):
//! * Only the needed sysinfo subsystems are refreshed (CPU, memory, disks, networks);
//!   the process table — by far the most expensive refresh — runs on its own, slower
//!   cadence and skips per-thread tasks, cmdlines and environments.
//! * Sampling is adaptive: fast while a UI client is watching, slow otherwise.
//! * Raw samples are persisted at most every 10 s and rolled up into 1-minute buckets;
//!   old data is pruned by retention.
//! * FORGE measures and records its own CPU usage (`self_cpu`) so the overhead is visible.
//!
//! Anomalies: a metric is anomalous when it exceeds an absolute threshold for N
//! consecutive samples, or deviates > 4σ from its EWMA baseline for N samples. Both
//! must be *sustained*, which suppresses spikes such as compiler bursts.

use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use serde::{Deserialize, Serialize};
use sysinfo::{Disks, Networks, Pid, ProcessRefreshKind, ProcessesToUpdate, System, UpdateKind};
use tokio_util::sync::CancellationToken;
use crate::config::{ConfigStore, MonitorConfig};
use crate::db::Db;
use crate::events::EventBus;
use crate::util::{human_bytes, now_ms};
use crate::Result;

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct Sample {
    pub ts: i64,
    pub cpu: f64,
    pub per_core: Vec<f32>,
    pub mem_used: u64,
    pub mem_total: u64,
    pub swap_used: u64,
    pub swap_total: u64,
    pub disk_used: u64,
    pub disk_total: u64,
    pub disks: Vec<DiskInfo>,
    pub net_rx: u64,
    pub net_tx: u64,
    /// Disk throughput in bytes/sec (whole devices; Linux only, 0 elsewhere).
    pub disk_read: u64,
    pub disk_write: u64,
    pub load1: f64,
    pub self_cpu: f64,
    pub self_mem: u64,
    pub sample_cost_us: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DiskInfo { pub mount: String, pub used: u64, pub total: u64 }

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProcInfo { pub pid: u32, pub name: String, pub cpu: f32, pub mem: u64, pub run_time: u64, pub status: String }

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Anomaly { pub id: i64, pub ts: i64, pub kind: String, pub severity: String, pub message: String, pub data: serde_json::Value, pub resolved_at: Option<i64> }

/// Exponentially weighted mean/variance with sustained-deviation detection.
#[derive(Debug, Clone)]
pub struct Ewma { alpha: f64, pub mean: f64, pub var: f64, n: u64, over: u32 }

impl Ewma {
    pub fn new(alpha: f64) -> Self { Ewma { alpha, mean: 0.0, var: 0.0, n: 0, over: 0 } }
    /// Feed a value; returns true when the value has deviated by > `k` σ (and by an
    /// absolute floor `min_delta`) for `sustain` consecutive samples. Baseline is not
    /// updated with anomalous samples, so a sustained spike does not become "normal".
    pub fn observe(&mut self, x: f64, k: f64, min_delta: f64, sustain: u32) -> bool {
        self.n += 1;
        if self.n <= 10 { // warm-up
            let d = x - self.mean; self.mean += d / self.n as f64; self.var += (d * (x - self.mean) - self.var) / self.n as f64;
            return false;
        }
        let sd = self.var.max(1e-9).sqrt();
        let deviant = (x - self.mean) > (k * sd).max(min_delta);
        if deviant { self.over += 1; } else {
            self.over = 0;
            let d = x - self.mean; self.mean += self.alpha * d; self.var = (1.0 - self.alpha) * (self.var + self.alpha * d * d);
        }
        self.over >= sustain
    }
}

/// Tracks "is this condition sustained" with hysteresis to avoid flapping alerts.
#[derive(Debug, Default)]
struct Sustain { count: u32, active: bool, anomaly_id: Option<i64> }

pub struct Monitor {
    pub latest: Arc<Mutex<Option<Sample>>>,
    pub processes: Arc<Mutex<Vec<ProcInfo>>>,
    pub watchers: Arc<AtomicUsize>,
    pub history: Arc<Mutex<VecDeque<Sample>>>,
}

const LIVE_HISTORY: usize = 600;

impl Monitor {
    pub fn new() -> Arc<Self> {
        Arc::new(Monitor { latest: Arc::new(Mutex::new(None)), processes: Arc::new(Mutex::new(vec![])), watchers: Arc::new(AtomicUsize::new(0)), history: Arc::new(Mutex::new(VecDeque::new())) })
    }

    pub fn latest(&self) -> Option<Sample> { self.latest.lock().unwrap().clone() }
    pub fn top_processes(&self) -> Vec<ProcInfo> { self.processes.lock().unwrap().clone() }
    pub fn live_history(&self) -> Vec<Sample> { self.history.lock().unwrap().iter().cloned().collect() }

    /// Spawn the sampling loop on a dedicated OS thread (sysinfo calls are blocking).
    pub fn start(self: &Arc<Self>, cfg: Arc<ConfigStore>, db: Db, bus: EventBus, cancel: CancellationToken) {
        let me = self.clone();
        std::thread::Builder::new().name("forge-monitor".into()).spawn(move || {
            if let Err(e) = me.run(cfg, db, bus, cancel) { tracing::error!(error = %e, "monitor stopped"); }
        }).expect("spawn monitor thread");
    }

    fn run(&self, cfg: Arc<ConfigStore>, db: Db, bus: EventBus, cancel: CancellationToken) -> Result<()> {
        let Ok(mut sys) = System::new() else {
            tracing::warn!("sysinfo unsupported on this platform; system monitoring disabled");
            bus.emit("system.monitor.unavailable", serde_json::json!({"reason": "unsupported platform"}));
            return Ok(());
        };
        let mut disks = Disks::new_with_refreshed_list().ok();
        let mut nets = if proc_net_dev().is_some() { None } else { Networks::new_with_refreshed_list().ok() };
        let mut net_prev: Option<(u64, u64)> = None;
        let mut io_prev: Option<(u64, u64, Instant)> = None;
        let self_pid = Pid::from_u32(std::process::id());
        let ncpu = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(1) as f32;
        let mut last_proc = Instant::now() - Duration::from_secs(3600);
        let mut last_persist = Instant::now() - Duration::from_secs(3600);
        let mut last_prune = Instant::now();
        let mut last_net = Instant::now();
        let mut last_disk = Instant::now() - Duration::from_secs(3600);
        let mut disk_cache: (u64, u64, Vec<DiskInfo>) = (0, 0, vec![]);
        let mut cpu_base = Ewma::new(0.05);
        let mut cpu_sustain = Sustain::default();
        let mut mem_sustain = Sustain::default();
        let mut disk_sustain = Sustain::default();
        let mut proc_hogs: HashMap<u32, u32> = HashMap::new();
        let mut alerted_procs: HashMap<u32, i64> = HashMap::new();
        let mut bucket: Vec<Sample> = vec![];
        let mut bucket_start = now_ms() / 60_000 * 60_000;
        sys.refresh_cpu_usage();
        std::thread::sleep(Duration::from_millis(250)); // CPU usage needs two refreshes

        while !cancel.is_cancelled() {
            let c: MonitorConfig = cfg.get().monitor;
            let watching = self.watchers.load(Ordering::Relaxed) > 0;
            let interval = Duration::from_millis(if watching { c.sample_interval_ms } else { c.idle_sample_interval_ms });
            if !c.enabled { sleep_cancellable(&cancel, Duration::from_secs(2)); continue; }

            let t0 = Instant::now();
            sys.refresh_cpu_usage();
            sys.refresh_memory();
            // The process table is the expensive part (~70 ms for 1.5k processes): when nobody
            // is watching, scan it 3x less often (hog detection still works, just slower).
            let proc_every = Duration::from_millis(if watching { c.process_interval_ms } else { c.process_interval_ms * 3 });
            let refresh_procs = last_proc.elapsed() >= proc_every;
            if refresh_procs {
                sys.refresh_processes_specifics(ProcessesToUpdate::All, true,
                    ProcessRefreshKind::nothing().with_cpu().with_memory().with_exe(UpdateKind::Never));
                last_proc = Instant::now();
            } else {
                sys.refresh_processes_specifics(ProcessesToUpdate::Some(&[self_pid]), false, ProcessRefreshKind::nothing().with_cpu().with_memory());
            }
            // Disk usage changes slowly and enumerating mounts is the costliest part of a
            // sample on machines with many (snap/loop) mounts: refresh every 30 s only.
            let (mut disk_used, mut disk_total, mut dlist) = (0u64, 0u64, vec![]);
            let refresh_disks = last_disk.elapsed() >= Duration::from_secs(30);
            if !refresh_disks { (disk_used, disk_total, dlist) = disk_cache.clone(); }
            if let Some(d) = disks.as_mut().filter(|_| refresh_disks) {
                last_disk = Instant::now();
                d.refresh(true);
                let mut seen = std::collections::HashSet::new();
                for disk in d.iter() {
                    let mount = disk.mount_point().to_string_lossy().to_string();
                    let fs = disk.file_system().to_string_lossy().to_string();
                    if matches!(fs.as_str(), "squashfs" | "tmpfs" | "overlay" | "devtmpfs") || mount.starts_with("/snap") || mount.starts_with("/boot") { continue; }
                    if !seen.insert((disk.total_space(), disk.available_space())) { continue; } // bind mounts / btrfs subvolumes
                    let used = disk.total_space().saturating_sub(disk.available_space());
                    disk_used += used; disk_total += disk.total_space();
                    dlist.push(DiskInfo { mount, used, total: disk.total_space() });
                }
                disk_cache = (disk_used, disk_total, dlist.clone());
            }
            let (mut rx, mut tx) = (0u64, 0u64);
            if let Some((r, t)) = proc_net_dev() {
                // Fast path (Linux): one read of /proc/net/dev instead of walking /sys per interface.
                let dt = last_net.elapsed().as_secs_f64().max(0.001);
                last_net = Instant::now();
                if let Some((pr, pt)) = net_prev { rx = (r.saturating_sub(pr) as f64 / dt) as u64; tx = (t.saturating_sub(pt) as f64 / dt) as u64; }
                net_prev = Some((r, t));
            } else if let Some(n) = nets.as_mut() {
                n.refresh(true);
                let dt = last_net.elapsed().as_secs_f64().max(0.001);
                last_net = Instant::now();
                for (name, data) in n.iter() {
                    if name.to_string_lossy() == "lo" { continue; }
                    rx += data.received(); tx += data.transmitted();
                }
                rx = (rx as f64 / dt) as u64; tx = (tx as f64 / dt) as u64;
            }
            let (mut disk_read, mut disk_write) = (0u64, 0u64);
            if let Some((r, w)) = proc_diskstats() {
                if let Some((pr, pw, at)) = io_prev {
                    let dt = at.elapsed().as_secs_f64().max(0.001);
                    disk_read = (r.saturating_sub(pr) as f64 / dt) as u64;
                    disk_write = (w.saturating_sub(pw) as f64 / dt) as u64;
                }
                io_prev = Some((r, w, Instant::now()));
            }
            let (self_cpu, self_mem) = sys.process(self_pid).map(|p| ((p.cpu_usage() / ncpu) as f64, p.memory())).unwrap_or((0.0, 0));
            let sample = Sample {
                ts: now_ms(), cpu: sys.global_cpu_usage() as f64, per_core: sys.cpus().iter().map(|c| c.usage()).collect(),
                mem_used: sys.used_memory(), mem_total: sys.total_memory(), swap_used: sys.used_swap(), swap_total: sys.total_swap(),
                disk_used, disk_total, disks: dlist, net_rx: rx, net_tx: tx, disk_read, disk_write,
                load1: System::load_average().map(|l| l.one).unwrap_or(0.0), self_cpu, self_mem,
                sample_cost_us: t0.elapsed().as_micros() as u64,
            };

            if refresh_procs {
                let mut procs: Vec<ProcInfo> = sys.processes().values().map(|p| ProcInfo {
                    pid: p.pid().as_u32(), name: p.name().to_string_lossy().into(), cpu: p.cpu_usage() / ncpu, mem: p.memory(),
                    run_time: p.run_time(), status: format!("{:?}", p.status()),
                }).collect();
                procs.sort_by(|a, b| b.cpu.partial_cmp(&a.cpu).unwrap_or(std::cmp::Ordering::Equal).then(b.mem.cmp(&a.mem)));
                // Expensive-process detection: a process above the threshold for N consecutive process refreshes.
                let mut still = HashMap::new();
                for p in procs.iter().take(50) {
                    if (p.cpu as f64) >= c.process_cpu_alert_percent {
                        let n = proc_hogs.get(&p.pid).copied().unwrap_or(0) + 1;
                        still.insert(p.pid, n);
                        if n == 3 && !alerted_procs.contains_key(&p.pid) {
                            if let Ok(id) = record_anomaly(&db, "process.cpu", "warning",
                                &format!("{} (pid {}) has used {:.0}% CPU for over {}s", p.name, p.pid, p.cpu, 3 * c.process_interval_ms / 1000),
                                serde_json::json!({"pid": p.pid, "name": p.name, "cpu": p.cpu})) {
                                alerted_procs.insert(p.pid, id);
                                bus.emit("system.anomaly", serde_json::json!({"kind": "process.cpu", "pid": p.pid, "name": p.name, "cpu": p.cpu}));
                            }
                        }
                    }
                }
                for (pid, id) in alerted_procs.clone() { if !still.contains_key(&pid) { let _ = resolve_anomaly(&db, id); alerted_procs.remove(&pid); } }
                proc_hogs = still;
                procs.truncate(40);
                *self.processes.lock().unwrap() = procs;
            }

            // --- anomaly evaluation
            let mem_pct = pct(sample.mem_used, sample.mem_total);
            let disk_pct = pct(sample.disk_used, sample.disk_total);
            let baseline_spike = cpu_base.observe(sample.cpu, 4.0, 25.0, c.sustained_samples);
            self.check(&db, &bus, &mut cpu_sustain, sample.cpu >= c.cpu_alert_percent || baseline_spike, c.sustained_samples, "cpu.high", "warning",
                || format!("CPU at {:.0}% (baseline {:.0}%) for {} consecutive samples", sample.cpu, cpu_base.mean, c.sustained_samples), serde_json::json!({"cpu": sample.cpu, "baseline": cpu_base.mean}));
            self.check(&db, &bus, &mut mem_sustain, mem_pct >= c.mem_alert_percent, c.sustained_samples, "memory.high", "critical",
                || format!("Memory at {mem_pct:.0}% ({} of {})", human_bytes(sample.mem_used), human_bytes(sample.mem_total)), serde_json::json!({"percent": mem_pct}));
            self.check(&db, &bus, &mut disk_sustain, disk_pct >= c.disk_alert_percent, 1, "disk.high", "warning",
                || format!("Disk usage at {disk_pct:.0}%"), serde_json::json!({"percent": disk_pct}));

            // --- publish live
            *self.latest.lock().unwrap() = Some(sample.clone());
            { let mut h = self.history.lock().unwrap(); h.push_back(sample.clone()); while h.len() > LIVE_HISTORY { h.pop_front(); } }
            if watching { bus.publish(crate::events::Event::new("metrics.sample", serde_json::to_value(&sample).unwrap_or_default(), crate::events::Source::System).ephemeral()); }

            // --- persist (throttled) + rollups
            bucket.push(sample.clone());
            if last_persist.elapsed() >= Duration::from_secs(10) {
                last_persist = Instant::now();
                let s = sample.clone();
                let _ = db.with(|c| { c.execute("INSERT OR REPLACE INTO metrics(ts,cpu,mem_used,mem_total,swap_used,swap_total,disk_used,disk_total,net_rx,net_tx,load1,self_cpu,disk_read,disk_write) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14)",
                    rusqlite::params![s.ts, s.cpu, s.mem_used as i64, s.mem_total as i64, s.swap_used as i64, s.swap_total as i64, s.disk_used as i64, s.disk_total as i64, s.net_rx as i64, s.net_tx as i64, s.load1, s.self_cpu, s.disk_read as i64, s.disk_write as i64])?; Ok(()) });
            }
            let cur_bucket = now_ms() / 60_000 * 60_000;
            if cur_bucket != bucket_start && !bucket.is_empty() {
                let n = bucket.len() as f64;
                let cpu_avg = bucket.iter().map(|s| s.cpu).sum::<f64>() / n;
                let cpu_max = bucket.iter().map(|s| s.cpu).fold(0.0, f64::max);
                let mem_avg = (bucket.iter().map(|s| s.mem_used as f64).sum::<f64>() / n) as i64;
                let last = bucket.last().unwrap().clone();
                let rx_avg = (bucket.iter().map(|s| s.net_rx as f64).sum::<f64>() / n) as i64;
                let tx_avg = (bucket.iter().map(|s| s.net_tx as f64).sum::<f64>() / n) as i64;
                let dr_avg = (bucket.iter().map(|s| s.disk_read as f64).sum::<f64>() / n) as i64;
                let dw_avg = (bucket.iter().map(|s| s.disk_write as f64).sum::<f64>() / n) as i64;
                let mem_max = bucket.iter().map(|s| s.mem_used).max().unwrap_or(0) as i64;
                let bs = bucket_start; let cnt = bucket.len() as i64;
                let _ = db.with(|c| { c.execute("INSERT OR REPLACE INTO metrics_1m(ts,cpu_avg,cpu_max,mem_avg,disk_used,net_rx,net_tx,samples,disk_read,disk_write,mem_max) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11)",
                    rusqlite::params![bs, cpu_avg, cpu_max, mem_avg, last.disk_used as i64, rx_avg, tx_avg, cnt, dr_avg, dw_avg, mem_max])?; Ok(()) });
                bucket.clear(); bucket_start = cur_bucket;
            }
            if last_prune.elapsed() >= Duration::from_secs(600) {
                last_prune = Instant::now();
                let cutoff = now_ms() - c.retention_hours as i64 * 3_600_000;
                let _ = db.with(|cn| { cn.execute("DELETE FROM metrics WHERE ts < ?1", [cutoff])?; cn.execute("DELETE FROM metrics_1m WHERE ts < ?1", [cutoff - 30 * 86_400_000])?; cn.execute("DELETE FROM anomalies WHERE ts < ?1 AND resolved_at IS NOT NULL", [cutoff])?; Ok(()) });
            }
            let spent = t0.elapsed();
            sleep_cancellable(&cancel, interval.saturating_sub(spent));
        }
        Ok(())
    }

    #[allow(clippy::too_many_arguments)]
    fn check(&self, db: &Db, bus: &EventBus, s: &mut Sustain, cond: bool, sustain: u32, kind: &str, sev: &str, msg: impl Fn() -> String, data: serde_json::Value) {
        if cond { s.count += 1; } else if s.count > 0 { s.count -= 1; } // decay = hysteresis
        if !s.active && s.count >= sustain {
            s.active = true;
            let m = msg();
            if let Ok(id) = record_anomaly(db, kind, sev, &m, data.clone()) { s.anomaly_id = Some(id); }
            bus.emit("system.anomaly", serde_json::json!({"kind": kind, "severity": sev, "message": m, "data": data}));
        } else if s.active && s.count == 0 {
            s.active = false;
            if let Some(id) = s.anomaly_id.take() { let _ = resolve_anomaly(db, id); }
            bus.emit("system.anomaly.resolved", serde_json::json!({"kind": kind}));
        }
    }
}

/// Total (read, written) bytes over whole block devices from /proc/diskstats.
/// Partitions, loop/ram/zram and device-mapper nodes are skipped to avoid double counting.
pub fn proc_diskstats() -> Option<(u64, u64)> {
    let text = std::fs::read_to_string("/proc/diskstats").ok()?;
    let (mut r, mut w) = (0u64, 0u64);
    for line in text.lines() {
        let f: Vec<&str> = line.split_whitespace().collect();
        if f.len() < 10 { continue; }
        let name = f[2];
        if ["loop", "ram", "zram", "dm-", "sr", "fd"].iter().any(|p| name.starts_with(p)) { continue; }
        if !std::path::Path::new("/sys/block").join(name).exists() { continue; } // partitions live under their disk
        r += f[5].parse::<u64>().unwrap_or(0) * 512;
        w += f[9].parse::<u64>().unwrap_or(0) * 512;
    }
    Some((r, w))
}

/// Total (rx, tx) bytes over non-loopback interfaces from /proc/net/dev.
pub fn proc_net_dev() -> Option<(u64, u64)> {
    let text = std::fs::read_to_string("/proc/net/dev").ok()?;
    let (mut rx, mut tx) = (0u64, 0u64);
    for line in text.lines().skip(2) {
        let (name, rest) = line.split_once(':')?;
        if name.trim() == "lo" { continue; }
        let f: Vec<u64> = rest.split_whitespace().filter_map(|x| x.parse().ok()).collect();
        if f.len() >= 9 { rx += f[0]; tx += f[8]; }
    }
    Some((rx, tx))
}

fn sleep_cancellable(c: &CancellationToken, d: Duration) {
    let end = Instant::now() + d;
    while Instant::now() < end && !c.is_cancelled() { std::thread::sleep((end - Instant::now()).min(Duration::from_millis(100))); }
}

fn pct(a: u64, b: u64) -> f64 { if b == 0 { 0.0 } else { a as f64 * 100.0 / b as f64 } }

pub fn record_anomaly(db: &Db, kind: &str, severity: &str, message: &str, data: serde_json::Value) -> Result<i64> {
    db.with(|c| { c.execute("INSERT INTO anomalies(ts,kind,severity,message,data) VALUES (?1,?2,?3,?4,?5)", rusqlite::params![now_ms(), kind, severity, message, data.to_string()])?; Ok(c.last_insert_rowid()) })
}
pub fn resolve_anomaly(db: &Db, id: i64) -> Result<()> {
    db.with(|c| { c.execute("UPDATE anomalies SET resolved_at=?2 WHERE id=?1 AND resolved_at IS NULL", rusqlite::params![id, now_ms()])?; Ok(()) })
}

pub fn anomalies(db: &Db, limit: i64) -> Result<Vec<Anomaly>> {
    db.read(|c| {
        let mut st = c.prepare("SELECT id,ts,kind,severity,message,data,resolved_at FROM anomalies ORDER BY ts DESC LIMIT ?1")?;
        let v = st.query_map([limit], |r| Ok(Anomaly { id: r.get(0)?, ts: r.get(1)?, kind: r.get(2)?, severity: r.get(3)?, message: r.get(4)?,
            data: serde_json::from_str(&r.get::<_, String>(5)?).unwrap_or_default(), resolved_at: r.get(6)? }))?.collect::<rusqlite::Result<_>>()?;
        Ok(v)
    })
}

#[derive(Debug, Clone, Serialize)]
pub struct HistoryPoint { pub ts: i64, pub cpu: f64, pub cpu_max: f64, pub mem_used: i64, pub disk_used: i64, pub net_rx: i64, pub net_tx: i64, pub disk_read: i64, pub disk_write: i64 }

/// Historical metrics. Short ranges come from raw samples, long ones from 1-minute rollups.
pub fn history(db: &Db, since_ms: i64) -> Result<Vec<HistoryPoint>> {
    let range = now_ms() - since_ms;
    db.read(|c| {
        let v = if range <= 2 * 3_600_000 {
            let mut st = c.prepare("SELECT ts,cpu,cpu,mem_used,disk_used,net_rx,net_tx,disk_read,disk_write FROM metrics WHERE ts>=?1 ORDER BY ts")?;
            st.query_map([since_ms], map_hist)?.collect::<rusqlite::Result<Vec<_>>>()?
        } else {
            let mut st = c.prepare("SELECT ts,cpu_avg,cpu_max,mem_avg,disk_used,net_rx,net_tx,disk_read,disk_write FROM metrics_1m WHERE ts>=?1 ORDER BY ts")?;
            st.query_map([since_ms], map_hist)?.collect::<rusqlite::Result<Vec<_>>>()?
        };
        Ok(v)
    })
}
fn map_hist(r: &rusqlite::Row) -> rusqlite::Result<HistoryPoint> {
    Ok(HistoryPoint { ts: r.get(0)?, cpu: r.get(1)?, cpu_max: r.get(2)?, mem_used: r.get(3)?, disk_used: r.get(4)?, net_rx: r.get(5)?, net_tx: r.get(6)?, disk_read: r.get(7)?, disk_write: r.get(8)? })
}

#[derive(Debug, Clone, Serialize)]
pub struct Diagnostic { pub severity: String, pub title: String, pub detail: String, pub action: Option<String> }

/// Rule-based actionable diagnostics from the current state.
pub fn diagnostics(s: Option<&Sample>, procs: &[ProcInfo], projects: &[crate::workspace::Project]) -> Vec<Diagnostic> {
    let mut d = vec![];
    let Some(s) = s else {
        return vec![Diagnostic { severity: "info".into(), title: "Collecting first samples".into(), detail: "System metrics will appear within a few seconds.".into(), action: None }];
    };
    let mem = pct(s.mem_used, s.mem_total);
    if mem > 85.0 {
        let top: Vec<String> = { let mut p = procs.to_vec(); p.sort_by_key(|x| std::cmp::Reverse(x.mem)); p.iter().take(3).map(|p| format!("{} ({})", p.name, human_bytes(p.mem))).collect() };
        d.push(Diagnostic { severity: "warning".into(), title: format!("Memory pressure: {mem:.0}% used"), detail: format!("Largest consumers: {}", top.join(", ")), action: Some("Close unused applications or browser tabs; consider stopping idle dev servers.".into()) });
    }
    if s.swap_total > 0 && pct(s.swap_used, s.swap_total) > 50.0 {
        d.push(Diagnostic { severity: "warning".into(), title: format!("Heavy swap usage ({})", human_bytes(s.swap_used)), detail: "The system is paging memory to disk, which slows builds dramatically.".into(), action: Some("Reduce parallel build jobs (e.g. CARGO_BUILD_JOBS, make -j) or free memory.".into()) });
    }
    for disk in &s.disks {
        let p = pct(disk.used, disk.total);
        if p > 85.0 {
            let stale_builds: Vec<String> = projects.iter().filter(|pr| !pr.missing && pr.last_activity.is_some_and(|t| now_ms() - t > 30 * 86_400_000))
                .filter(|pr| std::path::Path::new(&pr.path).join("target").is_dir() || std::path::Path::new(&pr.path).join("node_modules").is_dir())
                .take(5).map(|pr| pr.name.clone()).collect();
            d.push(Diagnostic { severity: if p > 95.0 { "critical" } else { "warning" }.into(), title: format!("{} is {p:.0}% full", disk.mount),
                detail: format!("{} free of {}", human_bytes(disk.total - disk.used), human_bytes(disk.total)),
                action: Some(if stale_builds.is_empty() { "Remove large unused files; clear package caches (cargo cache, npm cache clean).".into() }
                    else { format!("Inactive projects with build artifacts (target/ or node_modules/): {}. Cleaning them is usually safe.", stale_builds.join(", ")) }) });
        }
    }
    let ncpu = s.per_core.len().max(1) as f64;
    if s.load1 > ncpu * 1.5 { d.push(Diagnostic { severity: "warning".into(), title: format!("Load average {:.1} on {} cores", s.load1, ncpu), detail: "More runnable tasks than CPU cores; the system is saturated.".into(), action: None }); }
    for p in procs.iter().filter(|p| p.cpu > 50.0).take(3) {
        d.push(Diagnostic { severity: "info".into(), title: format!("{} is using {:.0}% CPU", p.name, p.cpu), detail: format!("pid {}, running for {}m, {} RSS", p.pid, p.run_time / 60, human_bytes(p.mem)), action: Some("If this is unexpected, inspect or stop the process.".into()) });
    }
    let zombies = procs.iter().filter(|p| p.status.contains("Zombie")).count();
    if zombies > 0 { d.push(Diagnostic { severity: "info".into(), title: format!("{zombies} zombie process(es) among top consumers"), detail: "A parent is not reaping its children.".into(), action: None }); }
    let dirty: Vec<&crate::workspace::Project> = projects.iter().filter(|p| !p.missing && p.git.as_ref().is_some_and(|g| g.ahead > 0)).collect();
    if !dirty.is_empty() { d.push(Diagnostic { severity: "info".into(), title: format!("{} project(s) have unpushed commits", dirty.len()), detail: dirty.iter().take(5).map(|p| p.name.as_str()).collect::<Vec<_>>().join(", "), action: Some("Push to avoid losing work.".into()) }); }
    if s.self_cpu > 5.0 { d.push(Diagnostic { severity: "info".into(), title: format!("FORGE itself is using {:.1}% CPU", s.self_cpu), detail: "Monitoring overhead is higher than expected.".into(), action: Some("Increase monitor.sample_interval_ms in Settings.".into()) }); }
    if d.is_empty() { d.push(Diagnostic { severity: "ok".into(), title: "No problems detected".into(), detail: format!("CPU {:.0}%, memory {mem:.0}%, load {:.2}", s.cpu, s.load1), action: None }); }
    d
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn ewma_ignores_short_spike_and_flags_sustained() {
        let mut e = Ewma::new(0.1);
        for _ in 0..50 { assert!(!e.observe(10.0 + (rand_jitter()), 4.0, 20.0, 3)); }
        assert!(!e.observe(95.0, 4.0, 20.0, 3)); // single spike
        assert!(!e.observe(10.0, 4.0, 20.0, 3));
        assert!(!e.observe(95.0, 4.0, 20.0, 3));
        assert!(!e.observe(95.0, 4.0, 20.0, 3));
        assert!(e.observe(95.0, 4.0, 20.0, 3)); // third consecutive
        assert!(e.mean < 20.0, "baseline must not absorb anomaly, mean={}", e.mean);
    }
    fn rand_jitter() -> f64 { (now_ms() % 7) as f64 * 0.3 }
    #[test]
    fn proc_net_dev_parses_on_linux() {
        if cfg!(target_os = "linux") { assert!(proc_net_dev().is_some()); }
    }
    #[test]
    fn proc_diskstats_counts_whole_disks_only() {
        if cfg!(target_os = "linux") {
            let (r, _) = proc_diskstats().unwrap();
            assert!(r > 0, "a running system has read something from disk");
        }
    }
}
