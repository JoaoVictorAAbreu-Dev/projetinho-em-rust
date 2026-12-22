//! Challenge #1 (concurrent operations must not corrupt state) and #10 (responsiveness).
mod common;
use std::time::{Duration, Instant};
use common::*;
use forge_core::{workspace, Error};
use serde_json::{json, Value};

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn concurrent_mutations_keep_invariants() {
    let e = env();
    for i in 0..10 { repo(&e.ws.join(format!("p{i}")), &[("README.md", "x")]); }
    let core = start(&e).await;
    core.scan().await.unwrap();
    let ids: Vec<i64> = workspace::list(&core.db).unwrap().iter().map(|p| p.id).collect();
    let cats: Vec<i64> = (0..4).map(|i| workspace::create_category(&core.db, &format!("c{i}"), "#123456").unwrap()).collect();
    let mut hs = vec![];
    for t in 0..32 {
        let (db, ids, cats) = (core.db.clone(), ids.clone(), cats.clone());
        hs.push(tokio::task::spawn_blocking(move || {
            for k in 0..100 {
                let pid = ids[(t * 7 + k) % ids.len()];
                // NotFound is the correct answer when another thread just deleted the category.
                match workspace::set_category(&db, pid, Some(cats[(t + k) % cats.len()])) { Ok(()) | Err(Error::NotFound(_)) => {}, Err(e) => panic!("{e}") }
                workspace::set_pinned(&db, pid, k % 2 == 0).unwrap();
                if k % 25 == 0 { let _ = workspace::delete_category(&db, cats[k % cats.len()]); }
            }
        }));
    }
    // Scans racing with the writers: single-flight, the rest get Conflict.
    let mut scans = vec![];
    for _ in 0..8 { let c = core.clone(); scans.push(tokio::spawn(async move { c.scan().await })); }
    for h in hs { h.await.unwrap(); }
    let results: Vec<_> = futures_join(scans).await;
    assert!(results.iter().any(|r| r.is_ok()));
    assert!(results.iter().all(|r| r.is_ok() || matches!(r, Err(Error::Conflict(_)))));
    assert_eq!(core.db.integrity_check().unwrap(), "ok");
    // Referential integrity: no project points at a deleted category.
    let dangling: i64 = core.db.with(|c| Ok(c.query_row("SELECT COUNT(*) FROM projects WHERE category_id IS NOT NULL AND category_id NOT IN (SELECT id FROM categories)", [], |r| r.get(0))?)).unwrap();
    assert_eq!(dangling, 0);
    assert_eq!(workspace::list(&core.db).unwrap().len(), 10, "no duplicated projects");
}

async fn futures_join<T>(hs: Vec<tokio::task::JoinHandle<T>>) -> Vec<T> { let mut v = vec![]; for h in hs { v.push(h.await.unwrap()); } v }

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn concurrent_triggers_respect_concurrency_limits() {
    let e = env();
    let core = start(&e).await;
    let w = core.engine.create(serde_json::from_value(json!({"name": "one-at-a-time", "trigger": {"type": "manual"}, "concurrency": {"max": 1, "on_busy": "queue"},
        "steps": [{"name": "s", "action": {"type": "exec", "program": "sh", "args": ["-c", format!("echo start >> {l}; sleep 0.1; echo end >> {l}", l = e.ws.join("log").display())], "cwd": e.ws}}]})).unwrap()).unwrap();
    let mut hs = vec![];
    for _ in 0..10 { let (c, id) = (core.clone(), w.id.clone()); hs.push(tokio::spawn(async move { c.engine.trigger_manual(&id, Value::Null).await })); }
    let ids: Vec<String> = futures_join(hs).await.into_iter().map(|r| r.unwrap()).collect();
    assert!(wait_until(Duration::from_secs(20), || ids.iter().all(|i| core.engine.get_run(i).unwrap().status == "succeeded")).await);
    let log = std::fs::read_to_string(e.ws.join("log")).unwrap();
    let lines: Vec<&str> = log.lines().collect();
    assert_eq!(lines.len(), 20);
    for pair in lines.chunks(2) { assert_eq!(pair, ["start", "end"], "runs overlapped: {log}"); }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn cancel_racing_completion_never_produces_illegal_states() {
    let e = env();
    let core = start(&e).await;
    let w = core.engine.create(serde_json::from_value(json!({"name": "race", "trigger": {"type": "manual"}, "concurrency": {"max": 16, "on_busy": "queue"},
        "steps": [{"name": "d", "action": {"type": "delay", "ms": 20}}]})).unwrap()).unwrap();
    let mut ids = vec![];
    for i in 0..40 {
        let id = core.engine.trigger_manual(&w.id, Value::Null).await.unwrap();
        let (c, id2) = (core.clone(), id.clone());
        tokio::spawn(async move { tokio::time::sleep(Duration::from_millis((i % 5) * 7)).await; let _ = c.engine.cancel(&id2); });
        ids.push(id);
    }
    assert!(wait_until(Duration::from_secs(20), || ids.iter().all(|i| { let s = core.engine.get_run(i).map_err(|e| panic!("get_run {i}: {e}")).unwrap().status; s == "succeeded" || s == "cancelled" })).await);
    for i in &ids {
        let r = core.engine.get_run(i).unwrap();
        assert!(r.finished_at.is_some());
        if r.status == "succeeded" { assert!(r.steps.iter().all(|s| s.status == "succeeded")); }
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn event_bus_does_not_block_publishers_on_slow_subscribers() {
    let bus = forge_core::events::EventBus::new();
    let _slow = bus.subscribe(); // never reads
    let mut fast = bus.subscribe();
    let reader = tokio::spawn(async move { let mut n = 0; while n < 10_000 { match fast.recv().await { Ok(_) => n += 1, Err(tokio::sync::broadcast::error::RecvError::Lagged(k)) => n += k as usize, Err(_) => break } } n });
    let t = Instant::now();
    let pubs: Vec<_> = (0..4).map(|_| { let b = bus.clone(); tokio::spawn(async move { for i in 0..2500 { b.emit("bench.x", json!({"i": i})); if i % 256 == 0 { tokio::task::yield_now().await; } } }) }).collect();
    for p in pubs { p.await.unwrap(); }
    assert!(t.elapsed() < Duration::from_secs(2), "publishing stalled: {:?}", t.elapsed());
    assert_eq!(tokio::time::timeout(Duration::from_secs(5), reader).await.unwrap().unwrap(), 10_000);
}

/// Challenge #10: the async runtime stays responsive while heavy work runs.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn runtime_stays_responsive_during_heavy_scan_and_commands() {
    let e = env();
    for i in 0..30 { let d = e.ws.join(format!("big{i}")); for f in 0..150 { write(&d.join(format!("src/f{f}.rs")), &"fn x() {}\n".repeat(50)); } write(&d.join("Cargo.toml"), "[package]\nname='x'\n"); }
    let core = start(&e).await;
    let c2 = core.clone();
    let scan = tokio::spawn(async move { c2.scan().await });
    let mut cmds = vec![];
    for _ in 0..6 { let (c, ws) = (core.clone(), e.ws.clone()); cmds.push(tokio::spawn(async move {
        forge_core::exec::run(&forge_core::exec::CommandSpec { program: "sh".into(), args: vec!["-c".into(), "i=0; while [ $i -lt 30000 ]; do i=$((i+1)); done".into()], cwd: ws, env: Default::default(), timeout_secs: None },
            &c.exec_policy(), tokio_util::sync::CancellationToken::new(), None).await })); }
    // Measure scheduling latency of a trivial task while all of that runs.
    let mut worst = Duration::ZERO;
    while !scan.is_finished() {
        let t = Instant::now();
        tokio::time::sleep(Duration::from_millis(5)).await;
        worst = worst.max(t.elapsed().saturating_sub(Duration::from_millis(5)));
        let t = Instant::now();
        let _ = core.engine.list().unwrap();
        worst = worst.max(t.elapsed());
    }
    let r = scan.await.unwrap().unwrap();
    for c in cmds { c.await.unwrap().unwrap(); }
    eprintln!("scanned {} projects in {} ms; worst scheduling/query latency during load: {:?}", r.found, r.duration_ms, worst);
    assert_eq!(r.found, 30);
    assert!(worst < Duration::from_millis(250), "runtime stalled for {worst:?}");
}
