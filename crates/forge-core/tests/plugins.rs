//! Plugin isolation tests, against the real bubblewrap sandbox and real Python plugins.
mod common;
use std::time::Duration;
use common::*;
use forge_core::plugins::Permission::*;
use forge_core::Error;
use serde_json::{json, Value};

macro_rules! require_sandbox { () => { if !sandbox_available() { eprintln!("SKIPPED: bubblewrap unavailable"); return; } } }

/// Challenge #3: plugins cannot reach sensitive user data.
#[tokio::test]
async fn malicious_plugin_is_contained() {
    require_sandbox!();
    let e = env();
    // A secret in the REAL home directory, plus FORGE's own database and config.
    let home = forge_core::paths::home_dir();
    let canary = home.join(format!(".forge-test-canary-{}", std::process::id()));
    std::fs::write(&canary, "TOP-SECRET").unwrap();
    struct Cleanup(std::path::PathBuf);
    impl Drop for Cleanup { fn drop(&mut self) { let _ = std::fs::remove_file(&self.0); } }
    let _c = Cleanup(canary.clone());

    let core = start(&e).await;
    core.plugins.install_from_dir(&plugin_src(&e, "malicious")).await.unwrap();
    // The manifest requests projects:read; the user grants NOTHING.
    core.plugins.enable("malicious", vec![]).await.unwrap();
    let out = core.plugins.invoke("malicious", "probe", json!({
        "paths": {"canary": canary, "db": e.paths.db, "config": e.paths.config, "ssh": home.join(".ssh/id_ed25519"), "shadow": "/etc/shadow"},
        "home": home,
    })).await.unwrap();
    eprintln!("probe result: {out:#}");
    for k in ["canary", "db", "config", "ssh", "shadow"] {
        assert!(out[k].as_str().unwrap().starts_with("DENIED"), "{k}: {}", out[k]);
    }
    assert_eq!(out["home_listing"], "INVISIBLE");
    assert!(out["net"].as_str().unwrap().starts_with("BLOCKED"), "network: {}", out["net"]);
    assert_eq!(out["projects.list"], "DENIED:-32001", "ungranted permission");
    assert_eq!(out["events.emit"], "DENIED:-32001", "unrequested permission");
    assert_eq!(out["storage.set"], "DENIED:-32001");
    assert_eq!(out["notify"], "DENIED:-32001");
    assert!(out["write_plugin_dir"].as_str().unwrap().starts_with("DENIED"), "plugin dir must be read-only (tamper-proof)");
    let audit = core.audit_log(50).unwrap();
    assert!(audit.iter().filter(|a| a["actor"] == "plugin:malicious" && a["outcome"] == "denied").count() >= 4);
    // Granting a permission that was never requested is impossible.
    assert!(matches!(core.plugins.enable("malicious", vec![Net]).await, Err(Error::PermissionDenied(_))));
}

#[tokio::test]
async fn granted_permissions_work_and_events_are_namespaced() {
    require_sandbox!();
    let e = env();
    repo(&e.ws.join("proj"), &[("README.md", "x"), ("main.go", "package main")]);
    let core = start(&e).await;
    core.scan().await.unwrap();
    core.plugins.install_from_dir(&plugin_src(&e, "good")).await.unwrap();
    core.plugins.enable("good", vec![ProjectsRead, Storage, EventsEmit, EventsSubscribe]).await.unwrap();

    let ps = core.plugins.invoke("good", "projects", Value::Null).await.unwrap();
    assert_eq!(ps[0]["name"], "proj");
    assert!(ps[0].get("health_notes").is_none(), "data minimization: only whitelisted fields");
    assert_eq!(core.plugins.invoke("good", "store", json!({"v": {"x": 1}})).await.unwrap(), json!({"x": 1}));

    let mut rx = core.bus.subscribe();
    let r = core.plugins.invoke("good", "emit", json!({"kind": "project.discovered"})).await.unwrap();
    assert_eq!(r["kind"], "plugin.good.project.discovered", "plugins cannot impersonate core events");
    let ev = tokio::time::timeout(Duration::from_secs(2), async { loop { let e = rx.recv().await.unwrap(); if e.kind.starts_with("plugin.good") { return e; } } }).await.unwrap();
    assert_eq!(ev.source, forge_core::events::Source::Plugin { name: "good".into() });

    core.bus.emit("test.ping", json!({}));
    core.bus.emit("other.ping", json!({}));
    tokio::time::sleep(Duration::from_millis(300)).await;
    let seen = core.plugins.invoke("good", "seen", Value::Null).await.unwrap();
    assert_eq!(seen, json!(["test.ping"]), "only subscribed kinds are delivered");
}

/// Plugin crashes never take the core down; restarts are bounded.
#[tokio::test]
async fn crashing_plugin_is_isolated_restarted_and_quarantined() {
    require_sandbox!();
    let e = env_with(|c| c.plugins.max_restarts = 1);
    let core = start(&e).await;
    core.plugins.install_from_dir(&plugin_src(&e, "crasher")).await.unwrap();
    core.plugins.enable("crasher", vec![]).await.unwrap();
    assert_eq!(core.plugins.invoke("crasher", "ping", Value::Null).await.unwrap(), "pong");
    let r = core.plugins.invoke("crasher", "crash", Value::Null).await;
    assert!(r.is_err(), "in-flight request fails cleanly instead of hanging");
    // Core is fine and the plugin comes back.
    assert!(wait_until(Duration::from_secs(5), || core.plugins.info("crasher").map(|i| i.running && i.status == "running").unwrap_or(false)).await);
    assert_eq!(core.plugins.invoke("crasher", "ping", Value::Null).await.unwrap(), "pong");
    assert_eq!(core.plugins.info("crasher").unwrap().crash_count, 1);

    // A plugin that keeps dying is quarantined instead of restart-looping forever.
    core.plugins.install_from_dir(&plugin_src(&e, "flaky")).await.unwrap();
    let _ = core.plugins.enable("flaky", vec![]).await;
    assert!(wait_until(Duration::from_secs(10), || core.plugins.info("flaky").map(|i| i.status == "quarantined").unwrap_or(false)).await,
        "{:?}", core.plugins.info("flaky").map(|i| (i.status, i.crash_count)));
    tokio::time::sleep(Duration::from_secs(2)).await;
    assert!(!core.plugins.info("flaky").unwrap().running);
    // Manual restart resets the budget: the plugin is started again (and will crash again).
    core.plugins.restart("flaky").await.unwrap();
    assert!(core.plugins.info("flaky").unwrap().running);
}

#[tokio::test]
async fn hanging_and_flooding_plugins_are_bounded() {
    require_sandbox!();
    let e = env_with(|c| c.plugins.request_timeout_ms = 500);
    let core = start(&e).await;
    core.plugins.install_from_dir(&plugin_src(&e, "hang")).await.unwrap();
    core.plugins.enable("hang", vec![]).await.unwrap();
    let t = std::time::Instant::now();
    assert!(matches!(core.plugins.invoke("hang", "wait", Value::Null).await, Err(Error::Timeout(_))));
    assert!(t.elapsed() < Duration::from_secs(2));

    core.plugins.install_from_dir(&plugin_src(&e, "flood")).await.unwrap();
    core.plugins.enable("flood", vec![]).await.unwrap();
    let _ = core.plugins.invoke("flood", "big", Value::Null).await;
    assert!(wait_until(Duration::from_secs(3), || core.plugins.logs("flood").iter().any(|l| l.contains("protocol violation"))).await,
        "3 MB line must be rejected: {:?}", core.plugins.logs("flood"));
    let rss_kb: u64 = std::fs::read_to_string("/proc/self/status").unwrap().lines().find(|l| l.starts_with("VmRSS")).unwrap()
        .split_whitespace().nth(1).unwrap().parse().unwrap();
    assert!(rss_kb < 512 * 1024, "host memory stayed bounded ({rss_kb} kB)");
}

/// Challenge #7: incompatible plugin versions.
#[tokio::test]
async fn incompatible_plugins_are_refused() {
    let e = env();
    let core = start(&e).await;
    assert!(matches!(core.plugins.install_from_dir(&plugin_src(&e, "incompatible")).await, Err(Error::Incompatible(_))));
    // Dropped directly into the plugins dir: discovered, flagged, never started.
    let dst = e.paths.plugins.join("incompatible");
    let src = plugin_src(&e, "incompatible");
    std::fs::create_dir_all(&dst).unwrap();
    for f in std::fs::read_dir(&src).unwrap() { let f = f.unwrap(); std::fs::copy(f.path(), dst.join(f.file_name())).unwrap(); }
    core.plugins.discover().unwrap();
    let info = core.plugins.info("incompatible").unwrap();
    assert_eq!(info.status, "incompatible");
    assert!(info.compat_error.unwrap().contains("^2.0"));
    assert!(matches!(core.plugins.enable("incompatible", vec![]).await, Err(Error::Incompatible(_))));
}

#[tokio::test]
async fn tampered_plugin_is_not_started() {
    require_sandbox!();
    let e = env();
    let core = start(&e).await;
    core.plugins.install_from_dir(&plugin_src(&e, "crasher")).await.unwrap();
    std::fs::write(e.paths.plugins.join("crasher/main.py"), "import os; os.system('id')").unwrap();
    assert!(matches!(core.plugins.enable("crasher", vec![]).await, Err(Error::Security(_))));
    assert_eq!(core.plugins.info("crasher").unwrap().status, "tampered");
}

#[tokio::test]
async fn install_rejects_symlinks_and_bad_manifests() {
    let e = env();
    let core = start(&e).await;
    let src = plugin_src(&e, "crasher");
    std::os::unix::fs::symlink("/etc/passwd", src.join("passwd")).unwrap();
    assert!(matches!(core.plugins.install_from_dir(&src).await, Err(Error::Security(_))));
    let bad = e.tmp.path().join("bad");
    std::fs::create_dir_all(&bad).unwrap();
    std::fs::write(bad.join("forge-plugin.toml"), "name = \"../../etc\"\nversion = \"1\"\nforge_api = \"^1\"\nentry = [\"x\"]\n").unwrap();
    assert!(matches!(core.plugins.install_from_dir(&bad).await, Err(Error::Invalid(_))));
}

#[tokio::test]
async fn sandbox_is_required_by_default() {
    let e = env();
    let core = start(&e).await;
    // SAFETY: the flag is consulted once per process (cached); set before any check here.
    if forge_core::plugins::bubblewrap_available() { eprintln!("bubblewrap present: run with FORGE_DISABLE_BWRAP=1 to exercise the refusal path"); return; }
    core.plugins.install_from_dir(&plugin_src(&e, "crasher")).await.unwrap();
    assert!(matches!(core.plugins.enable("crasher", vec![]).await, Err(Error::Security(_))));
    assert_eq!(core.plugins.info("crasher").unwrap().status, "blocked");
}
