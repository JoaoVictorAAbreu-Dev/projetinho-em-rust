//! Crash-recovery tests. "Crashes" are real: a child process (this test binary,
//! re-executed with an env var) is killed with SIGKILL at an arbitrary point.
mod common;
use std::process::{Command, Stdio};
use std::time::Duration;
use common::*;
use forge_core::config::{ConfigStore, CONFIG_VERSION};
use forge_core::db::{Db, Migration, MIGRATIONS};
use serde_json::{json, Value};

const BATCH: i64 = 50;

fn spawn_child(test: &str, envs: &[(&str, String)]) -> std::process::Child {
    let mut c = Command::new(std::env::current_exe().unwrap());
    c.args(["--exact", test, "--ignored", "--nocapture", "--test-threads=1"]).stdout(Stdio::null()).stderr(if std::env::var("FORGE_TEST_CHILD_STDERR").is_ok() { Stdio::inherit() } else { Stdio::null() });
    for (k, v) in envs { c.env(k, v); }
    c.spawn().unwrap()
}

/// Child: write batches of BATCH rows, each batch in one transaction, forever.
#[test]
#[ignore]
fn child_db_writer() {
    let Ok(path) = std::env::var("FORGE_CRASH_DB") else { return };
    let db = Db::open(std::path::Path::new(&path)).unwrap();
    let mut n = 0i64;
    loop {
        db.with(|c| {
            let tx = c.transaction()?;
            for i in 0..BATCH {
                tx.execute("INSERT INTO events(id,kind,payload,source,depth,ts) VALUES (?1,'crash.test','{}','\"system\"',0,?2)", rusqlite::params![format!("{n}-{i}"), n])?;
            }
            tx.commit()?; Ok(())
        }).unwrap();
        n += 1;
    }
}

/// Challenge #2: database consistency after unexpected termination.
#[test]
fn sigkill_during_writes_leaves_consistent_database() {
    let t = tempfile::tempdir().unwrap();
    let path = t.path().join("crash.db");
    Db::open(&path).unwrap(); // create schema up front
    for round in 0..5 {
        let mut child = spawn_child("child_db_writer", &[("FORGE_CRASH_DB", path.display().to_string())]);
        std::thread::sleep(Duration::from_millis(300 + round * 137));
        unsafe { libc::kill(child.id() as i32, libc::SIGKILL); }
        child.wait().unwrap();
        let db = Db::open(&path).unwrap();
        assert_eq!(db.integrity_check().unwrap(), "ok");
        let n: i64 = db.with(|c| Ok(c.query_row("SELECT COUNT(*) FROM events WHERE kind='crash.test'", [], |r| r.get(0))?)).unwrap();
        assert!(n > 0, "child wrote nothing in round {round}");
        assert_eq!(n % BATCH, 0, "round {round}: a partially committed transaction is visible ({n} rows)");
        db.with(|c| { c.execute("DELETE FROM events", [])?; Ok(()) }).unwrap();
    }
}

/// Child: start FORGE, create the workflow from env, trigger it, then hang.
#[test]
#[ignore]
fn child_workflow_runner() {
    let Ok(home) = std::env::var("FORGE_CRASH_HOME") else { return };
    let def: Value = serde_json::from_str(&std::env::var("FORGE_CRASH_WF").unwrap()).unwrap();
    let rt = tokio::runtime::Runtime::new().unwrap();
    rt.block_on(async move {
        let core = forge_core::Core::start(forge_core::paths::AppPaths::at(&home), quiet()).await.unwrap();
        let w = core.engine.create(serde_json::from_value(def).unwrap()).unwrap();
        core.engine.trigger_manual(&w.id, Value::Null).await.unwrap();
        tokio::time::sleep(Duration::from_secs(3600)).await;
    });
}

/// Spawn a child FORGE running the workflow built by `def`, wait until step 1 is in
/// flight (observed through a separate read connection), SIGKILL it, restart FORGE.
/// Step 1 blocks on `<ws>/GO` so the in-flight window is deterministic, not timing-based.
async fn crash_mid_workflow(def: impl FnOnce(&Env) -> Value) -> (Env, std::sync::Arc<forge_core::Core>, String) {
    let e = env();
    let def = def(&e);
    let mut child = spawn_child("child_workflow_runner", &[("FORGE_CRASH_HOME", e.paths.root.display().to_string()), ("FORGE_CRASH_WF", def.to_string())]);
    let mut ok = false;
    let mut conn: Option<rusqlite::Connection> = None;
    for _ in 0..600 {
        if conn.is_none() && e.paths.db.exists() {
            conn = rusqlite::Connection::open_with_flags(&e.paths.db, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY).ok();
        }
        if let Some(c) = &conn {
            let n: i64 = c.query_row("SELECT COUNT(*) FROM step_runs WHERE step_index=1 AND status='running'", [], |r| r.get(0)).unwrap_or(0);
            if n == 1 { ok = true; break; }
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    unsafe { libc::kill(child.id() as i32, libc::SIGKILL); }
    child.wait().unwrap();
    drop(conn);
    assert!(ok, "child never reached step 1");
    let core = start(&e).await;
    let run_id: String = core.db.with(|c| Ok(c.query_row("SELECT id FROM workflow_runs WHERE resumed_from IS NULL", [], |r| r.get(0))?)).unwrap();
    (e, core, run_id)
}

fn wait_for_go(e: &Env) -> Value {
    json!({"type": "exec", "program": "sh", "args": ["-c", format!("while [ ! -f {}/GO ]; do sleep 0.05; done", e.ws.display())], "cwd": e.ws})
}

/// Challenge #5: partially completed workflow, resumable step → automatically resumed
/// from the checkpoint; the completed step is NOT executed again.
#[tokio::test]
async fn sigkill_mid_workflow_auto_resumes_idempotent_step() {
    let (e, core, old) = crash_mid_workflow(|e| json!({"name": "crashy", "trigger": {"type": "manual"}, "on_interrupt": "resume", "steps": [
        {"name": "zero", "action": {"type": "exec", "program": "sh", "args": ["-c", format!("echo x >> {}/step0-count", e.ws.display())], "cwd": e.ws}},
        {"name": "one", "idempotent": true, "action": wait_for_go(e)},
        {"name": "two", "action": {"type": "notify", "title": "done"}}]})).await;
    let r_old = core.engine.get_run(&old).unwrap();
    assert_eq!(r_old.status, "interrupted");
    assert!(r_old.steps.iter().any(|s| s.name == "one" && s.status == "interrupted"), "{:?}", r_old.steps);
    let new_id: String = core.db.with(|c| Ok(c.query_row("SELECT id FROM workflow_runs WHERE resumed_from=?1", [&old], |r| r.get(0))?)).unwrap();
    std::fs::write(e.ws.join("GO"), "").unwrap();
    assert!(wait_until(Duration::from_secs(10), || core.engine.get_run(&new_id).unwrap().status == "succeeded").await, "{:?}", core.engine.get_run(&new_id));
    let resumed = core.engine.get_run(&new_id).unwrap();
    assert_eq!(resumed.steps.iter().map(|s| s.name.as_str()).collect::<Vec<_>>(), vec!["one", "two"]);
    assert_eq!(std::fs::read_to_string(e.ws.join("step0-count")).unwrap().lines().count(), 1, "completed step re-executed after crash");
    assert!(core.recovery_log.lock().unwrap().iter().any(|l| l.contains("resumed")));
}

/// Same crash, but the in-flight step is not idempotent: never auto-replayed.
#[tokio::test]
async fn sigkill_mid_workflow_non_idempotent_requires_review() {
    let (e, core, old) = crash_mid_workflow(|e| json!({"name": "careful", "trigger": {"type": "manual"}, "on_interrupt": "resume", "steps": [
        {"name": "zero", "action": {"type": "notify", "title": "a"}},
        {"name": "one", "action": wait_for_go(e)},
        {"name": "two", "action": {"type": "notify", "title": "b"}}]})).await;
    let r = core.engine.get_run(&old).unwrap();
    assert_eq!(r.status, "interrupted");
    assert!(r.error.as_deref().unwrap().contains("manual review"), "{:?}", r.error);
    let n: i64 = core.db.with(|c| Ok(c.query_row("SELECT COUNT(*) FROM workflow_runs", [], |r| r.get(0))?)).unwrap();
    assert_eq!(n, 1, "must not auto-resume");
    // A human can still resume explicitly.
    std::fs::write(e.ws.join("GO"), "").unwrap();
    let new_id = core.engine.resume(&old).unwrap();
    assert!(wait_until(Duration::from_secs(10), || core.engine.get_run(&new_id).unwrap().status == "succeeded").await);
}

// ------------------------------------------------------------------ config (challenge #8)

#[test]
fn corrupt_config_is_quarantined_and_last_good_backup_restored() {
    let t = tempfile::tempdir().unwrap();
    let (path, backups) = (t.path().join("config.toml"), t.path().join("backups"));
    let store = ConfigStore::load(&path, &backups).unwrap();
    store.update(|c| c.workspace.scan_depth = 7).unwrap();
    store.update(|c| c.workspace.scan_depth = 9).unwrap(); // backup now holds depth 7
    drop(store);
    std::fs::write(&path, "schema_version = 2\n[workspace\nscan_depth = !!!garbage").unwrap();
    let store = ConfigStore::load(&path, &backups).unwrap();
    let rep = store.report.read().unwrap().clone();
    assert!(rep.quarantined.as_ref().unwrap().exists(), "corrupt file kept for inspection");
    assert!(rep.source.starts_with("backup:"), "{rep:?}");
    assert_eq!(store.get().workspace.scan_depth, 7);
    // The recovered config was written back and now loads cleanly.
    drop(store);
    let store = ConfigStore::load(&path, &backups).unwrap();
    assert_eq!(store.report.read().unwrap().source, "file");
}

#[test]
fn semantically_invalid_config_falls_back_to_defaults_without_backups() {
    let t = tempfile::tempdir().unwrap();
    let path = t.path().join("config.toml");
    std::fs::write(&path, "schema_version = 2\n[monitor]\nsample_interval_ms = 1\n").unwrap();
    let store = ConfigStore::load(&path, &t.path().join("b")).unwrap();
    assert_eq!(store.report.read().unwrap().source, "defaults");
    assert!(store.report.read().unwrap().problems[0].contains("sample_interval_ms"));
    assert!(store.update(|c| c.monitor.sample_interval_ms = 10).is_err(), "invalid updates are rejected");
}

#[test]
fn old_config_is_migrated_and_newer_config_is_read_only() {
    let t = tempfile::tempdir().unwrap();
    let path = t.path().join("config.toml");
    std::fs::write(&path, "[monitor]\ninterval_secs = 3\n[exec]\ntimeout = 99\n").unwrap(); // v1 (no schema_version)
    let store = ConfigStore::load(&path, &t.path().join("b")).unwrap();
    assert_eq!(store.report.read().unwrap().migrated_from, Some(1));
    let c = store.get();
    assert_eq!((c.monitor.sample_interval_ms, c.exec.default_timeout_secs, c.schema_version), (3000, 99, CONFIG_VERSION));
    assert!(std::fs::read_to_string(&path).unwrap().contains("sample_interval_ms = 3000"));

    std::fs::write(&path, format!("schema_version = {}\nfuture_feature = true\n", CONFIG_VERSION + 5)).unwrap();
    let store = ConfigStore::load(&path, &t.path().join("b")).unwrap();
    assert!(store.report.read().unwrap().read_only);
    assert!(store.update(|c| c.workspace.scan_depth = 3).is_err());
    assert!(std::fs::read_to_string(&path).unwrap().contains("future_feature"), "newer config must not be clobbered");
}

// ------------------------------------------------------------------ migrations

#[test]
fn migrations_are_idempotent_checksummed_and_forward_only() {
    let t = tempfile::tempdir().unwrap();
    let p = t.path().join("m.db");
    let db = Db::open(&p).unwrap();
    assert_eq!(db.schema_version().unwrap(), MIGRATIONS.len() as i64);
    drop(db);
    Db::open(&p).unwrap(); // re-open: no-op
    // A modified, already-applied migration is detected.
    let db = Db::open(&p).unwrap();
    let tampered = [Migration { version: 1, name: "init", sql: "CREATE TABLE x(y);" }];
    assert!(matches!(db.migrate(&tampered), Err(forge_core::Error::Migration(_))));
    // A database from a newer FORGE is refused rather than silently downgraded.
    db.with(|c| { c.execute("INSERT INTO schema_migrations VALUES (999,'future','x',0)", [])?; Ok(()) }).unwrap();
    drop(db);
    match Db::open(&p) { Err(forge_core::Error::Migration(m)) => assert!(m.contains("newer")), _ => panic!("expected refusal") }
}

#[tokio::test]
async fn second_instance_on_same_data_dir_is_refused() {
    let e = env();
    let _core = start(&e).await;
    let second = forge_core::Core::start(e.paths.clone(), quiet()).await;
    assert!(matches!(second, Err(forge_core::Error::Conflict(_))));
}

#[tokio::test]
async fn interrupted_task_runs_are_marked_on_restart() {
    let e = env();
    {
        let core = start(&e).await;
        core.db.with(|c| { c.execute("INSERT INTO task_runs(id,label,command,cwd,status,started_at) VALUES ('t1','x','[]','/','running',0)", [])?; Ok(()) }).unwrap();
    }
    tokio::time::sleep(Duration::from_millis(100)).await;
    let core = start(&e).await;
    assert_eq!(core.task_runs(1).unwrap()[0].status, "interrupted");
}

#[tokio::test]
async fn anomalies_left_open_by_a_previous_process_are_closed_on_start() {
    let e = env();
    {
        let core = start(&e).await;
        forge_core::monitor::record_anomaly(&core.db, "process.cpu", "warning", "stale", serde_json::json!({})).unwrap();
    }
    tokio::time::sleep(Duration::from_millis(100)).await;
    let core = start(&e).await;
    let open = forge_core::monitor::anomalies(&core.db, 10).unwrap().into_iter().filter(|a| a.resolved_at.is_none()).count();
    assert_eq!(open, 0);
}
