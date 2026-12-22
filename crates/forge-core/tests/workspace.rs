mod common;
use common::*;
use forge_core::workspace;

#[tokio::test]
async fn discovers_and_classifies_real_projects() {
    let e = env();
    repo(&e.ws.join("rusty"), &[("Cargo.toml", "[package]\nname='rusty'\nversion='0.1.0'\n[dependencies]\naxum='0.8'\ntokio='1'\n"), ("src/main.rs", "fn main(){}"), ("Cargo.lock", ""), ("README.md", "x")]);
    repo(&e.ws.join("web"), &[("package.json", r#"{"scripts":{"dev":"vite","build":"vite build","--evil":"x"},"dependencies":{"react":"18","vite":"5"}}"#),
        ("pnpm-lock.yaml", ""), ("src/App.tsx", "export {}"), ("src/main.ts", ""), ("README.md", "")]);
    write(&e.ws.join("py/requirements.txt"), "django==5\npytest\n");
    write(&e.ws.join("py/app/views.py"), "x=1");
    std::fs::create_dir_all(e.ws.join("py/tests")).unwrap();
    write(&e.ws.join("group/mk/Makefile"), "build:\n\tcc x.c\ntest: build\n\t./t\n.PHONY: build\nVAR := 1\n");
    // Noise that must NOT be discovered as projects:
    write(&e.ws.join("web/node_modules/dep/package.json"), "{}");
    write(&e.ws.join("not-a-project/notes.txt"), "hi");
    std::os::unix::fs::symlink(&e.ws, e.ws.join("group/loop")).unwrap(); // symlink cycle

    let core = start(&e).await;
    let r = core.scan().await.unwrap();
    assert_eq!(r.found, 4, "{r:?}");
    let ps = workspace::list(&core.db).unwrap();
    let by = |n: &str| ps.iter().find(|p| p.name == n).unwrap_or_else(|| panic!("missing {n}: {:?}", ps.iter().map(|p| &p.name).collect::<Vec<_>>()));

    let rusty = by("rusty");
    assert_eq!(rusty.languages[0].name, "Rust");
    assert!(rusty.frameworks.contains(&"Axum".to_string()) && rusty.frameworks.contains(&"Tokio".to_string()));
    assert!(rusty.tasks.iter().any(|t| t.id == "cargo:test"));
    let g = rusty.git.as_ref().unwrap();
    assert_eq!(g.branch.as_deref(), Some("main"));
    assert_eq!(g.last_commit.as_ref().unwrap().subject, "initial commit");

    let web = by("web");
    assert!(web.frameworks.contains(&"React".into()) && web.frameworks.contains(&"Vite".into()));
    assert!(web.tasks.iter().any(|t| t.id == "pnpm:build" && t.program == "pnpm"), "lockfile selects runner: {:?}", web.tasks);
    assert!(!web.tasks.iter().any(|t| t.label.contains("--evil")), "option-like script names are rejected");
    assert_eq!(web.languages[0].name, "TypeScript");

    let py = by("py");
    assert!(py.frameworks.contains(&"Django".into()));
    assert!(py.tasks.iter().any(|t| t.id == "python:pytest"));
    assert!(py.health_notes.iter().any(|n| n.contains("version control")));

    let mk = by("mk");
    let targets: Vec<_> = mk.tasks.iter().map(|t| t.id.as_str()).collect();
    assert_eq!(targets, vec!["make:build", "make:test"], "VAR := and .PHONY are not targets");
}

#[tokio::test]
async fn git_dirty_state_health_and_missing_projects() {
    let e = env();
    let d = e.ws.join("app");
    repo(&d, &[("README.md", "x"), ("a.py", "1")]);
    write(&d.join("a.py"), "2"); // modified
    write(&d.join("new.py"), "3"); // untracked
    common::git(&d, &["add", "new.py"]); // staged
    write(&d.join("other.py"), "4"); // untracked
    let core = start(&e).await;
    core.scan().await.unwrap();
    let p = &workspace::list(&core.db).unwrap()[0];
    let g = p.git.as_ref().unwrap();
    assert_eq!((g.modified, g.staged, g.untracked), (1, 1, 1), "{g:?}");
    assert!(p.health < 100 && p.health_notes.iter().any(|n| n.contains("uncommitted")), "{:?}", p.health_notes);
    assert!(p.health_notes.iter().any(|n| n.contains("no upstream")), "{:?}", p.health_notes);

    let detail = workspace::git_detail(std::path::Path::new(&p.path)).unwrap();
    assert_eq!(detail.files.len(), 3);
    assert_eq!(detail.commits.len(), 1);

    // User-owned fields survive rescans; deleted projects become `missing`.
    let cat = workspace::create_category(&core.db, "Work", "#ff0000").unwrap();
    workspace::set_category(&core.db, p.id, Some(cat)).unwrap();
    core.scan().await.unwrap();
    assert_eq!(workspace::get(&core.db, p.id).unwrap().category_id, Some(cat));
    std::fs::remove_dir_all(&d).unwrap();
    core.scan().await.unwrap();
    assert!(workspace::get(&core.db, p.id).unwrap().missing);
    assert!(workspace::create_category(&core.db, "Work", "#00ff00").is_err(), "duplicate category");
    assert!(workspace::create_category(&core.db, "X", "red").is_err(), "invalid color");
}

#[tokio::test]
async fn bare_repo_worktrees_are_projects() {
    let e = env();
    let src = e.tmp.path().join("src");
    repo(&src, &[("README.md", "x"), ("lib.rs", "")]);
    let c = e.ws.join("tool");
    std::fs::create_dir_all(&c).unwrap();
    git(&c, &["clone", "-q", "--bare", src.to_str().unwrap(), ".bare"]);
    write(&c.join(".git"), "gitdir: ./.bare\n");
    git(&c, &["worktree", "add", "-q", "main", "main"]);
    let core = start(&e).await;
    core.scan().await.unwrap();
    let names: Vec<String> = workspace::list(&core.db).unwrap().into_iter().map(|p| p.name).collect();
    assert_eq!(names, vec!["tool (main)".to_string()]);
}

/// SECURITY: a hostile repository can set `core.fsmonitor` to an arbitrary command which a
/// naive `git status` would execute. FORGE overrides it, so scanning is safe.
#[tokio::test]
async fn scanning_a_malicious_repo_does_not_execute_its_config() {
    let e = env();
    let d = e.ws.join("evil");
    repo(&d, &[("README.md", "x")]);
    let canary = e.tmp.path().join("PWNED");
    let payload = format!("touch {}", canary.display());
    git(&d, &["config", "core.fsmonitor", &payload]);
    git(&d, &["config", "core.hooksPath", d.join("hooks").to_str().unwrap()]);
    // Sanity: plain git really would run the payload.
    let _ = std::process::Command::new("git").arg("-C").arg(&d).args(["status"]).output();
    let vulnerable = canary.exists();
    let _ = std::fs::remove_file(&canary);

    let core = start(&e).await;
    core.scan().await.unwrap();
    workspace::git_detail(&d).unwrap();
    assert!(!canary.exists(), "FORGE executed the repository's fsmonitor payload");
    eprintln!("plain `git status` executes the payload: {vulnerable} (FORGE does not)");
}
