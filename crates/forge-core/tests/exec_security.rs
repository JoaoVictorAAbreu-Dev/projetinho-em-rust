mod common;
use std::collections::BTreeMap;
use std::time::{Duration, Instant};
use forge_core::exec::{self, CommandSpec, ExecPolicy, ExitKind};
use forge_core::Error;
use tokio_util::sync::CancellationToken;

fn policy(root: &std::path::Path) -> ExecPolicy {
    ExecPolicy { allowed_programs: vec!["echo".into(), "sh".into(), "printf".into(), "cat".into()], allowed_roots: vec![root.to_path_buf()],
        default_timeout: Duration::from_secs(10), max_output_bytes: 4096 }
}
fn spec(prog: &str, args: &[&str], cwd: &std::path::Path) -> CommandSpec {
    CommandSpec { program: prog.into(), args: args.iter().map(|s| s.to_string()).collect(), cwd: cwd.into(), env: BTreeMap::new(), timeout_secs: None }
}

#[tokio::test]
async fn shell_metacharacters_are_inert() {
    let t = tempfile::tempdir().unwrap();
    let canary = t.path().join("pwned");
    let attacks = [
        format!("; touch {}", canary.display()), format!("$(touch {})", canary.display()), format!("`touch {}`", canary.display()),
        format!("x && touch {}", canary.display()), format!("x | touch {}", canary.display()), format!("\n touch {}", canary.display()),
    ];
    for a in &attacks {
        let r = exec::run(&spec("echo", &[a], t.path()), &policy(t.path()), CancellationToken::new(), None).await.unwrap();
        assert!(r.success());
        assert_eq!(r.output.trim_end_matches('\n'), a.as_str(), "argument must arrive verbatim");
    }
    assert!(!canary.exists(), "an injection payload was executed");
}

#[tokio::test]
async fn program_allowlist_and_validation() {
    let t = tempfile::tempdir().unwrap();
    let p = policy(t.path());
    let deny = |r: Result<exec::Validated, Error>| match r { Err(Error::Security(_)) => {}, Err(e) => panic!("expected security error, got {e}"), Ok(_) => panic!("expected denial") };
    deny(exec::validate(&spec("rm", &["-rf", "/"], t.path()), &p));
    deny(exec::validate(&spec("bash", &[], t.path()), &p));
    deny(exec::validate(&spec("./echo", &[], t.path()), &p));             // relative path
    deny(exec::validate(&spec("/tmp/echo", &[], t.path()), &p));           // absolute, not listed
    deny(exec::validate(&spec("echo hi", &[], t.path()), &p));             // whitespace in program
    deny(exec::validate(&spec("echo", &["a\0b"], t.path()), &p));          // NUL byte
    let mut s = spec("echo", &[], t.path());
    s.env.insert("LD_PRELOAD".into(), "/tmp/x.so".into());
    deny(exec::validate(&s, &p));
    let mut s = spec("echo", &[], t.path());
    s.env.insert("NODE_OPTIONS".into(), "--require /tmp/x.js".into());
    deny(exec::validate(&s, &p));
    let mut s = spec("echo", &[], t.path());
    s.env.insert("BAD-NAME".into(), "1".into());
    deny(exec::validate(&s, &p));
    assert!(exec::validate(&spec("echo", &["ok"], t.path()), &p).is_ok());
}

#[tokio::test]
async fn working_directory_is_confined_to_roots() {
    let t = tempfile::tempdir().unwrap();
    let root = t.path().join("root"); std::fs::create_dir_all(root.join("proj")).unwrap();
    let outside = t.path().join("outside"); std::fs::create_dir_all(&outside).unwrap();
    std::os::unix::fs::symlink(&outside, root.join("escape")).unwrap();
    let p = policy(&root);
    assert!(exec::validate(&spec("echo", &[], &root.join("proj")), &p).is_ok());
    for bad in [outside.clone(), root.join("proj/../../outside"), root.join("escape"), "/".into()] {
        assert!(matches!(exec::validate(&spec("echo", &[], &bad), &p), Err(Error::Security(_))), "{bad:?} should be rejected");
    }
}

#[tokio::test]
async fn environment_is_sanitized() {
    let t = tempfile::tempdir().unwrap();
    // SAFETY: test-local env mutation before spawning.
    unsafe { std::env::set_var("FORGE_TEST_SECRET", "hunter2"); }
    let mut s = spec("sh", &["-c", "env"], t.path());
    s.env.insert("MY_VAR".into(), "ok".into());
    let r = exec::run(&s, &policy(t.path()), CancellationToken::new(), None).await.unwrap();
    assert!(!r.output.contains("hunter2"), "parent environment leaked into child");
    assert!(r.output.contains("MY_VAR=ok"));
}

#[tokio::test]
async fn timeout_kills_the_whole_process_group() {
    let t = tempfile::tempdir().unwrap();
    let pidfile = t.path().join("grandchild.pid");
    let script = format!("sleep 30 & echo $! > {}; wait", pidfile.display());
    let mut s = spec("sh", &["-c", &script], t.path());
    s.timeout_secs = Some(1);
    let started = Instant::now();
    let r = exec::run(&s, &policy(t.path()), CancellationToken::new(), None).await.unwrap();
    assert_eq!(r.kind, ExitKind::Timeout);
    assert!(started.elapsed() < Duration::from_secs(5));
    let gpid: i32 = std::fs::read_to_string(&pidfile).unwrap().trim().parse().unwrap();
    tokio::time::sleep(Duration::from_millis(200)).await;
    let alive = unsafe { libc::kill(gpid, 0) } == 0 && !std::fs::read_to_string(format!("/proc/{gpid}/stat")).unwrap_or_default().contains(") Z ");
    assert!(!alive, "grandchild {gpid} survived the timeout");
}

#[tokio::test]
async fn cancellation_and_output_cap() {
    let t = tempfile::tempdir().unwrap();
    let cancel = CancellationToken::new();
    let c2 = cancel.clone();
    tokio::spawn(async move { tokio::time::sleep(Duration::from_millis(300)).await; c2.cancel(); });
    let r = exec::run(&spec("sh", &["-c", "sleep 30"], t.path()), &policy(t.path()), cancel, None).await.unwrap();
    assert_eq!(r.kind, ExitKind::Cancelled);

    let r = exec::run(&spec("sh", &["-c", "i=0; while [ $i -lt 2000 ]; do echo line-$i-xxxxxxxxxxxxxxxxxxxx; i=$((i+1)); done"], t.path()), &policy(t.path()), CancellationToken::new(), None).await.unwrap();
    assert!(r.truncated && r.output.len() <= 4096, "len {}", r.output.len());

    let r = exec::run(&spec("sh", &["-c", "echo out; echo err >&2; exit 3"], t.path()), &policy(t.path()), CancellationToken::new(), None).await.unwrap();
    assert_eq!(r.exit_code, Some(3));
    assert!(r.output.contains("out") && r.output.contains("err"));
}

#[tokio::test]
async fn project_task_api_cannot_run_undiscovered_programs() {
    let e = common::env();
    common::repo(&e.ws.join("p"), &[("Makefile", "hello:\n\t@echo hi-from-make\n"), ("README.md", "")]);
    let core = common::start(&e).await;
    core.scan().await.unwrap();
    let p = &forge_core::workspace::list(&core.db).unwrap()[0];
    assert!(matches!(core.start_task(p.id, "make:rm -rf /").await, Err(Error::NotFound(_))));
    assert!(matches!(core.start_command(p.id, "bash".into(), vec!["-c".into(), "id".into()]).await, Err(Error::Security(_))));
    let audit = core.audit_log(10).unwrap();
    assert!(audit.iter().any(|a| a["outcome"] == "denied" && a["action"] == "command.run"), "denial must be audited");
    if forge_core::exec::which("make").is_some() {
        let id = core.start_task(p.id, "make:hello").await.unwrap();
        assert!(common::wait_until(Duration::from_secs(10), || core.task_runs(5).unwrap().iter().any(|t| t.id == id && t.status == "succeeded")).await);
        assert!(core.task_runs(5).unwrap()[0].output.contains("hi-from-make"));
    }
}
