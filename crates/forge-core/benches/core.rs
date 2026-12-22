//! FORGE core benchmarks. Run: `cargo bench -p forge-core`.
//! Every number is measured against the real implementation on this machine.
use std::path::Path;
use std::time::{Duration, Instant};
use forge_core::{config::Config, paths::AppPaths, Core, StartOptions};
use serde_json::{json, Value};

fn stats(name: &str, mut v: Vec<Duration>) {
    v.sort();
    let p = |q: f64| v[((v.len() as f64 - 1.0) * q).round() as usize];
    println!("{name:<44} n={:<6} p50={:>10.3?} p95={:>10.3?} p99={:>10.3?} max={:>10.3?}", v.len(), p(0.5), p(0.95), p(0.99), v[v.len() - 1]);
}
fn rate(name: &str, n: usize, d: Duration) { println!("{name:<44} {n} ops in {d:.2?} → {:.0} ops/s", n as f64 / d.as_secs_f64()); }

fn write(p: &Path, s: &str) { std::fs::create_dir_all(p.parent().unwrap()).unwrap(); std::fs::write(p, s).unwrap(); }

#[tokio::main(flavor = "multi_thread")]
async fn main() {
    println!("FORGE core benchmarks — {} logical CPUs\n", std::thread::available_parallelism().map(|n| n.get()).unwrap_or(0));
    let tmp = tempfile::tempdir().unwrap();
    let ws = tmp.path().join("ws");
    // Synthetic workspace: 200 projects × 60 source files.
    for i in 0..200 {
        let d = ws.join(format!("group{}/proj{i}", i % 10));
        write(&d.join("package.json"), r#"{"scripts":{"build":"x","test":"y"},"dependencies":{"react":"18"}}"#);
        for f in 0..60 { write(&d.join(format!("src/mod{f}.ts")), &format!("// TODO item {f}\nexport const v{f} = {f};\n").repeat(20)); }
    }
    let paths = AppPaths::at(tmp.path().join("data"));
    paths.ensure().unwrap();
    let mut c = Config::default();
    c.workspace.roots = vec![ws.canonicalize().unwrap()];
    c.automation.max_runs_per_minute = 1_000_000;
    std::fs::write(&paths.config, toml::to_string(&c).unwrap()).unwrap();
    let core = Core::start(paths, StartOptions { monitor: true, background: true, auto_scan: false, plugins: false }).await.unwrap();

    // --- event bus
    let bus = forge_core::events::EventBus::new();
    let mut rx = bus.subscribe();
    let t = Instant::now();
    let n = 200_000;
    // A lagging receiver is told how many events it missed (bounded buffer by design).
    let r = tokio::spawn(async move { let (mut got, mut missed) = (0usize, 0usize); while got + missed < n {
        match rx.recv().await { Ok(_) => got += 1, Err(tokio::sync::broadcast::error::RecvError::Lagged(k)) => missed += k as usize, Err(_) => break } } (got, missed) });
    for i in 0..n { bus.publish(forge_core::events::Event::new("bench.e", json!({"i": i}), forge_core::events::Source::System).ephemeral()); if i % 2048 == 0 { tokio::task::yield_now().await; } }
    let (got, missed) = r.await.unwrap();
    rate("event bus publish+deliver (in-memory)", n, t.elapsed());
    println!("{:<44} delivered {got}, dropped-for-lagging-subscriber {missed}", "");

    // --- durable event persistence (batched)
    let count = |k: &str| -> i64 { let k = k.to_string(); core.db.with(move |c| Ok(c.query_row("SELECT COUNT(*) FROM events WHERE kind=?1", [k], |r| r.get(0))?)).unwrap() };
    let n = 15_000; // below EVENT_RETENTION so the count is exact
    let dropped0 = core.bus.dropped_count();
    let t = Instant::now();
    for i in 0..n { core.bus.emit("bench.durable", json!({"i": i})); if i % 1000 == 0 { tokio::task::yield_now().await; } }
    let publish = t.elapsed();
    let dropped = core.bus.dropped_count() - dropped0;
    let mut stable = 0; let mut last = -1;
    while stable < 10 && t.elapsed() < Duration::from_secs(120) {
        let c = count("bench.durable");
        if c == last { stable += 1 } else { stable = 0; last = c; }
        if c as u64 + dropped >= n as u64 { break; }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    let persisted = count("bench.durable");
    println!("{:<44} burst of {n}: publish {publish:.2?}; persisted {persisted}, dropped {dropped}; drained in {:.2?} → {:.0} events/s to disk",
        "durable events (batched, synchronous=FULL)", t.elapsed(), persisted as f64 / t.elapsed().as_secs_f64());

    // --- workspace scan
    let t = Instant::now();
    let rep = core.scan().await.unwrap();
    println!("{:<44} {} projects / {} files in {:.2?}", "full workspace scan (discover+analyze+persist)", rep.found, rep.found * 62, t.elapsed());
    let mut v = vec![];
    let one = ws.join("group0/proj0");
    for _ in 0..50 { let t = Instant::now(); std::hint::black_box(forge_core::workspace::analyze(&one)); v.push(t.elapsed()); }
    stats("analyze one project (60 files)", v);
    let mut v = vec![];
    for _ in 0..200 { let t = Instant::now(); std::hint::black_box(forge_core::workspace::list(&core.db).unwrap()); v.push(t.elapsed()); }
    stats("list 200 projects from SQLite", v);

    // --- search
    let projects = forge_core::workspace::list(&core.db).unwrap();
    let q: forge_core::search::SearchQuery = serde_json::from_value(json!({"q": "TODO item 59", "limit": 1000})).unwrap();
    let mut v = vec![];
    let mut files = 0;
    for _ in 0..5 { let t = Instant::now(); let r = forge_core::search::search(&projects, &q, &Default::default(), Duration::from_secs(30)).unwrap(); files = r.files_scanned; v.push(t.elapsed()); }
    stats(&format!("content search ({files} files)"), v);

    // --- exec
    let pol = core.exec_policy();
    let mut v = vec![];
    for _ in 0..200 {
        let t = Instant::now();
        let r = forge_core::exec::run(&forge_core::exec::CommandSpec { program: "true".into(), args: vec![], cwd: ws.clone(), env: Default::default(), timeout_secs: None }, &pol, Default::default(), None).await.unwrap();
        assert!(r.success());
        v.push(t.elapsed());
    }
    stats("exec spawn+wait (`true`, validated)", v);

    // --- workflow end-to-end
    let w = core.engine.create(serde_json::from_value(json!({"name": "bench", "trigger": {"type": "manual"}, "concurrency": {"max": 16, "on_busy": "queue"},
        "steps": [{"name": "a", "action": {"type": "notify", "title": "x"}}, {"name": "b", "action": {"type": "emit", "kind": "bench.done"}}]})).unwrap()).unwrap();
    let mut v = vec![];
    for _ in 0..200 {
        let t = Instant::now();
        let id = core.engine.trigger_manual(&w.id, Value::Null).await.unwrap();
        loop { if core.engine.get_run(&id).unwrap().status == "succeeded" { break; } tokio::time::sleep(Duration::from_micros(200)).await; }
        v.push(t.elapsed());
    }
    stats("workflow trigger→succeeded (2 steps, durable)", v);

    // --- monitor self-cost
    tokio::time::sleep(Duration::from_secs(3)).await;
    core.monitor.watchers.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    tokio::time::sleep(Duration::from_secs(12)).await;
    let hist = core.monitor.live_history();
    let costs: Vec<Duration> = hist.iter().map(|s| Duration::from_micros(s.sample_cost_us)).collect();
    stats("monitor sample cost (incl. process scans)", costs);
    let idle_cpu: Vec<f64> = hist.iter().map(|s| s.self_cpu).collect();
    println!("{:<44} avg {:.2}% of one machine's CPU while sampling every 2s (incl. this benchmark's own work)", "FORGE self CPU", idle_cpu.iter().sum::<f64>() / idle_cpu.len().max(1) as f64);
    core.shutdown().await;
}
