//! Automation engine: event-triggered, scheduled and manual workflows made of chained
//! steps with retries, timeouts, conditions, cancellation and crash recovery.
//!
//! ## Loop prevention (challenge #4)
//! Every event carries the chain of workflow ids that caused it. A workflow is never
//! triggered by an event whose chain already contains it (direct or indirect cycle),
//! nor by an event deeper than `automation.max_chain_depth`. A per-workflow sliding
//! window rate limiter (`max_runs_per_minute`) catches anything else (e.g. a schedule
//! storm or an external event flood). Guard notices are *ephemeral* events in the
//! reserved `automation.guard.*` namespace, which the engine never matches, so the
//! guard itself cannot start a new loop.
//!
//! ## Partial workflows (challenge #5)
//! Each step attempt is recorded in `step_runs`; on success the run's `current_step`
//! checkpoint advances *in the same transaction*. If FORGE dies mid-run, startup
//! recovery marks the run `interrupted`. If the workflow opts in (`on_interrupt =
//! "resume"`) and the in-flight step is declared `idempotent`, a new run resumes at the
//! checkpoint with prior step outputs restored; otherwise it waits for a human (the UI
//! offers "Resume from step N"). History stays truthful: resumption creates a new run
//! linked via `resumed_from` rather than rewriting the old one.

use std::collections::{HashMap, VecDeque};
use std::future::Future;
use std::pin::Pin;
use std::str::FromStr;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::sync::Semaphore;
use tokio_util::sync::CancellationToken;
use crate::config::ConfigStore;
use crate::db::Db;
use crate::events::{Event, EventBus, Source};
use crate::exec::{CommandSpec, ExecPolicy, ExecResult, Executor};
use crate::util::{kind_matches, new_id, now_ms, truncate};
use crate::{Error, Result};

pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// Capabilities the engine needs from the rest of the application. Implemented by
/// `Core` (real implementation, also used in tests — no mocks).
pub trait ActionHost: Send + Sync {
    fn exec_policy(&self) -> ExecPolicy;
    fn project_task(&self, project_id: i64, task_id: String, cancel: CancellationToken) -> BoxFuture<'_, Result<ExecResult>>;
    fn invoke_plugin(&self, plugin: String, command: String, params: Value) -> BoxFuture<'_, Result<Value>>;
    fn scan(&self) -> BoxFuture<'_, Result<Value>>;
}

// ------------------------------------------------------------------ model

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct WorkflowDef {
    pub name: String,
    #[serde(default)]
    pub description: String,
    pub trigger: Trigger,
    #[serde(default)]
    pub conditions: Vec<Condition>,
    pub steps: Vec<Step>,
    #[serde(default)]
    pub concurrency: Concurrency,
    #[serde(default)]
    pub timeout_secs: Option<u64>,
    #[serde(default)]
    pub on_interrupt: OnInterrupt,
    /// Editor-only presentation data (node positions on the Automation Studio canvas).
    /// Ignored by the engine; persisted so the visual layout survives edits.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub layout: Option<Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Trigger {
    Manual,
    Interval { every_secs: u64 },
    Cron { expr: String },
    Event { pattern: String },
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Condition { pub path: String, pub op: Op, #[serde(default)] pub value: Value }

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "snake_case")]
pub enum Op { Eq, Ne, Gt, Gte, Lt, Lte, Contains, Matches, Exists, NotExists }

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Step {
    pub name: String,
    pub action: Action,
    #[serde(default)]
    pub retry: RetryPolicy,
    #[serde(default)]
    pub timeout_secs: Option<u64>,
    #[serde(default)]
    pub continue_on_error: bool,
    /// Safe to re-execute after an interruption (e.g. `cargo check`, a notification).
    #[serde(default)]
    pub idempotent: bool,
    #[serde(default)]
    pub when: Option<Condition>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(default)]
pub struct RetryPolicy { pub max_attempts: u32, pub backoff_ms: u64, pub multiplier: f64, pub max_backoff_ms: u64 }
impl Default for RetryPolicy { fn default() -> Self { RetryPolicy { max_attempts: 1, backoff_ms: 500, multiplier: 2.0, max_backoff_ms: 30_000 } } }

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(default)]
pub struct Concurrency { pub max: u32, pub on_busy: OnBusy }
impl Default for Concurrency { fn default() -> Self { Concurrency { max: 1, on_busy: OnBusy::Skip } } }

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Default)]
#[serde(rename_all = "snake_case")]
pub enum OnBusy { #[default] Skip, Queue }

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Default)]
#[serde(rename_all = "snake_case")]
pub enum OnInterrupt { #[default] Fail, Resume }

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Action {
    Exec { program: String, #[serde(default)] args: Vec<String>, cwd: String, #[serde(default)] env: std::collections::BTreeMap<String, String> },
    ProjectTask { project_id: i64, task_id: String },
    Emit { kind: String, #[serde(default)] payload: Value },
    Notify { title: String, #[serde(default)] message: String, #[serde(default = "info")] level: String },
    Delay { ms: u64 },
    Plugin { plugin: String, command: String, #[serde(default)] params: Value },
    Scan {},
    Fail { message: String },
}
fn info() -> String { "info".into() }

pub const RESERVED_GUARD_PREFIX: &str = "automation.guard";

impl WorkflowDef {
    pub fn validate(&self) -> Result<()> {
        let bad = |m: String| Err(Error::invalid(m));
        if self.name.trim().is_empty() || self.name.len() > 100 { return bad("name must be 1..100 chars".into()); }
        if self.steps.is_empty() { return bad("a workflow needs at least one step".into()); }
        if self.steps.len() > 50 { return bad("at most 50 steps".into()); }
        match &self.trigger {
            Trigger::Interval { every_secs } if *every_secs < 5 => return bad("interval must be >= 5 seconds".into()),
            Trigger::Cron { expr } => { parse_cron(expr)?; }
            Trigger::Event { pattern } => {
                if pattern.is_empty() { return bad("event pattern must not be empty".into()); }
                if pattern.starts_with(RESERVED_GUARD_PREFIX) { return bad("automation.guard.* events cannot trigger workflows".into()); }
            }
            _ => {}
        }
        if self.concurrency.max == 0 || self.concurrency.max > 16 { return bad("concurrency.max must be 1..16".into()); }
        if self.layout.as_ref().is_some_and(|l| l.to_string().len() > 64 * 1024) { return bad("layout too large".into()); }
        let mut names = std::collections::HashSet::new();
        for s in &self.steps {
            if s.name.is_empty() || !s.name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-') {
                return bad(format!("step name {:?} must be [A-Za-z0-9_-]+", s.name));
            }
            if !names.insert(&s.name) { return bad(format!("duplicate step name {:?}", s.name)); }
            if s.retry.max_attempts == 0 || s.retry.max_attempts > 10 { return bad("retry.max_attempts must be 1..10".into()); }
            match &s.action {
                Action::Exec { program, .. } if program.contains("{{") =>
                    return Err(Error::Security("the program of an exec step cannot be templated".into())),
                Action::Emit { kind, .. } if kind.starts_with(RESERVED_GUARD_PREFIX) || kind.is_empty() =>
                    return bad("invalid emit kind".into()),
                Action::Delay { ms } if *ms > 3_600_000 => return bad("delay at most 1h".into()),
                _ => {}
            }
        }
        Ok(())
    }
}

pub fn parse_cron(expr: &str) -> Result<cron::Schedule> {
    let fields = expr.split_whitespace().count();
    let full = if fields == 5 { format!("0 {expr}") } else { expr.to_string() };
    cron::Schedule::from_str(&full).map_err(|e| Error::invalid(format!("invalid cron expression: {e}")))
}

// ------------------------------------------------------------------ templating & conditions

/// Execution context visible to templates and conditions.
#[derive(Debug, Clone, Default, Serialize)]
pub struct Ctx { pub event: Value, pub steps: serde_json::Map<String, Value>, pub run: Value, pub params: Value }

impl Ctx {
    fn root(&self) -> Value { json!({"event": self.event, "steps": self.steps, "run": self.run, "params": self.params}) }
}

pub fn lookup<'a>(v: &'a Value, path: &str) -> Option<&'a Value> {
    let mut cur = v;
    for seg in path.split('.') {
        cur = match cur { Value::Object(m) => m.get(seg)?, Value::Array(a) => a.get(seg.parse::<usize>().ok()?)?, _ => return None };
    }
    Some(cur)
}

/// Replace `{{path}}` placeholders. Values are inserted as plain text into a single
/// string — never re-parsed by a shell — so templating cannot inject commands.
pub fn render(tpl: &str, ctx: &Value) -> String {
    let mut out = String::with_capacity(tpl.len());
    let mut rest = tpl;
    while let Some(i) = rest.find("{{") {
        out.push_str(&rest[..i]);
        match rest[i + 2..].find("}}") {
            Some(j) => {
                let key = rest[i + 2..i + 2 + j].trim();
                match lookup(ctx, key) { Some(Value::String(s)) => out.push_str(s), Some(Value::Null) | None => {}, Some(v) => out.push_str(&v.to_string()) }
                rest = &rest[i + 2 + j + 2..];
            }
            None => { out.push_str(&rest[i..]); rest = ""; }
        }
    }
    out.push_str(rest);
    out
}

fn render_value(v: &Value, ctx: &Value) -> Value {
    match v {
        Value::String(s) => Value::String(render(s, ctx)),
        Value::Array(a) => Value::Array(a.iter().map(|x| render_value(x, ctx)).collect()),
        Value::Object(m) => Value::Object(m.iter().map(|(k, x)| (k.clone(), render_value(x, ctx))).collect()),
        o => o.clone(),
    }
}

pub fn eval(c: &Condition, root: &Value) -> bool {
    let got = lookup(root, &c.path);
    let num = |v: &Value| v.as_f64().or_else(|| v.as_str().and_then(|s| s.parse().ok()));
    match c.op {
        Op::Exists => got.is_some_and(|v| !v.is_null()),
        Op::NotExists => got.is_none_or(|v| v.is_null()),
        Op::Eq => got == Some(&c.value),
        Op::Ne => got != Some(&c.value),
        Op::Gt | Op::Gte | Op::Lt | Op::Lte => match (got.and_then(num), num(&c.value)) {
            (Some(a), Some(b)) => match c.op { Op::Gt => a > b, Op::Gte => a >= b, Op::Lt => a < b, _ => a <= b },
            _ => false,
        },
        Op::Contains => match (got, &c.value) {
            (Some(Value::String(s)), Value::String(n)) => s.contains(n.as_str()),
            (Some(Value::Array(a)), v) => a.contains(v),
            _ => false,
        },
        Op::Matches => match (got.and_then(|v| v.as_str()), c.value.as_str()) {
            (Some(s), Some(p)) => regex::RegexBuilder::new(p).size_limit(1 << 16).build().map(|r| r.is_match(s)).unwrap_or(false),
            _ => false,
        },
    }
}

// ------------------------------------------------------------------ records

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Workflow { pub id: String, pub name: String, pub definition: WorkflowDef, pub enabled: bool, pub version: i64, pub created_at: i64, pub updated_at: i64,
    #[serde(default)] pub last_run: Option<RunSummary> }

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RunSummary { pub id: String, pub status: String, pub created_at: i64, pub finished_at: Option<i64> }

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Run {
    pub id: String, pub workflow_id: String, pub workflow_name: String, pub workflow_version: i64, pub status: String, pub trigger: Value, pub event: Option<Value>,
    pub current_step: i64, pub error: Option<String>, pub created_at: i64, pub started_at: Option<i64>, pub finished_at: Option<i64>,
    pub resumed_from: Option<String>, pub steps: Vec<StepRun>, pub total_steps: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StepRun { pub step_index: i64, pub name: String, pub attempt: i64, pub status: String, pub output: Option<String>, pub error: Option<String>, pub started_at: i64, pub finished_at: Option<i64> }

/// Legal run state transitions. Enforced with conditional UPDATEs so that racing
/// actors (e.g. cancel vs. completion) cannot produce an impossible history.
pub fn can_transition(from: &str, to: &str) -> bool {
    matches!((from, to),
        ("queued", "running") | ("queued", "cancelled") | ("queued", "interrupted") |
        ("running", "succeeded") | ("running", "failed") | ("running", "cancelled") | ("running", "interrupted"))
}

fn transition(c: &rusqlite::Connection, run_id: &str, from: &str, to: &str, error: Option<&str>) -> Result<bool> {
    debug_assert!(can_transition(from, to));
    let now = now_ms();
    let n = match to {
        "running" => c.execute("UPDATE workflow_runs SET status=?3, started_at=?4 WHERE id=?1 AND status=?2", rusqlite::params![run_id, from, to, now])?,
        _ => c.execute("UPDATE workflow_runs SET status=?3, finished_at=?4, error=COALESCE(?5,error) WHERE id=?1 AND status=?2", rusqlite::params![run_id, from, to, now, error])?,
    };
    Ok(n == 1)
}

const STEP_OUTPUT_MAX: usize = 64 * 1024;

// ------------------------------------------------------------------ engine

struct RunHandle { workflow_id: String, cancel: CancellationToken }

pub struct Engine {
    db: Db,
    bus: EventBus,
    cfg: Arc<ConfigStore>,
    exec: Executor,
    host: OnceLock<Arc<dyn ActionHost>>,
    global: Arc<Semaphore>,
    per_wf: Mutex<HashMap<String, Arc<Semaphore>>>,
    running: Mutex<HashMap<String, RunHandle>>,
    rate: Mutex<HashMap<String, VecDeque<Instant>>>,
    shutdown: CancellationToken,
    pub stats: Mutex<GuardStats>,
}

#[derive(Debug, Default, Clone, Serialize)]
pub struct GuardStats { pub cycles_blocked: u64, pub depth_blocked: u64, pub rate_limited: u64, pub busy_skipped: u64 }

#[derive(Debug, Clone, PartialEq)]
pub enum TriggerOutcome { Started(String), Suppressed(String) }

impl Engine {
    pub fn new(db: Db, bus: EventBus, cfg: Arc<ConfigStore>, exec: Executor, shutdown: CancellationToken) -> Arc<Self> {
        let par = cfg.get().automation.max_parallel_runs;
        Arc::new(Engine { db, bus, cfg, exec, host: OnceLock::new(), global: Arc::new(Semaphore::new(par)), per_wf: Mutex::new(HashMap::new()),
            running: Mutex::new(HashMap::new()), rate: Mutex::new(HashMap::new()), shutdown, stats: Mutex::new(GuardStats::default()) })
    }

    pub fn set_host(&self, h: Arc<dyn ActionHost>) { let _ = self.host.set(h); }
    fn host(&self) -> Result<&Arc<dyn ActionHost>> { self.host.get().ok_or_else(|| Error::Other("automation host not initialized".into())) }

    // ---------------- CRUD

    pub fn create(&self, def: WorkflowDef) -> Result<Workflow> {
        def.validate()?;
        let id = new_id(); let now = now_ms();
        self.db.with(|c| { c.execute("INSERT INTO workflows(id,name,definition,enabled,version,created_at,updated_at) VALUES (?1,?2,?3,1,1,?4,?4)",
            rusqlite::params![id, def.name, serde_json::to_string(&def)?, now])?; Ok(()) })?;
        self.bus.emit("automation.workflow.created", json!({"workflow_id": id, "name": def.name}));
        self.get(&id)
    }

    pub fn update(&self, id: &str, def: WorkflowDef) -> Result<Workflow> {
        def.validate()?;
        self.db.with(|c| { let n = c.execute("UPDATE workflows SET name=?2, definition=?3, version=version+1, updated_at=?4 WHERE id=?1",
            rusqlite::params![id, def.name, serde_json::to_string(&def)?, now_ms()])?; if n == 0 { return Err(Error::not_found("workflow")); } Ok(()) })?;
        self.bus.emit("automation.workflow.updated", json!({"workflow_id": id}));
        self.get(id)
    }

    pub fn set_enabled(&self, id: &str, enabled: bool) -> Result<()> {
        self.db.with(|c| { if c.execute("UPDATE workflows SET enabled=?2, updated_at=?3 WHERE id=?1", rusqlite::params![id, enabled as i64, now_ms()])? == 0 { return Err(Error::not_found("workflow")); } Ok(()) })
    }

    pub fn delete(&self, id: &str) -> Result<()> {
        for (rid, h) in self.running.lock().unwrap().iter() { if h.workflow_id == id { h.cancel.cancel(); tracing::info!(run = %rid, "cancelling run of deleted workflow"); } }
        self.db.with(|c| { if c.execute("DELETE FROM workflows WHERE id=?1", [id])? == 0 { return Err(Error::not_found("workflow")); } Ok(()) })
    }

    pub fn get(&self, id: &str) -> Result<Workflow> {
        self.list()?.into_iter().find(|w| w.id == id).ok_or_else(|| Error::not_found(format!("workflow {id}")))
    }

    pub fn list(&self) -> Result<Vec<Workflow>> {
        self.db.read(|c| {
            let mut st = c.prepare("SELECT w.id,w.name,w.definition,w.enabled,w.version,w.created_at,w.updated_at,
                r.id,r.status,r.created_at,r.finished_at FROM workflows w
                LEFT JOIN workflow_runs r ON r.id = (SELECT id FROM workflow_runs WHERE workflow_id=w.id ORDER BY created_at DESC LIMIT 1)
                ORDER BY w.name")?;
            let v = st.query_map([], |r| {
                let def: String = r.get(2)?;
                Ok(Workflow { id: r.get(0)?, name: r.get(1)?, definition: serde_json::from_str(&def).map_err(|e| rusqlite::Error::FromSqlConversionFailure(2, rusqlite::types::Type::Text, Box::new(e)))?,
                    enabled: r.get::<_, i64>(3)? != 0, version: r.get(4)?, created_at: r.get(5)?, updated_at: r.get(6)?,
                    last_run: match r.get::<_, Option<String>>(7)? { Some(id) => Some(RunSummary { id, status: r.get(8)?, created_at: r.get(9)?, finished_at: r.get(10)? }), None => None } })
            })?.collect::<rusqlite::Result<_>>()?;
            Ok(v)
        })
    }

    // ---------------- triggering

    pub async fn trigger_manual(self: &Arc<Self>, id: &str, params: Value) -> Result<String> {
        let wf = self.get(id)?;
        let root = Event::new("automation.manual", json!({"workflow_id": id, "params": params}), Source::User);
        match self.trigger(&wf, json!({"type": "manual"}), Arc::new(root), params, true)? {
            TriggerOutcome::Started(r) => Ok(r),
            TriggerOutcome::Suppressed(why) => Err(Error::Conflict(why)),
        }
    }

    /// Core admission control. `force` bypasses conditions (manual runs) but never the loop guards.
    pub fn trigger(self: &Arc<Self>, wf: &Workflow, trigger: Value, event: Arc<Event>, params: Value, force: bool) -> Result<TriggerOutcome> {
        let acfg = self.cfg.get().automation;
        if !acfg.enabled && !force { return Ok(TriggerOutcome::Suppressed("automation disabled".into())); }
        if !wf.enabled && !force { return Ok(TriggerOutcome::Suppressed("workflow disabled".into())); }
        // Loop guard 1: cycle in causation chain.
        if event.chain.iter().any(|w| w == &wf.id) {
            self.stats.lock().unwrap().cycles_blocked += 1;
            return Ok(self.guard(wf, "cycle", &event, format!("cycle detected: workflow already in causation chain (depth {})", event.depth)));
        }
        // Loop guard 2: depth.
        if event.depth >= acfg.max_chain_depth {
            self.stats.lock().unwrap().depth_blocked += 1;
            return Ok(self.guard(wf, "depth", &event, format!("max chain depth {} reached", acfg.max_chain_depth)));
        }
        // Conditions.
        let ctx = Ctx { event: serde_json::to_value(&*event)?, params: params.clone(), ..Default::default() };
        if !force && !wf.definition.conditions.iter().all(|c| eval(c, &ctx.root())) {
            return Ok(TriggerOutcome::Suppressed("conditions not met".into()));
        }
        // Loop guard 3: rate limit (sliding 60 s window) for automatic triggers. Explicit
        // manual runs are not a runaway loop and are not throttled.
        if !force {
            let mut rate = self.rate.lock().unwrap();
            let q = rate.entry(wf.id.clone()).or_default();
            let now = Instant::now();
            while q.front().is_some_and(|t| now.duration_since(*t) > Duration::from_secs(60)) { q.pop_front(); }
            if q.len() as u32 >= acfg.max_runs_per_minute {
                drop(rate);
                self.stats.lock().unwrap().rate_limited += 1;
                return Ok(self.guard(wf, "rate", &event, format!("rate limit of {} runs/minute exceeded", acfg.max_runs_per_minute)));
            }
            q.push_back(now);
        }
        // Concurrency policy.
        let sem = self.per_wf.lock().unwrap().entry(wf.id.clone()).or_insert_with(|| Arc::new(Semaphore::new(wf.definition.concurrency.max as usize))).clone();
        if wf.definition.concurrency.on_busy == OnBusy::Skip && sem.available_permits() == 0 {
            self.stats.lock().unwrap().busy_skipped += 1;
            return Ok(TriggerOutcome::Suppressed("workflow busy (on_busy = skip)".into()));
        }
        let run_id = new_id();
        let def = wf.definition.clone();
        self.db.with(|c| { c.execute("INSERT INTO workflow_runs(id,workflow_id,workflow_version,definition,status,trigger,event,created_at) VALUES (?1,?2,?3,?4,'queued',?5,?6,?7)",
            rusqlite::params![run_id, wf.id, wf.version, serde_json::to_string(&def)?, trigger.to_string(), serde_json::to_string(&*event)?, now_ms()])?; Ok(()) })?;
        self.spawn_run(run_id.clone(), wf.id.clone(), def, event, ctx, 0, sem);
        Ok(TriggerOutcome::Started(run_id))
    }

    fn guard(&self, wf: &Workflow, reason: &str, event: &Event, msg: String) -> TriggerOutcome {
        tracing::warn!(workflow = %wf.name, reason, event = %event.kind, "automation guard: {msg}");
        self.bus.publish(Event::new(format!("{RESERVED_GUARD_PREFIX}.{reason}"), json!({"workflow_id": wf.id, "workflow": wf.name, "event_kind": event.kind, "message": msg}), Source::System).ephemeral());
        self.db.audit("system", "automation.guard", json!({"workflow_id": wf.id, "reason": reason, "event": event.kind, "depth": event.depth}), "denied");
        TriggerOutcome::Suppressed(msg)
    }

    #[allow(clippy::too_many_arguments)]
    fn spawn_run(self: &Arc<Self>, run_id: String, wf_id: String, def: WorkflowDef, event: Arc<Event>, ctx: Ctx, start_step: usize, sem: Arc<Semaphore>) {
        let cancel = self.shutdown.child_token();
        self.running.lock().unwrap().insert(run_id.clone(), RunHandle { workflow_id: wf_id.clone(), cancel: cancel.clone() });
        let me = self.clone();
        tokio::spawn(async move {
            let res = me.execute(&run_id, &wf_id, &def, &event, ctx, start_step, sem, cancel).await;
            if let Err(e) = res { tracing::error!(run = %run_id, error = %e, "run crashed"); }
            me.running.lock().unwrap().remove(&run_id);
            let keep = me.cfg.get().automation.history_per_workflow as i64;
            let _ = me.db.call(move |c| { c.execute("DELETE FROM workflow_runs WHERE workflow_id=?1 AND status NOT IN ('queued','running') AND id NOT IN (SELECT id FROM workflow_runs WHERE workflow_id=?1 ORDER BY created_at DESC LIMIT ?2)", rusqlite::params![wf_id, keep])?; Ok(()) }).await;
        });
    }

    #[allow(clippy::too_many_arguments)]
    async fn execute(self: &Arc<Self>, run_id: &str, wf_id: &str, def: &WorkflowDef, event: &Arc<Event>, mut ctx: Ctx, start_step: usize, sem: Arc<Semaphore>, cancel: CancellationToken) -> Result<()> {
        // Admission: global + per-workflow permits. Waiting is cancellable.
        let _g = tokio::select! { p = self.global.clone().acquire_owned() => p.map_err(|_| Error::Cancelled)?, _ = cancel.cancelled() => { self.finish(run_id, wf_id, event, "queued", "cancelled", Some("cancelled while queued")).await?; return Ok(()); } };
        let _w = tokio::select! { p = sem.acquire_owned() => p.map_err(|_| Error::Cancelled)?, _ = cancel.cancelled() => { self.finish(run_id, wf_id, event, "queued", "cancelled", Some("cancelled while queued")).await?; return Ok(()); } };
        let rid = run_id.to_string();
        let started = self.db.call(move |c| transition(c, &rid, "queued", "running", None)).await?;
        if !started { return Ok(()); } // cancelled/interrupted meanwhile
        ctx.run = json!({"id": run_id, "workflow_id": wf_id});
        self.bus.publish(event.child("automation.run.started", json!({"run_id": run_id, "workflow_id": wf_id, "workflow": def.name}), wf_id, run_id));

        let deadline = def.timeout_secs.map(|s| Instant::now() + Duration::from_secs(s));
        let mut failure: Option<String> = None;
        for (i, step) in def.steps.iter().enumerate().skip(start_step) {
            if cancel.is_cancelled() { break; }
            if let Some(w) = &step.when {
                if !eval(w, &ctx.root()) {
                    self.record_step(run_id, i, &step.name, 1, "skipped", None, Some("condition not met"), true).await?;
                    continue;
                }
            }
            let mut attempt = 0u32;
            let mut backoff = step.retry.backoff_ms;
            let outcome = loop {
                attempt += 1;
                self.record_step_start(run_id, i, &step.name, attempt).await?;
                let step_timeout = step.timeout_secs.map(Duration::from_secs);
                let remaining = deadline.map(|d| d.saturating_duration_since(Instant::now()));
                let limit = match (step_timeout, remaining) { (Some(a), Some(b)) => Some(a.min(b)), (a, b) => a.or(b) };
                let fut = self.run_action(&step.action, &ctx, run_id, wf_id, event, cancel.clone());
                let r = match limit {
                    Some(l) => tokio::time::timeout(l, fut).await.unwrap_or_else(|_| Err(Error::Timeout(format!("step '{}' exceeded {:?}", step.name, l)))),
                    None => fut.await,
                };
                match r {
                    Ok(out) => {
                        self.finish_step(run_id, i, attempt, "succeeded", Some(&out), None, true).await?;
                        break Ok(out);
                    }
                    Err(Error::Cancelled) => { self.finish_step(run_id, i, attempt, "cancelled", None, Some("cancelled"), false).await?; break Err(Error::Cancelled); }
                    Err(e) => {
                        let msg = e.to_string();
                        self.finish_step(run_id, i, attempt, "failed", None, Some(&msg), false).await?;
                        // Security / validation errors are deterministic: retrying cannot help.
                        let retryable = !matches!(e, Error::Security(_) | Error::Invalid(_) | Error::PermissionDenied(_) | Error::NotFound(_));
                        if attempt >= step.retry.max_attempts || !retryable { break Err(e); }
                        self.bus.publish(Event::new("automation.step.retry", json!({"run_id": run_id, "step": step.name, "attempt": attempt, "backoff_ms": backoff, "error": msg}), Source::System).ephemeral());
                        tokio::select! { _ = tokio::time::sleep(Duration::from_millis(backoff)) => {}, _ = cancel.cancelled() => break Err(Error::Cancelled) }
                        backoff = ((backoff as f64 * step.retry.multiplier) as u64).min(step.retry.max_backoff_ms);
                    }
                }
            };
            match outcome {
                Ok(out) => { ctx.steps.insert(step.name.clone(), out); }
                Err(Error::Cancelled) => break,
                Err(e) => {
                    ctx.steps.insert(step.name.clone(), json!({"error": e.to_string(), "ok": false}));
                    if step.continue_on_error {
                        let rid = run_id.to_string();
                        self.db.call(move |c| { c.execute("UPDATE workflow_runs SET current_step=?2 WHERE id=?1", rusqlite::params![rid, i as i64 + 1])?; Ok(()) }).await?;
                        continue;
                    }
                    failure = Some(format!("step '{}' failed: {e}", step.name));
                    break;
                }
            }
        }
        let (status, err) = if cancel.is_cancelled() {
            if self.shutdown.is_cancelled() { ("interrupted", Some("FORGE shut down during run".to_string())) } else { ("cancelled", Some("cancelled by user".to_string())) }
        } else if let Some(f) = failure { ("failed", Some(f)) } else { ("succeeded", None) };
        // Release concurrency permits BEFORE publishing the terminal state: anyone who
        // observes "finished" must be able to start the workflow again immediately.
        drop(_w);
        drop(_g);
        self.finish(run_id, wf_id, event, "running", status, err.as_deref()).await
    }

    async fn finish(&self, run_id: &str, wf_id: &str, event: &Arc<Event>, from: &str, to: &str, err: Option<&str>) -> Result<()> {
        let (rid, f, t, e) = (run_id.to_string(), from.to_string(), to.to_string(), err.map(String::from));
        let changed = self.db.call(move |c| transition(c, &rid, &f, &t, e.as_deref())).await?;
        if changed {
            self.bus.publish(event.child("automation.run.finished", json!({"run_id": run_id, "workflow_id": wf_id, "status": to, "error": err}), wf_id, run_id));
        }
        Ok(())
    }

    async fn record_step_start(&self, run_id: &str, i: usize, name: &str, attempt: u32) -> Result<()> {
        let (rid, n) = (run_id.to_string(), name.to_string());
        self.db.call(move |c| { c.execute("INSERT INTO step_runs(run_id,step_index,name,attempt,status,started_at) VALUES (?1,?2,?3,?4,'running',?5)",
            rusqlite::params![rid, i as i64, n, attempt, now_ms()])?; Ok(()) }).await
    }

    /// Step completion + checkpoint advance in ONE transaction: after a crash the
    /// checkpoint can never point past a step that is not recorded as succeeded.
    #[allow(clippy::too_many_arguments)]
    async fn finish_step(&self, run_id: &str, i: usize, attempt: u32, status: &str, out: Option<&Value>, err: Option<&str>, advance: bool) -> Result<()> {
        let (rid, st) = (run_id.to_string(), status.to_string());
        let out = out.map(|o| truncate(&match o { Value::String(s) => s.clone(), v => v.to_string() }, STEP_OUTPUT_MAX));
        let err = err.map(String::from);
        self.db.call(move |c| {
            let tx = c.transaction()?;
            tx.execute("UPDATE step_runs SET status=?4, output=?5, error=?6, finished_at=?7 WHERE run_id=?1 AND step_index=?2 AND attempt=?3",
                rusqlite::params![rid, i as i64, attempt, st, out, err, now_ms()])?;
            if advance { tx.execute("UPDATE workflow_runs SET current_step=?2 WHERE id=?1", rusqlite::params![rid, i as i64 + 1])?; }
            tx.commit()?; Ok(())
        }).await
    }

    #[allow(clippy::too_many_arguments)]
    async fn record_step(&self, run_id: &str, i: usize, name: &str, attempt: u32, status: &str, out: Option<&str>, err: Option<&str>, advance: bool) -> Result<()> {
        self.record_step_start(run_id, i, name, attempt).await?;
        let o = out.map(|s| Value::String(s.into()));
        self.finish_step(run_id, i, attempt, status, o.as_ref(), err, advance).await
    }

    async fn run_action(&self, a: &Action, ctx: &Ctx, run_id: &str, wf_id: &str, event: &Arc<Event>, cancel: CancellationToken) -> Result<Value> {
        let root = ctx.root();
        match a {
            Action::Exec { program, args, cwd, env } => {
                let spec = CommandSpec {
                    program: program.clone(),
                    args: args.iter().map(|x| render(x, &root)).collect(),
                    cwd: render(cwd, &root).into(),
                    env: env.iter().map(|(k, v)| (k.clone(), render(v, &root))).collect(),
                    timeout_secs: None,
                };
                let policy = self.host()?.exec_policy();
                let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<String>();
                let bus = self.bus.clone(); let rid = run_id.to_string();
                let fwd = tokio::spawn(async move { while let Some(l) = rx.recv().await { bus.publish(Event::new("automation.step.output", json!({"run_id": rid, "line": l}), Source::System).ephemeral()); } });
                self.db.audit(&format!("workflow:{wf_id}"), "exec", json!({"program": spec.program, "args": spec.args, "cwd": spec.cwd}), "allowed");
                let res = self.exec.run(&spec, &policy, cancel, Some(tx)).await;
                let _ = fwd.await;
                let r = res?;
                exec_to_value(r)
            }
            Action::ProjectTask { project_id, task_id } => exec_to_value(self.host()?.project_task(*project_id, task_id.clone(), cancel).await?),
            Action::Emit { kind, payload } => {
                let p = render_value(payload, &root);
                let e = self.bus.publish(event.child(render(kind, &root), p, wf_id, run_id));
                Ok(json!({"event_id": e.id, "kind": e.kind}))
            }
            Action::Notify { title, message, level } => {
                let (t, m) = (render(title, &root), render(message, &root));
                self.bus.publish(event.child("notification", json!({"title": t, "message": m, "level": level, "run_id": run_id}), wf_id, run_id));
                Ok(json!({"notified": true, "title": t}))
            }
            Action::Delay { ms } => {
                tokio::select! { _ = tokio::time::sleep(Duration::from_millis(*ms)) => Ok(json!({"slept_ms": ms})), _ = cancel.cancelled() => Err(Error::Cancelled) }
            }
            Action::Plugin { plugin, command, params } => {
                let p = render_value(params, &root);
                tokio::select! { r = self.host()?.invoke_plugin(plugin.clone(), command.clone(), p) => r, _ = cancel.cancelled() => Err(Error::Cancelled) }
            }
            Action::Scan {} => tokio::select! { r = self.host()?.scan() => r, _ = cancel.cancelled() => Err(Error::Cancelled) },
            Action::Fail { message } => Err(Error::Other(render(message, &root))),
        }
    }

    // ---------------- control

    pub fn cancel(&self, run_id: &str) -> Result<()> {
        if let Some(h) = self.running.lock().unwrap().get(run_id) { h.cancel.cancel(); return Ok(()); }
        Err(Error::not_found("run is not active"))
    }

    pub fn active_runs(&self) -> Vec<String> { self.running.lock().unwrap().keys().cloned().collect() }

    /// Resume an interrupted or failed run from its checkpoint as a new linked run.
    pub fn resume(self: &Arc<Self>, run_id: &str) -> Result<String> {
        let old = self.get_run(run_id)?;
        if !matches!(old.status.as_str(), "interrupted" | "failed") { return Err(Error::Conflict(format!("cannot resume a run in state '{}'", old.status))); }
        let wf = self.get(&old.workflow_id)?;
        self.start_resumed(&wf, &old)
    }

    fn start_resumed(self: &Arc<Self>, wf: &Workflow, old: &Run) -> Result<String> {
        let def: WorkflowDef = self.db.with(|c| Ok(serde_json::from_str::<WorkflowDef>(&c.query_row("SELECT definition FROM workflow_runs WHERE id=?1", [&old.id], |r| r.get::<_, String>(0))?)?))?;
        let event: Arc<Event> = Arc::new(old.event.clone().and_then(|e| serde_json::from_value(e).ok()).unwrap_or_else(|| Event::new("automation.resume", Value::Null, Source::User)));
        // Restore outputs of steps that already succeeded so templates keep working.
        let mut ctx = Ctx { event: serde_json::to_value(&*event)?, ..Default::default() };
        for s in old.steps.iter().filter(|s| s.status == "succeeded" && (s.step_index as usize) < old.current_step as usize) {
            let v = s.output.as_deref().map(|o| serde_json::from_str(o).unwrap_or(Value::String(o.into()))).unwrap_or(Value::Null);
            ctx.steps.insert(s.name.clone(), v);
        }
        let new_id = new_id();
        let start = old.current_step as usize;
        self.db.with(|c| { c.execute("INSERT INTO workflow_runs(id,workflow_id,workflow_version,definition,status,trigger,event,created_at,resumed_from,current_step) VALUES (?1,?2,?3,?4,'queued',?5,?6,?7,?8,?9)",
            rusqlite::params![new_id, wf.id, old.workflow_version, serde_json::to_string(&def)?, json!({"type":"resume","from": old.id}).to_string(), serde_json::to_string(&*event)?, now_ms(), old.id, start as i64])?; Ok(()) })?;
        let sem = self.per_wf.lock().unwrap().entry(wf.id.clone()).or_insert_with(|| Arc::new(Semaphore::new(def.concurrency.max as usize))).clone();
        self.spawn_run(new_id.clone(), wf.id.clone(), def, event, ctx, start, sem);
        Ok(new_id)
    }

    /// Startup recovery: called before the engine accepts new work.
    pub fn recover(self: &Arc<Self>) -> Result<Vec<(String, String)>> {
        let stale: Vec<(String, String, String, i64)> = self.db.with(|c| {
            let mut st = c.prepare("SELECT id, workflow_id, status, current_step FROM workflow_runs WHERE status IN ('queued','running')")?;
            let v = st.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))?.collect::<rusqlite::Result<_>>()?;
            Ok(v)
        })?;
        let mut report = vec![];
        for (id, wf_id, status, cur) in stale {
            let def: WorkflowDef = self.db.with(|c| Ok(serde_json::from_str(&c.query_row("SELECT definition FROM workflow_runs WHERE id=?1", [&id], |r| r.get::<_, String>(0))?)?))?;
            let inflight = def.steps.get(cur as usize);
            let safe = inflight.is_none_or(|s| s.idempotent) || status == "queued";
            let auto = def.on_interrupt == OnInterrupt::Resume && safe;
            let msg = if auto { "interrupted by shutdown/crash; automatically resumed".to_string() }
                else if !safe { format!("interrupted during non-idempotent step '{}'; manual review required before resuming", inflight.map(|s| s.name.as_str()).unwrap_or("?")) }
                else { "interrupted by shutdown/crash (on_interrupt = fail)".to_string() };
            self.db.with(|c| {
                let tx = c.transaction()?;
                tx.execute("UPDATE step_runs SET status='interrupted', finished_at=?2, error='process terminated' WHERE run_id=?1 AND status='running'", rusqlite::params![id, now_ms()])?;
                transition(&tx, &id, &status, "interrupted", Some(&msg))?;
                tx.commit()?; Ok(())
            })?;
            let mut action = "marked interrupted".to_string();
            if auto {
                if let (Ok(wf), Ok(old)) = (self.get(&wf_id), self.get_run(&id)) {
                    match self.start_resumed(&wf, &old) { Ok(n) => action = format!("resumed as {n}"), Err(e) => action = format!("resume failed: {e}") }
                }
            }
            tracing::warn!(run = %id, %action, "recovered interrupted run");
            self.bus.emit("automation.run.recovered", json!({"run_id": id, "workflow_id": wf_id, "action": action, "message": msg}));
            report.push((id, action));
        }
        Ok(report)
    }

    pub fn get_run(&self, id: &str) -> Result<Run> {
        self.db.read(|c| {
            let mut run = c.query_row("SELECT r.id,r.workflow_id,COALESCE(w.name,'(deleted)'),r.workflow_version,r.status,r.trigger,r.event,r.current_step,r.error,r.created_at,r.started_at,r.finished_at,r.resumed_from,r.definition
                FROM workflow_runs r LEFT JOIN workflows w ON w.id=r.workflow_id WHERE r.id=?1", [id], |r| {
                let def: WorkflowDef = serde_json::from_str(&r.get::<_, String>(13)?).map_err(|e| rusqlite::Error::FromSqlConversionFailure(13, rusqlite::types::Type::Text, Box::new(e)))?;
                Ok(Run { id: r.get(0)?, workflow_id: r.get(1)?, workflow_name: r.get(2)?, workflow_version: r.get(3)?, status: r.get(4)?,
                    trigger: serde_json::from_str(&r.get::<_, String>(5)?).unwrap_or_default(), event: r.get::<_, Option<String>>(6)?.and_then(|s| serde_json::from_str(&s).ok()),
                    current_step: r.get(7)?, error: r.get(8)?, created_at: r.get(9)?, started_at: r.get(10)?, finished_at: r.get(11)?, resumed_from: r.get(12)?, steps: vec![], total_steps: def.steps.len() })
            }).map_err(|e| match e { rusqlite::Error::QueryReturnedNoRows => Error::not_found(format!("run {id}")), e => e.into() })?;
            let mut st = c.prepare("SELECT step_index,name,attempt,status,output,error,started_at,finished_at FROM step_runs WHERE run_id=?1 ORDER BY step_index, attempt")?;
            run.steps = st.query_map([id], |r| Ok(StepRun { step_index: r.get(0)?, name: r.get(1)?, attempt: r.get(2)?, status: r.get(3)?, output: r.get(4)?, error: r.get(5)?, started_at: r.get(6)?, finished_at: r.get(7)? }))?
                .collect::<rusqlite::Result<_>>()?;
            Ok(run)
        })
    }

    pub fn list_runs(&self, workflow_id: Option<&str>, limit: i64) -> Result<Vec<Run>> {
        let ids: Vec<String> = self.db.read(|c| {
            let mut st = c.prepare("SELECT id FROM workflow_runs WHERE (?1 IS NULL OR workflow_id=?1) ORDER BY created_at DESC LIMIT ?2")?;
            let v = st.query_map(rusqlite::params![workflow_id, limit], |r| r.get(0))?.collect::<rusqlite::Result<_>>()?;
            Ok(v)
        })?;
        ids.iter().map(|i| self.get_run(i)).collect()
    }

    // ---------------- background loops

    /// Starts the event listener and the scheduler.
    pub fn start(self: &Arc<Self>) {
        let me = self.clone();
        let mut rx = self.bus.subscribe();
        tokio::spawn(async move {
            loop {
                let ev = tokio::select! { r = rx.recv() => r, _ = me.shutdown.cancelled() => break };
                let ev = match ev {
                    Ok(e) => e,
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(n)) => { tracing::warn!(missed = n, "automation listener lagged; events dropped"); continue; }
                    Err(_) => break,
                };
                if ev.ephemeral || ev.kind.starts_with(RESERVED_GUARD_PREFIX) { continue; }
                let Ok(wfs) = me.list() else { continue };
                for wf in wfs.iter().filter(|w| w.enabled) {
                    if let Trigger::Event { pattern } = &wf.definition.trigger {
                        if kind_matches(pattern, &ev.kind) {
                            if let Err(e) = me.trigger(wf, json!({"type": "event", "kind": ev.kind}), ev.clone(), Value::Null, false) { tracing::error!(error = %e, "trigger failed"); }
                        }
                    }
                }
            }
        });
        let me = self.clone();
        tokio::spawn(async move {
            let mut next_due: HashMap<String, (i64, i64)> = HashMap::new(); // wf id -> (version, due ms)
            let mut tick = tokio::time::interval(Duration::from_millis(500));
            loop {
                tokio::select! { _ = tick.tick() => {}, _ = me.shutdown.cancelled() => break }
                let Ok(wfs) = me.list() else { continue };
                let now = now_ms();
                let mut live = std::collections::HashSet::new();
                for wf in wfs.iter().filter(|w| w.enabled) {
                    let due_after = |from: i64| -> Option<i64> { match &wf.definition.trigger {
                        Trigger::Interval { every_secs } => Some(from + *every_secs as i64 * 1000),
                        Trigger::Cron { expr } => parse_cron(expr).ok().and_then(|s| s.after(&chrono::DateTime::<chrono::Utc>::from_timestamp_millis(from)?.with_timezone(&chrono::Local)).next()).map(|d| d.timestamp_millis()),
                        _ => None,
                    }};
                    let Some(first) = due_after(now) else { continue };
                    live.insert(wf.id.clone());
                    let entry = next_due.entry(wf.id.clone()).or_insert((wf.version, first));
                    if entry.0 != wf.version { *entry = (wf.version, first); }
                    if now >= entry.1 {
                        entry.1 = due_after(now).unwrap_or(i64::MAX);
                        let root = Arc::new(Event::new("automation.schedule", json!({"workflow_id": wf.id}), Source::System));
                        let _ = me.trigger(wf, json!({"type": "schedule"}), root, Value::Null, false);
                    }
                }
                next_due.retain(|k, _| live.contains(k));
            }
        });
    }
}

fn exec_to_value(r: ExecResult) -> Result<Value> {
    let ok = r.success();
    let v = json!({"exit_code": r.exit_code, "kind": r.kind, "output": truncate(&r.output, STEP_OUTPUT_MAX), "duration_ms": r.duration_ms, "truncated": r.truncated});
    if ok { Ok(v) } else {
        let tail: String = r.output.lines().rev().take(5).collect::<Vec<_>>().into_iter().rev().collect::<Vec<_>>().join(" | ");
        match r.kind {
            crate::exec::ExitKind::Timeout => Err(Error::Timeout("command timed out".into())),
            crate::exec::ExitKind::Cancelled => Err(Error::Cancelled),
            _ => Err(Error::Other(format!("command exited with {:?}: {}", r.exit_code, truncate(&tail, 500)))),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn render_does_not_reparse() {
        let ctx = json!({"event": {"payload": {"name": "x; rm -rf / #"}}});
        assert_eq!(render("echo {{event.payload.name}}", &ctx), "echo x; rm -rf / #");
        assert_eq!(render("{{missing}}-{{ event.payload.name }}", &ctx), "-x; rm -rf / #");
        assert_eq!(render("unterminated {{ x", &ctx), "unterminated {{ x");
    }
    #[test]
    fn conditions() {
        let root = json!({"event": {"payload": {"cpu": 95.5, "name": "cargo", "tags": ["a"]}}});
        let c = |path: &str, op, value| Condition { path: path.into(), op, value };
        assert!(eval(&c("event.payload.cpu", Op::Gt, json!(90)), &root));
        assert!(!eval(&c("event.payload.cpu", Op::Lt, json!(90)), &root));
        assert!(eval(&c("event.payload.name", Op::Matches, json!("^car")), &root));
        assert!(eval(&c("event.payload.tags", Op::Contains, json!("a")), &root));
        assert!(eval(&c("event.payload.nope", Op::NotExists, Value::Null), &root));
    }
    #[test]
    fn validation_rejects_templated_program() {
        let def = WorkflowDef { name: "x".into(), description: String::new(), trigger: Trigger::Manual, conditions: vec![],
            steps: vec![Step { name: "a".into(), action: Action::Exec { program: "{{event.payload.p}}".into(), args: vec![], cwd: "/".into(), env: Default::default() },
                retry: Default::default(), timeout_secs: None, continue_on_error: false, idempotent: false, when: None }],
            concurrency: Default::default(), timeout_secs: None, on_interrupt: Default::default(), layout: None };
        assert!(matches!(def.validate(), Err(Error::Security(_))));
    }
    #[test]
    fn transitions() {
        assert!(can_transition("queued", "running"));
        assert!(!can_transition("succeeded", "running"));
        assert!(!can_transition("failed", "succeeded"));
    }
    #[test]
    fn cron_five_fields() { assert!(parse_cron("*/5 * * * *").is_ok()); assert!(parse_cron("nonsense").is_err()); }
}
