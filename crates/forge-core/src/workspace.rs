//! Workspace manager: discovers projects under configured roots, detects languages,
//! frameworks, git state and runnable tasks, computes a health score, and persists it.
//!
//! Scanning is CPU/IO heavy and always runs on the blocking pool. Git is invoked as a
//! subprocess with hardening flags: `core.fsmonitor` and `core.hooksPath` are
//! overridden because a malicious repository's `.git/config` can otherwise make a
//! mere `git status` execute arbitrary programs.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};
use serde::{Deserialize, Serialize};
use crate::{db::Db, util::now_ms, Error, Result};

const MARKERS: &[&str] = &[
    "Cargo.toml", "package.json", "pyproject.toml", "setup.py", "requirements.txt", "go.mod", "pom.xml",
    "build.gradle", "build.gradle.kts", "Gemfile", "composer.json", "CMakeLists.txt", "Makefile", "deno.json",
    "pubspec.yaml", "mix.exs", "Package.swift", "stack.yaml", "flake.nix",
];

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct LangStat { pub name: String, pub files: u32 }

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct TaskDef {
    pub id: String,
    pub label: String,
    pub program: String,
    pub args: Vec<String>,
    pub source: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
pub struct GitStatus {
    pub branch: Option<String>,
    pub upstream: Option<String>,
    pub ahead: u32,
    pub behind: u32,
    pub staged: u32,
    pub modified: u32,
    pub untracked: u32,
    pub conflicts: u32,
    pub last_commit: Option<CommitInfo>,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct CommitInfo { pub hash: String, pub subject: String, pub author: String, pub ts: i64 }

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Project {
    pub id: i64,
    pub path: String,
    pub name: String,
    pub languages: Vec<LangStat>,
    pub frameworks: Vec<String>,
    pub markers: Vec<String>,
    pub tasks: Vec<TaskDef>,
    pub is_git: bool,
    pub git: Option<GitStatus>,
    pub health: i64,
    pub health_notes: Vec<String>,
    pub category_id: Option<i64>,
    pub pinned: bool,
    pub last_activity: Option<i64>,
    pub discovered_at: i64,
    pub updated_at: i64,
    pub missing: bool,
}

/// Result of analysing one directory (not yet persisted).
#[derive(Debug, Clone)]
pub struct Analysis {
    pub path: PathBuf,
    pub name: String,
    pub languages: Vec<LangStat>,
    pub frameworks: Vec<String>,
    pub markers: Vec<String>,
    pub tasks: Vec<TaskDef>,
    pub git: Option<GitStatus>,
    pub health: i64,
    pub health_notes: Vec<String>,
    pub last_activity: Option<i64>,
}

#[derive(Debug, Clone, Serialize)]
pub struct ScanReport { pub roots: Vec<String>, pub found: usize, pub new: usize, pub missing: usize, pub duration_ms: u64, pub errors: Vec<String> }

// ---------------------------------------------------------------- discovery

/// Find project directories. A directory is a project if it contains `.git` or a build
/// marker. We do not descend into a project (nested packages are part of the parent).
pub fn discover(roots: &[PathBuf], max_depth: usize, ignore: &[String]) -> Vec<PathBuf> {
    let ignore: HashSet<&str> = ignore.iter().map(|s| s.as_str()).collect();
    let mut out = vec![];
    let mut seen = HashSet::new();
    for root in roots {
        let Ok(canon) = root.canonicalize() else { continue };
        let mut stack = vec![(canon, 0usize)];
        while let Some((dir, depth)) = stack.pop() {
            if !seen.insert(dir.clone()) { continue; }
            if is_project(&dir)
                && !is_bare_container(&dir) { out.push(dir); continue; }
                // A bare repository with linked worktrees (`.bare/` + `.git` pointer): the
                // container is not a work tree; its worktree subdirectories are the projects.
            if depth >= max_depth { continue; }
            let Ok(rd) = std::fs::read_dir(&dir) else { continue };
            for e in rd.flatten() {
                let Ok(ft) = e.file_type() else { continue };
                if !ft.is_dir() || ft.is_symlink() { continue; } // never follow symlinks: avoids cycles & escapes
                let name = e.file_name();
                let n = name.to_string_lossy();
                if n.starts_with('.') || ignore.contains(n.as_ref()) { continue; }
                stack.push((e.path(), depth + 1));
            }
        }
    }
    out.sort();
    out
}

/// True for directories holding a git repository but not a work tree (bare-repo +
/// worktrees layout). Only consulted when no build marker is present.
fn is_bare_container(dir: &Path) -> bool {
    if !dir.join(".git").exists() || MARKERS.iter().any(|m| dir.join(m).is_file()) { return false; }
    !matches!(git(dir, &["rev-parse", "--is-inside-work-tree"], Duration::from_secs(3)), Ok(ref s) if s.trim() == "true")
}

fn is_project(dir: &Path) -> bool {
    dir.join(".git").exists() || MARKERS.iter().any(|m| dir.join(m).is_file())
        || std::fs::read_dir(dir).map(|rd| rd.flatten().any(|e| { let n = e.file_name(); let n = n.to_string_lossy(); n.ends_with(".csproj") || n.ends_with(".sln") })).unwrap_or(false)
}

// ---------------------------------------------------------------- analysis

fn ext_language(ext: &str) -> Option<&'static str> {
    Some(match ext {
        "rs" => "Rust", "ts" | "tsx" | "mts" | "cts" => "TypeScript", "js" | "jsx" | "mjs" | "cjs" => "JavaScript",
        "py" => "Python", "go" => "Go", "java" => "Java", "kt" | "kts" => "Kotlin", "rb" => "Ruby", "php" => "PHP",
        "c" | "h" => "C", "cc" | "cpp" | "cxx" | "hpp" | "hh" => "C++", "cs" => "C#", "swift" => "Swift",
        "dart" => "Dart", "ex" | "exs" => "Elixir", "hs" => "Haskell", "scala" => "Scala", "lua" => "Lua",
        "vue" => "Vue", "svelte" => "Svelte", "sh" | "bash" | "zsh" => "Shell", "zig" => "Zig", "nix" => "Nix",
        "html" | "htm" => "HTML", "css" | "scss" | "sass" | "less" => "CSS", "sql" => "SQL", "ml" | "mli" => "OCaml",
        _ => return None,
    })
}

/// Walk source files (respecting .gitignore) to compute language stats and newest mtime.
fn language_stats(dir: &Path, budget: usize) -> (Vec<LangStat>, Option<i64>) {
    let mut counts: HashMap<&'static str, u32> = HashMap::new();
    let mut newest: Option<i64> = None;
    let walker = ignore::WalkBuilder::new(dir).max_depth(Some(8)).hidden(true).git_ignore(true)
        .filter_entry(|e| !matches!(e.file_name().to_str(), Some("node_modules" | "target" | ".git" | "dist" | "build" | "vendor" | ".venv" | "venv")))
        .build();
    for (n, e) in walker.flatten().enumerate() {
        if n >= budget { break; }
        if !e.file_type().map(|t| t.is_file()).unwrap_or(false) { continue; }
        if let Some(l) = e.path().extension().and_then(|x| x.to_str()).and_then(ext_language) { *counts.entry(l).or_default() += 1; }
        if let Some(m) = e.metadata().ok().and_then(|m| m.modified().ok()) {
            let t = m.duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0);
            newest = Some(newest.map_or(t, |x: i64| x.max(t)));
        }
    }
    let mut v: Vec<LangStat> = counts.into_iter().map(|(k, v)| LangStat { name: k.into(), files: v }).collect();
    v.sort_by(|a, b| b.files.cmp(&a.files).then(a.name.cmp(&b.name)));
    (v, newest)
}

fn read_small(p: &Path) -> Option<String> {
    let m = std::fs::metadata(p).ok()?;
    if m.len() > 2 * 1024 * 1024 { return None; }
    std::fs::read_to_string(p).ok()
}

fn detect_frameworks_and_tasks(dir: &Path, markers: &[String]) -> (Vec<String>, Vec<TaskDef>) {
    let mut fw: Vec<String> = vec![];
    let mut tasks = vec![];
    let has = |m: &str| markers.iter().any(|x| x == m);
    let mut add_fw = |s: &str| if !fw.iter().any(|x| x == s) { fw.push(s.to_string()) };

    if has("package.json") {
        if let Some(pkg) = read_small(&dir.join("package.json")).and_then(|t| serde_json::from_str::<serde_json::Value>(&t).ok()) {
            let mut deps: HashSet<String> = HashSet::new();
            for k in ["dependencies", "devDependencies", "peerDependencies"] {
                if let Some(o) = pkg.get(k).and_then(|v| v.as_object()) { deps.extend(o.keys().cloned()); }
            }
            for (dep, name) in [("next", "Next.js"), ("react", "React"), ("vue", "Vue"), ("nuxt", "Nuxt"), ("svelte", "Svelte"),
                ("@sveltejs/kit", "SvelteKit"), ("@angular/core", "Angular"), ("express", "Express"), ("fastify", "Fastify"),
                ("@nestjs/core", "NestJS"), ("vite", "Vite"), ("electron", "Electron"), ("@tauri-apps/api", "Tauri"),
                ("react-native", "React Native"), ("expo", "Expo"), ("typescript", "TypeScript"), ("tailwindcss", "Tailwind"),
                ("jest", "Jest"), ("vitest", "Vitest"), ("astro", "Astro"), ("remix", "Remix"), ("@remix-run/react", "Remix")] {
                if deps.contains(dep) { add_fw(name); }
            }
            let runner = if dir.join("pnpm-lock.yaml").exists() { "pnpm" } else if dir.join("yarn.lock").exists() { "yarn" }
                else if dir.join("bun.lockb").exists() || dir.join("bun.lock").exists() { "bun" } else { "npm" };
            if let Some(scripts) = pkg.get("scripts").and_then(|v| v.as_object()) {
                for name in scripts.keys().take(40) {
                    if !valid_task_name(name) { continue; }
                    tasks.push(TaskDef { id: format!("{runner}:{name}"), label: format!("{runner} run {name}"), program: runner.into(),
                        args: vec!["run".into(), name.clone()], source: "package.json".into() });
                }
            }
        }
    }
    if has("Cargo.toml") {
        if let Some(t) = read_small(&dir.join("Cargo.toml")) {
            let v: toml::Value = toml::from_str(&t).unwrap_or(toml::Value::Table(Default::default()));
            let mut deps: HashSet<String> = HashSet::new();
            for k in ["dependencies", "dev-dependencies"] {
                if let Some(tb) = v.get(k).and_then(|x| x.as_table()) { deps.extend(tb.keys().cloned()); }
                if let Some(tb) = v.get("workspace").and_then(|w| w.get(k)).and_then(|x| x.as_table()) { deps.extend(tb.keys().cloned()); }
            }
            for (dep, name) in [("axum", "Axum"), ("actix-web", "Actix"), ("rocket", "Rocket"), ("tokio", "Tokio"), ("tauri", "Tauri"),
                ("bevy", "Bevy"), ("leptos", "Leptos"), ("yew", "Yew"), ("clap", "Clap"), ("serde", "Serde"), ("diesel", "Diesel"), ("sqlx", "SQLx")] {
                if deps.contains(dep) { add_fw(name); }
            }
        }
        for (n, a) in [("build", "build"), ("test", "test"), ("check", "check"), ("clippy", "clippy"), ("run", "run")] {
            tasks.push(TaskDef { id: format!("cargo:{n}"), label: format!("cargo {a}"), program: "cargo".into(), args: vec![a.into()], source: "Cargo.toml".into() });
        }
    }
    let py_text: String = ["pyproject.toml", "requirements.txt", "setup.py"].iter().filter(|m| has(m))
        .filter_map(|m| read_small(&dir.join(m))).collect::<Vec<_>>().join("\n").to_lowercase();
    if !py_text.is_empty() {
        for (dep, name) in [("django", "Django"), ("flask", "Flask"), ("fastapi", "FastAPI"), ("pytest", "pytest"), ("numpy", "NumPy"),
            ("pandas", "pandas"), ("torch", "PyTorch"), ("tensorflow", "TensorFlow"), ("streamlit", "Streamlit")] {
            if py_text.contains(dep) { add_fw(name); }
        }
        if py_text.contains("pytest") || dir.join("tests").is_dir() {
            tasks.push(TaskDef { id: "python:pytest".into(), label: "pytest".into(), program: "python3".into(), args: vec!["-m".into(), "pytest".into()], source: "python".into() });
        }
    }
    if has("go.mod") {
        if let Some(t) = read_small(&dir.join("go.mod")) {
            for (dep, name) in [("gin-gonic/gin", "Gin"), ("labstack/echo", "Echo"), ("gofiber/fiber", "Fiber"), ("spf13/cobra", "Cobra")] { if t.contains(dep) { add_fw(name); } }
        }
        for n in ["build", "test", "vet"] {
            tasks.push(TaskDef { id: format!("go:{n}"), label: format!("go {n} ./..."), program: "go".into(), args: vec![n.into(), "./...".into()], source: "go.mod".into() });
        }
    }
    if has("Gemfile") && read_small(&dir.join("Gemfile")).is_some_and(|t| t.contains("rails")) { add_fw("Rails"); }
    if has("composer.json") && read_small(&dir.join("composer.json")).is_some_and(|t| t.contains("laravel/framework")) { add_fw("Laravel"); }
    if has("Makefile") {
        if let Some(t) = read_small(&dir.join("Makefile")) {
            let re = regex::Regex::new(r"(?m)^([A-Za-z0-9][A-Za-z0-9_.-]*)\s*:([^=]|$)").unwrap();
            let mut seen = HashSet::new();
            for c in re.captures_iter(&t).take(30) {
                let name = c[1].to_string();
                if name.starts_with('.') || !seen.insert(name.clone()) || !valid_task_name(&name) { continue; }
                tasks.push(TaskDef { id: format!("make:{name}"), label: format!("make {name}"), program: "make".into(), args: vec![name], source: "Makefile".into() });
            }
        }
    }
    if dir.join("Dockerfile").exists() || dir.join("docker-compose.yml").exists() || dir.join("compose.yaml").exists() { add_fw("Docker"); }
    (fw, tasks)
}

/// Task names come from files inside (possibly untrusted) repositories. Even though they
/// are passed as single argv elements, reject anything that looks like an option so a
/// script named `--prefix=/` cannot change the runner's behaviour.
pub fn valid_task_name(n: &str) -> bool {
    !n.is_empty() && n.len() <= 100 && !n.starts_with('-')
        && n.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, ':' | '_' | '-' | '.' | '/' | '@'))
}

// ---------------------------------------------------------------- git

/// Run git with hardening flags and a hard timeout. Never uses a shell.
pub fn git(dir: &Path, args: &[&str], timeout: Duration) -> Result<String> {
    let mut cmd = Command::new("git");
    cmd.arg("-C").arg(dir)
        .args(["-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", "-c", "core.untrackedCache=false", "-c", "color.ui=false"])
        .args(args)
        .env("GIT_OPTIONAL_LOCKS", "0")       // never take index.lock: don't disturb the user's own git usage
        .env("GIT_TERMINAL_PROMPT", "0")      // never block on credential prompts
        .env("LC_ALL", "C")
        .env_remove("GIT_DIR").env_remove("GIT_WORK_TREE")
        .stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
    let mut child = cmd.spawn().map_err(|e| Error::NotFound(format!("git unavailable: {e}")))?;
    let deadline = Instant::now() + timeout;
    loop {
        match child.try_wait()? {
            Some(_) => break,
            None if Instant::now() >= deadline => { let _ = child.kill(); let _ = child.wait(); return Err(Error::Timeout(format!("git {}", args.join(" ")))); }
            None => std::thread::sleep(Duration::from_millis(5)),
        }
    }
    let out = child.wait_with_output()?;
    if !out.status.success() {
        return Err(Error::Other(format!("git {} failed: {}", args.first().unwrap_or(&""), String::from_utf8_lossy(&out.stderr).trim())));
    }
    Ok(String::from_utf8_lossy(&out.stdout).into_owned())
}

pub fn parse_porcelain_v2(s: &str) -> GitStatus {
    let mut g = GitStatus::default();
    for line in s.lines() {
        if let Some(h) = line.strip_prefix("# branch.head ") { if h != "(detached)" { g.branch = Some(h.into()); } else { g.branch = Some("(detached)".into()); } }
        else if let Some(u) = line.strip_prefix("# branch.upstream ") { g.upstream = Some(u.into()); }
        else if let Some(ab) = line.strip_prefix("# branch.ab ") {
            for p in ab.split_whitespace() {
                if let Some(a) = p.strip_prefix('+') { g.ahead = a.parse().unwrap_or(0); }
                if let Some(b) = p.strip_prefix('-') { g.behind = b.parse().unwrap_or(0); }
            }
        } else if line.starts_with("1 ") || line.starts_with("2 ") {
            let xy: Vec<char> = line[2..4].chars().collect();
            if xy[0] != '.' { g.staged += 1; }
            if xy[1] != '.' { g.modified += 1; }
        } else if line.starts_with("u ") { g.conflicts += 1; }
        else if line.starts_with("? ") { g.untracked += 1; }
    }
    g
}

pub fn git_status(dir: &Path) -> GitStatus {
    let t = Duration::from_secs(5);
    let mut g = match git(dir, &["status", "--porcelain=v2", "--branch"], t) {
        Ok(s) => parse_porcelain_v2(&s),
        Err(e) => return GitStatus { error: Some(e.to_string()), ..Default::default() },
    };
    if let Ok(s) = git(dir, &["log", "-1", "--format=%H%x1f%s%x1f%an%x1f%ct"], t) {
        let p: Vec<&str> = s.trim_end().split('\x1f').collect();
        if p.len() == 4 { g.last_commit = Some(CommitInfo { hash: p[0].into(), subject: p[1].into(), author: p[2].into(), ts: p[3].parse::<i64>().unwrap_or(0) * 1000 }); }
    }
    g
}

#[derive(Debug, Clone, Serialize)]
pub struct GitDetail { pub status: GitStatus, pub files: Vec<GitFile>, pub commits: Vec<CommitInfo>, pub branches: Vec<String> }
#[derive(Debug, Clone, Serialize)]
pub struct GitFile { pub path: String, pub index: char, pub worktree: char }

pub fn git_detail(dir: &Path) -> Result<GitDetail> {
    let t = Duration::from_secs(5);
    let raw = git(dir, &["status", "--porcelain=v2", "--branch"], t)?;
    let mut files = vec![];
    for line in raw.lines() {
        if line.starts_with("1 ") || line.starts_with("2 ") || line.starts_with("u ") {
            let xy: Vec<char> = line[2..4].chars().collect();
            let path = if line.starts_with("2 ") { line.split('\t').next().and_then(|a| a.rsplit(' ').next()).unwrap_or("") } else { line.rsplit(' ').next().unwrap_or("") };
            files.push(GitFile { path: path.into(), index: xy[0], worktree: xy[1] });
        } else if let Some(p) = line.strip_prefix("? ") { files.push(GitFile { path: p.into(), index: '?', worktree: '?' }); }
        if files.len() >= 500 { break; }
    }
    let mut status = parse_porcelain_v2(&raw);
    let commits: Vec<CommitInfo> = git(dir, &["log", "-n", "20", "--format=%H%x1f%s%x1f%an%x1f%ct"], t).unwrap_or_default()
        .lines().filter_map(|l| { let p: Vec<&str> = l.split('\x1f').collect(); (p.len() == 4).then(|| CommitInfo { hash: p[0].into(), subject: p[1].into(), author: p[2].into(), ts: p[3].parse::<i64>().unwrap_or(0) * 1000 }) }).collect();
    status.last_commit = commits.first().cloned();
    let branches = git(dir, &["for-each-ref", "--count=100", "--sort=-committerdate", "--format=%(refname:short)", "refs/heads"], t).unwrap_or_default()
        .lines().map(String::from).collect();
    Ok(GitDetail { status, files, commits, branches })
}

// ---------------------------------------------------------------- health

pub fn health(dir: &Path, markers: &[String], git: Option<&GitStatus>, tasks: &[TaskDef], langs: &[LangStat], last_activity: Option<i64>) -> (i64, Vec<String>) {
    let mut score: i64 = 100;
    let mut notes = vec![];
    match git {
        None => { score -= 15; notes.push("Not under version control".into()); }
        Some(g) if g.error.is_some() => { score -= 10; notes.push(format!("Git status unavailable: {}", g.error.as_deref().unwrap_or(""))); }
        Some(g) => {
            if g.conflicts > 0 { score -= 30; notes.push(format!("{} merge conflict(s)", g.conflicts)); }
            let dirty = g.modified + g.staged + g.untracked;
            if dirty > 0 { score -= (dirty as i64).min(20); notes.push(format!("{dirty} uncommitted change(s)")); }
            if g.ahead > 0 { score -= 5; notes.push(format!("{} unpushed commit(s)", g.ahead)); }
            if g.behind > 0 { score -= 5; notes.push(format!("{} commit(s) behind upstream", g.behind)); }
            if g.upstream.is_none() && g.last_commit.is_some() { score -= 5; notes.push("Branch has no upstream".into()); }
            if g.last_commit.is_none() { score -= 5; notes.push("No commits yet".into()); }
        }
    }
    let readme = std::fs::read_dir(dir).map(|rd| rd.flatten().any(|e| e.file_name().to_string_lossy().to_lowercase().starts_with("readme"))).unwrap_or(false);
    if !readme { score -= 10; notes.push("No README".into()); }
    let has = |m: &str| markers.iter().any(|x| x == m);
    if has("package.json") && !["package-lock.json", "pnpm-lock.yaml", "yarn.lock", "bun.lockb", "bun.lock"].iter().any(|l| dir.join(l).exists()) {
        score -= 5; notes.push("No JS lockfile (non-reproducible installs)".into());
    }
    if has("Cargo.toml") && !dir.join("Cargo.lock").exists() && dir.join("src/main.rs").exists() { score -= 5; notes.push("Binary crate without Cargo.lock".into()); }
    let has_tests = ["tests", "test", "__tests__", "spec"].iter().any(|d| dir.join(d).is_dir())
        || tasks.iter().any(|t| t.id.ends_with(":test") || t.id == "python:pytest") || has("Cargo.toml");
    if !has_tests && !langs.is_empty() { score -= 10; notes.push("No tests detected".into()); }
    if let Some(t) = last_activity { if now_ms() - t > 180 * 86_400_000 { notes.push("Inactive for more than 6 months".into()); } }
    (score.clamp(0, 100), notes)
}

pub fn analyze(dir: &Path) -> Analysis {
    let markers: Vec<String> = {
        let mut m: Vec<String> = MARKERS.iter().filter(|m| dir.join(m).is_file()).map(|s| s.to_string()).collect();
        if dir.join(".git").exists() { m.insert(0, ".git".into()); }
        if dir.join("Dockerfile").exists() { m.push("Dockerfile".into()); }
        m
    };
    let (languages, newest) = language_stats(dir, 4000);
    let (frameworks, tasks) = detect_frameworks_and_tasks(dir, &markers);
    let git = dir.join(".git").exists().then(|| git_status(dir));
    let commit_ts = git.as_ref().and_then(|g| g.last_commit.as_ref()).map(|c| c.ts);
    let last_activity = match (newest, commit_ts) { (Some(a), Some(b)) => Some(a.max(b)), (a, b) => a.or(b) };
    let (health, health_notes) = health(dir, &markers, git.as_ref(), &tasks, &languages, last_activity);
    let base: String = dir.file_name().map(|s| s.to_string_lossy().into()).unwrap_or_else(|| dir.display().to_string());
    // Linked worktree (`.git` is a file): "repo (worktree)" is far clearer than "main".
    // Only when the parent is the bare-repo container that owns this worktree.
    let parent = dir.parent();
    let in_container = dir.join(".git").is_file() && parent.is_some_and(|p| p.join(".bare").is_dir() || p.join(".git").exists());
    let name = match parent.and_then(|p| p.file_name()) {
        Some(pn) if in_container => format!("{} ({base})", pn.to_string_lossy()),
        _ => base,
    };
    Analysis {
        name,
        path: dir.to_path_buf(), languages, frameworks, markers, tasks, git, health, health_notes, last_activity,
    }
}

// ---------------------------------------------------------------- persistence

const PROJECT_COLS: &str = "id,path,name,languages,frameworks,markers,tasks,is_git,git,health,health_notes,category_id,pinned,last_activity,discovered_at,updated_at,missing";

fn row_to_project(r: &rusqlite::Row) -> rusqlite::Result<Project> {
    let j = |i: usize| -> rusqlite::Result<String> { r.get(i) };
    Ok(Project {
        id: r.get(0)?, path: r.get(1)?, name: r.get(2)?,
        languages: serde_json::from_str(&j(3)?).unwrap_or_default(),
        frameworks: serde_json::from_str(&j(4)?).unwrap_or_default(),
        markers: serde_json::from_str(&j(5)?).unwrap_or_default(),
        tasks: serde_json::from_str(&j(6)?).unwrap_or_default(),
        is_git: r.get::<_, i64>(7)? != 0,
        git: r.get::<_, Option<String>>(8)?.and_then(|s| serde_json::from_str(&s).ok()),
        health: r.get(9)?, health_notes: serde_json::from_str(&j(10)?).unwrap_or_default(),
        category_id: r.get(11)?, pinned: r.get::<_, i64>(12)? != 0, last_activity: r.get(13)?,
        discovered_at: r.get(14)?, updated_at: r.get(15)?, missing: r.get::<_, i64>(16)? != 0,
    })
}

/// Insert or update an analysed project. Returns (id, was_new). User-owned fields
/// (category, pinned) are never overwritten by a scan.
pub fn upsert(c: &rusqlite::Connection, a: &Analysis) -> Result<(i64, bool)> {
    let now = now_ms();
    let path = a.path.to_string_lossy().to_string();
    let existing: Option<i64> = c.query_row("SELECT id FROM projects WHERE path=?1", [&path], |r| r.get(0)).ok();
    let vals = rusqlite::params![
        path, a.name, serde_json::to_string(&a.languages)?, serde_json::to_string(&a.frameworks)?, serde_json::to_string(&a.markers)?,
        serde_json::to_string(&a.tasks)?, a.git.is_some() as i64, a.git.as_ref().map(|g| serde_json::to_string(g).unwrap_or_default()),
        a.health, serde_json::to_string(&a.health_notes)?, a.last_activity, now
    ];
    match existing {
        Some(id) => {
            c.execute("UPDATE projects SET path=?1,name=?2,languages=?3,frameworks=?4,markers=?5,tasks=?6,is_git=?7,git=?8,health=?9,health_notes=?10,last_activity=?11,updated_at=?12,missing=0 WHERE id=?13",
                rusqlite::params_from_iter(vals.iter().copied().chain(std::iter::once(&id as &dyn rusqlite::ToSql))))?;
            Ok((id, false))
        }
        None => {
            c.execute("INSERT INTO projects(path,name,languages,frameworks,markers,tasks,is_git,git,health,health_notes,last_activity,updated_at,discovered_at) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?12)", vals)?;
            Ok((c.last_insert_rowid(), true))
        }
    }
}

pub fn list(db: &Db) -> Result<Vec<Project>> {
    db.read(|c| {
        let mut st = c.prepare(&format!("SELECT {PROJECT_COLS} FROM projects ORDER BY missing ASC, pinned DESC, COALESCE(last_activity,0) DESC"))?;
        let v = st.query_map([], row_to_project)?.collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(v)
    })
}

pub fn get(db: &Db, id: i64) -> Result<Project> {
    db.read(|c| c.query_row(&format!("SELECT {PROJECT_COLS} FROM projects WHERE id=?1"), [id], row_to_project)
        .map_err(|e| match e { rusqlite::Error::QueryReturnedNoRows => Error::not_found(format!("project {id}")), e => e.into() }))
}

/// Mark projects under the scanned roots that were not found as missing.
pub fn mark_missing(c: &rusqlite::Connection, roots: &[PathBuf], found: &HashSet<String>) -> Result<usize> {
    let mut st = c.prepare("SELECT id, path FROM projects WHERE missing=0")?;
    let rows: Vec<(i64, String)> = st.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?.collect::<rusqlite::Result<_>>()?;
    let canon_roots: Vec<PathBuf> = roots.iter().filter_map(|r| r.canonicalize().ok()).collect();
    let mut n = 0;
    for (id, p) in rows {
        let under = canon_roots.iter().any(|r| Path::new(&p).starts_with(r));
        if (under && !found.contains(&p)) || !Path::new(&p).exists() {
            c.execute("UPDATE projects SET missing=1, updated_at=?2 WHERE id=?1", rusqlite::params![id, now_ms()])?;
            n += 1;
        }
    }
    Ok(n)
}

// ---------------------------------------------------------------- categories

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Category { pub id: i64, pub name: String, pub color: String, pub count: i64 }

pub fn categories(db: &Db) -> Result<Vec<Category>> {
    db.read(|c| {
        let mut st = c.prepare("SELECT c.id,c.name,c.color,(SELECT COUNT(*) FROM projects p WHERE p.category_id=c.id AND p.missing=0) FROM categories c ORDER BY c.name")?;
        let v = st.query_map([], |r| Ok(Category { id: r.get(0)?, name: r.get(1)?, color: r.get(2)?, count: r.get(3)? }))?.collect::<rusqlite::Result<_>>()?;
        Ok(v)
    })
}

pub fn create_category(db: &Db, name: &str, color: &str) -> Result<i64> {
    let name = name.trim();
    if name.is_empty() || name.len() > 64 { return Err(Error::invalid("category name must be 1..64 chars")); }
    if !regex::Regex::new(r"^#[0-9a-fA-F]{6}$").unwrap().is_match(color) { return Err(Error::invalid("color must be #rrggbb")); }
    db.with(|c| {
        c.execute("INSERT INTO categories(name,color) VALUES (?1,?2)", rusqlite::params![name, color])
            .map_err(|e| if e.to_string().contains("UNIQUE") { Error::Conflict(format!("category {name:?} exists")) } else { e.into() })?;
        Ok(c.last_insert_rowid())
    })
}

pub fn delete_category(db: &Db, id: i64) -> Result<()> {
    db.with(|c| { if c.execute("DELETE FROM categories WHERE id=?1", [id])? == 0 { return Err(Error::not_found("category")); } Ok(()) })
}

pub fn set_category(db: &Db, project: i64, category: Option<i64>) -> Result<()> {
    db.with(|c| {
        let tx = c.transaction()?;
        if let Some(cid) = category {
            let ok: bool = tx.query_row("SELECT EXISTS(SELECT 1 FROM categories WHERE id=?1)", [cid], |r| r.get(0))?;
            if !ok { return Err(Error::not_found("category")); }
        }
        if tx.execute("UPDATE projects SET category_id=?2 WHERE id=?1", rusqlite::params![project, category])? == 0 { return Err(Error::not_found("project")); }
        tx.commit()?;
        Ok(())
    })
}

pub fn set_pinned(db: &Db, project: i64, pinned: bool) -> Result<()> {
    db.with(|c| { if c.execute("UPDATE projects SET pinned=?2 WHERE id=?1", rusqlite::params![project, pinned as i64])? == 0 { return Err(Error::not_found("project")); } Ok(()) })
}
