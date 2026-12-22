mod common;
use std::time::Duration;
use common::*;
use forge_core::automation::*;
use serde_json::{json, Value};

fn wf(v: Value) -> WorkflowDef { serde_json::from_value(v).expect("valid workflow json") }

async fn wait_run(core: &forge_core::Core, id: &str) -> Run {
    let ok = wait_until(Duration::from_secs(20), || core.engine.get_run(id).map(|r| !["queued", "running"].contains(&r.status.as_str())).unwrap_or(false)).await;
    assert!(ok, "run did not finish: {:?}", core.engine.get_run(id));
    core.engine.get_run(id).unwrap()
}

fn runs_of(core: &forge_core::Core, wf: &str) -> Vec<Run> { core.engine.list_runs(Some(wf), 1000).unwrap() }

#[tokio::test]
async fn chained_steps_pass_outputs_and_templates_stay_literal() {
    let e = env();
    let core = start(&e).await;
    let ws = e.ws.display().to_string();
    let w = core.engine.create(wf(json!({"name": "chain", "trigger": {"type": "manual"}, "steps": [
        {"name": "first", "action": {"type": "exec", "program": "echo", "args": ["hello; rm -rf /tmp/nope"], "cwd": ws}},
        {"name": "second", "action": {"type": "exec", "program": "echo", "args": ["got: {{steps.first.output}}"], "cwd": ws}},
        {"name": "skip_me", "when": {"path": "steps.first.exit_code", "op": "ne", "value": 0}, "action": {"type": "fail", "message": "should be skipped"}},
        {"name": "done", "action": {"type": "notify", "title": "ok {{run.id}}"}}
    ]}))).unwrap();
    let run_id = core.engine.trigger_manual(&w.id, Value::Null).await.unwrap();
    let r = wait_run(&core, &run_id).await;
    assert_eq!(r.status, "succeeded", "{r:?}");
    let second: Value = serde_json::from_str(r.steps.iter().find(|s| s.name == "second").unwrap().output.as_ref().unwrap()).unwrap();
    assert_eq!(second["output"].as_str().unwrap().trim(), "got: hello; rm -rf /tmp/nope");
    assert_eq!(r.steps.iter().find(|s| s.name == "skip_me").unwrap().status, "skipped");
    assert_eq!(r.current_step, 4);
}

#[tokio::test]
async fn retries_with_backoff_then_succeeds() {
    let e = env();
    let core = start(&e).await;
    let counter = e.tmp.path().join("ws/count");
    // Fails on attempts 1 and 2, succeeds on attempt 3.
    let script = format!("n=$(cat {c} 2>/dev/null || echo 0); n=$((n+1)); echo $n > {c}; [ $n -ge 3 ]", c = counter.display());
    let w = core.engine.create(wf(json!({"name": "flaky", "trigger": {"type": "manual"}, "steps": [
        {"name": "flaky", "action": {"type": "exec", "program": "sh", "args": ["-c", script], "cwd": e.ws}, "retry": {"max_attempts": 4, "backoff_ms": 50}}]}))).unwrap();
    let r = wait_run(&core, &core.engine.trigger_manual(&w.id, Value::Null).await.unwrap()).await;
    assert_eq!(r.status, "succeeded");
    let attempts: Vec<_> = r.steps.iter().map(|s| (s.attempt, s.status.clone())).collect();
    assert_eq!(attempts, vec![(1, "failed".into()), (2, "failed".into()), (3, "succeeded".into())]);
}

#[tokio::test]
async fn failure_stops_chain_unless_continue_on_error() {
    let e = env();
    let core = start(&e).await;
    let w = core.engine.create(wf(json!({"name": "fails", "trigger": {"type": "manual"}, "steps": [
        {"name": "soft", "action": {"type": "fail", "message": "soft failure"}, "continue_on_error": true},
        {"name": "hard", "action": {"type": "fail", "message": "boom {{steps.soft.error}}"}, "retry": {"max_attempts": 2, "backoff_ms": 10}},
        {"name": "never", "action": {"type": "notify", "title": "unreachable"}}]}))).unwrap();
    let r = wait_run(&core, &core.engine.trigger_manual(&w.id, Value::Null).await.unwrap()).await;
    assert_eq!(r.status, "failed");
    assert!(r.error.as_deref().unwrap().contains("hard"));
    assert!(!r.steps.iter().any(|s| s.name == "never"));
    assert_eq!(r.steps.iter().filter(|s| s.name == "hard").count(), 2, "retried");
    // Security errors are deterministic and must not be retried.
    let w2 = core.engine.create(wf(json!({"name": "denied", "trigger": {"type": "manual"}, "steps": [
        {"name": "x", "action": {"type": "exec", "program": "curl", "args": ["evil"], "cwd": e.ws}, "retry": {"max_attempts": 5, "backoff_ms": 10}}]}))).unwrap();
    let r2 = wait_run(&core, &core.engine.trigger_manual(&w2.id, Value::Null).await.unwrap()).await;
    assert_eq!(r2.status, "failed");
    assert_eq!(r2.steps.len(), 1, "security failure retried");
    assert!(r2.error.unwrap().contains("allowlist"));
}

#[tokio::test]
async fn cancellation_stops_a_running_workflow() {
    let e = env();
    let core = start(&e).await;
    let w = core.engine.create(wf(json!({"name": "slow", "trigger": {"type": "manual"}, "steps": [
        {"name": "wait", "action": {"type": "delay", "ms": 30000}}, {"name": "after", "action": {"type": "notify", "title": "x"}}]}))).unwrap();
    let id = core.engine.trigger_manual(&w.id, Value::Null).await.unwrap();
    assert!(wait_until(Duration::from_secs(5), || core.engine.get_run(&id).unwrap().status == "running").await);
    core.engine.cancel(&id).unwrap();
    let r = wait_run(&core, &id).await;
    assert_eq!(r.status, "cancelled");
    assert_eq!(r.steps[0].status, "cancelled");
    assert!(core.engine.cancel(&id).is_err(), "already finished");
}

#[tokio::test]
async fn event_triggers_conditions_and_emitted_events() {
    let e = env();
    let core = start(&e).await;
    let w = core.engine.create(wf(json!({"name": "on-deploy", "trigger": {"type": "event", "pattern": "test.deploy.*"},
        "conditions": [{"path": "event.payload.env", "op": "eq", "value": "prod"}],
        "steps": [{"name": "announce", "action": {"type": "emit", "kind": "test.announced", "payload": {"env": "{{event.payload.env}}"}}}]}))).unwrap();
    let mut rx = core.bus.subscribe();
    core.bus.emit("test.deploy.finished", json!({"env": "staging"}));
    core.bus.emit("test.deploy.finished", json!({"env": "prod"}));
    let child = tokio::time::timeout(Duration::from_secs(5), async { loop { let ev = rx.recv().await.unwrap(); if ev.kind == "test.announced" { return ev; } } }).await.unwrap();
    assert_eq!(child.payload["env"], "prod");
    assert_eq!(child.depth, 1);
    assert_eq!(child.chain, vec![w.id.clone()]);
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(runs_of(&core, &w.id).len(), 1, "staging event filtered by condition");
}

/// Challenge #4: A → B → A … must terminate.
#[tokio::test]
async fn mutual_recursion_between_workflows_is_broken() {
    let e = env();
    let core = start(&e).await;
    let a = core.engine.create(wf(json!({"name": "A", "trigger": {"type": "event", "pattern": "loop.ping"}, "steps": [{"name": "s", "action": {"type": "emit", "kind": "loop.pong"}}]}))).unwrap();
    let b = core.engine.create(wf(json!({"name": "B", "trigger": {"type": "event", "pattern": "loop.pong"}, "steps": [{"name": "s", "action": {"type": "emit", "kind": "loop.ping"}}]}))).unwrap();
    core.bus.emit("loop.ping", json!({}));
    tokio::time::sleep(Duration::from_secs(2)).await;
    let (ra, rb) = (runs_of(&core, &a.id).len(), runs_of(&core, &b.id).len());
    assert_eq!((ra, rb), (1, 1), "ping → A → pong → B → ping(chain [A,B]) → A blocked");
    assert!(core.engine.stats.lock().unwrap().cycles_blocked >= 1);
    tokio::time::sleep(Duration::from_secs(1)).await;
    assert_eq!(runs_of(&core, &a.id).len(), 1, "no further runs after the guard");
}

#[tokio::test]
async fn self_triggering_and_wildcard_workflows_terminate() {
    let e = env();
    let core = start(&e).await;
    // Matches EVERY event, including its own lifecycle events and its own emits.
    let w = core.engine.create(wf(json!({"name": "greedy", "trigger": {"type": "event", "pattern": "*"},
        "concurrency": {"max": 16, "on_busy": "queue"},
        "steps": [{"name": "s", "action": {"type": "emit", "kind": "greedy.tick"}}]}))).unwrap();
    core.bus.emit("external.thing", json!({}));
    tokio::time::sleep(Duration::from_secs(2)).await;
    let n = runs_of(&core, &w.id).len();
    assert!(n <= 3, "a wildcard workflow must not feed on its own events (got {n} runs)");
}

#[tokio::test]
async fn chain_depth_limit_stops_long_distinct_chains() {
    let e = env_with(|c| c.automation.max_chain_depth = 3);
    let core = start(&e).await;
    let mut ids = vec![];
    for i in 0..6 {
        ids.push(core.engine.create(wf(json!({"name": format!("hop{i}"), "trigger": {"type": "event", "pattern": format!("hop.{i}")},
            "steps": [{"name": "s", "action": {"type": "emit", "kind": format!("hop.{}", i + 1)}}]}))).unwrap().id);
    }
    core.bus.emit("hop.0", json!({}));
    tokio::time::sleep(Duration::from_secs(2)).await;
    let ran: Vec<usize> = ids.iter().map(|id| runs_of(&core, id).len()).collect();
    assert_eq!(ran, vec![1, 1, 1, 0, 0, 0], "depth 3 allows hops 0..=2");
    assert!(core.engine.stats.lock().unwrap().depth_blocked >= 1);
}

#[tokio::test]
async fn rate_limiter_caps_event_storms() {
    let e = env_with(|c| c.automation.max_runs_per_minute = 5);
    let core = start(&e).await;
    let w = core.engine.create(wf(json!({"name": "storm", "trigger": {"type": "event", "pattern": "storm.*"}, "concurrency": {"max": 16, "on_busy": "queue"},
        "steps": [{"name": "s", "action": {"type": "notify", "title": "x"}}]}))).unwrap();
    for _ in 0..50 { core.bus.emit("storm.event", json!({})); }
    tokio::time::sleep(Duration::from_millis(1500)).await;
    assert_eq!(runs_of(&core, &w.id).len(), 5);
    assert!(core.engine.stats.lock().unwrap().rate_limited >= 45);
}

#[tokio::test]
async fn concurrency_skip_policy_allows_one_run_at_a_time() {
    let e = env();
    let core = start(&e).await;
    let w = core.engine.create(wf(json!({"name": "single", "trigger": {"type": "manual"}, "steps": [{"name": "d", "action": {"type": "delay", "ms": 800}}]}))).unwrap();
    let first = core.engine.trigger_manual(&w.id, Value::Null).await.unwrap();
    assert!(wait_until(Duration::from_secs(3), || core.engine.get_run(&first).unwrap().status == "running").await);
    let second = core.engine.trigger_manual(&w.id, Value::Null).await;
    assert!(matches!(second, Err(forge_core::Error::Conflict(_))), "{second:?}");
    wait_run(&core, &first).await;
    assert!(core.engine.trigger_manual(&w.id, Value::Null).await.is_ok(), "free again after completion");
}

#[tokio::test]
async fn interval_schedule_fires_and_respects_disable() {
    let e = env();
    let core = start(&e).await;
    let w = core.engine.create(wf(json!({"name": "tick", "trigger": {"type": "interval", "every_secs": 5}, "steps": [{"name": "s", "action": {"type": "notify", "title": "tick"}}]}))).unwrap();
    assert!(wait_until(Duration::from_secs(8), || !runs_of(&core, &w.id).is_empty()).await, "interval never fired");
    core.engine.set_enabled(&w.id, false).unwrap();
    let n = runs_of(&core, &w.id).len();
    tokio::time::sleep(Duration::from_secs(6)).await;
    assert_eq!(runs_of(&core, &w.id).len(), n, "disabled workflow kept firing");
}

#[tokio::test]
async fn validation_rejects_dangerous_or_broken_definitions() {
    let e = env();
    let core = start(&e).await;
    let bad = [
        json!({"name": "x", "trigger": {"type": "manual"}, "steps": []}),
        json!({"name": "x", "trigger": {"type": "interval", "every_secs": 1}, "steps": [{"name": "a", "action": {"type": "scan"}}]}),
        json!({"name": "x", "trigger": {"type": "cron", "expr": "not cron"}, "steps": [{"name": "a", "action": {"type": "scan"}}]}),
        json!({"name": "x", "trigger": {"type": "event", "pattern": "automation.guard.cycle"}, "steps": [{"name": "a", "action": {"type": "scan"}}]}),
        json!({"name": "x", "trigger": {"type": "manual"}, "steps": [{"name": "a", "action": {"type": "exec", "program": "{{event.payload.p}}", "cwd": "/"}}]}),
        json!({"name": "x", "trigger": {"type": "manual"}, "steps": [{"name": "a", "action": {"type": "scan"}}, {"name": "a", "action": {"type": "scan"}}]}),
    ];
    for b in bad { assert!(core.engine.create(wf(b.clone())).is_err(), "accepted {b}"); }
}

#[tokio::test]
async fn manual_resume_continues_from_checkpoint_with_outputs() {
    let e = env();
    let core = start(&e).await;
    let flag = e.ws.join("allow");
    let w = core.engine.create(wf(json!({"name": "resumable", "trigger": {"type": "manual"}, "steps": [
        {"name": "one", "action": {"type": "exec", "program": "echo", "args": ["first-output"], "cwd": e.ws}},
        {"name": "gate", "action": {"type": "exec", "program": "sh", "args": ["-c", format!("test -f {}", flag.display())], "cwd": e.ws}},
        {"name": "three", "action": {"type": "exec", "program": "echo", "args": ["prev={{steps.one.output}}"], "cwd": e.ws}}]}))).unwrap();
    let r1 = wait_run(&core, &core.engine.trigger_manual(&w.id, Value::Null).await.unwrap()).await;
    assert_eq!((r1.status.as_str(), r1.current_step), ("failed", 1));
    std::fs::write(&flag, "").unwrap();
    let r2 = wait_run(&core, &core.engine.resume(&r1.id).unwrap()).await;
    assert_eq!(r2.status, "succeeded");
    assert_eq!(r2.resumed_from.as_deref(), Some(r1.id.as_str()));
    assert!(r2.steps.iter().all(|s| s.name != "one"), "step one must not re-run");
    let three: Value = serde_json::from_str(r2.steps.iter().find(|s| s.name == "three").unwrap().output.as_ref().unwrap()).unwrap();
    assert!(three["output"].as_str().unwrap().contains("prev=first-output"), "{three}");
    assert!(core.engine.resume(&r2.id).is_err(), "cannot resume a succeeded run");
}
