//! `forge` — headless daemon + CLI.

use std::path::PathBuf;
use clap::{Parser, Subcommand};
use forge_core::{paths::AppPaths, workspace, Core, StartOptions};
use tracing_subscriber::{fmt, prelude::*, EnvFilter};

#[derive(Parser)]
#[command(name = "forge", version, about = "FORGE — local-first developer operations platform")]
struct Cli {
    /// Data directory (default: $FORGE_HOME or ~/.local/share/forge)
    #[arg(long, global = true)]
    home: Option<PathBuf>,
    #[command(subcommand)]
    cmd: Option<Cmd>,
}

#[derive(Subcommand)]
enum Cmd {
    /// Run the FORGE daemon and serve the UI on 127.0.0.1
    Serve {
        #[arg(long, default_value_t = 0)]
        port: u16,
        /// Open the UI in the default browser
        #[arg(long)]
        open: bool,
    },
    /// Scan workspace roots once and print discovered projects
    Scan,
    /// List known projects
    Projects,
    /// Add a workspace root to the configuration
    AddRoot { path: PathBuf },
    /// Install a plugin from a directory (it starts disabled)
    PluginInstall { path: PathBuf },
    /// Check the environment and data integrity
    Doctor,
}

fn init_logging(paths: &AppPaths, verbose_stderr: bool) {
    let _ = paths.ensure();
    let file = std::fs::OpenOptions::new().create(true).append(true).open(paths.logs.join("forge.log")).ok();
    let filter = || EnvFilter::try_from_env("FORGE_LOG").unwrap_or_else(|_| EnvFilter::new("info"));
    let stderr_layer = fmt::layer().with_writer(std::io::stderr).with_target(false).with_filter(if verbose_stderr { filter() } else { EnvFilter::new("warn") });
    let file_layer = file.map(|f| fmt::layer().json().with_writer(std::sync::Mutex::new(f)).with_filter(filter()));
    tracing_subscriber::registry().with(stderr_layer).with(file_layer).init();
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let cli = Cli::parse();
    let paths = cli.home.clone().map(AppPaths::at).unwrap_or_else(AppPaths::default_location);
    let cmd = cli.cmd.unwrap_or(Cmd::Serve { port: 0, open: false });
    init_logging(&paths, matches!(cmd, Cmd::Serve { .. }));
    let oneshot = StartOptions { monitor: false, background: false, auto_scan: false, plugins: false };
    match cmd {
        Cmd::Serve { port, open } => {
            let core = Core::start(paths, StartOptions::default()).await?;
            let h = forge_server::serve(core.clone(), port).await?;
            for r in core.recovery_log.lock().unwrap().iter() { eprintln!("recovery: {r}"); }
            println!("FORGE {} running at {}", env!("CARGO_PKG_VERSION"), h.url);
            println!("Open (authenticated): {}", h.auth_url);
            println!("Data directory: {}", core.paths.root.display());
            if open { let _ = std::process::Command::new("xdg-open").arg(&h.auth_url).spawn(); }
            tokio::signal::ctrl_c().await?;
            core.shutdown().await;
            tokio::time::sleep(std::time::Duration::from_millis(300)).await;
        }
        Cmd::Scan => {
            let core = Core::start(paths, oneshot).await?;
            let r = core.scan().await?;
            println!("Scanned {:?} in {} ms: {} projects ({} new, {} missing)", r.roots, r.duration_ms, r.found, r.new, r.missing);
            print_projects(&workspace::list(&core.db)?);
            core.shutdown().await;
        }
        Cmd::Projects => {
            let core = Core::start(paths, oneshot).await?;
            print_projects(&workspace::list(&core.db)?);
        }
        Cmd::AddRoot { path } => {
            let core = Core::start(paths, oneshot).await?;
            let p = path.canonicalize()?;
            core.config.update(|c| if !c.workspace.roots.contains(&p) { c.workspace.roots.push(p.clone()) })?;
            println!("Added workspace root {}", p.display());
        }
        Cmd::PluginInstall { path } => {
            let core = Core::start(paths, oneshot).await?;
            let info = core.plugins.install_from_dir(&path).await?;
            let perms: Vec<String> = info.manifest.permissions.iter().filter_map(|p| serde_json::to_value(p).ok()?.as_str().map(String::from)).collect();
            println!("Installed {} {} (disabled). Requested permissions: {}", info.name, info.version, if perms.is_empty() { "none".into() } else { perms.join(", ") });
            println!("Enable it from the Plugins view after reviewing its permissions.");
        }
        Cmd::Doctor => {
            let core = Core::start(paths, oneshot).await?;
            let ok = |b: bool| if b { "ok  " } else { "FAIL" };
            println!("FORGE {} doctor", env!("CARGO_PKG_VERSION"));
            println!("[{}] data dir      {}", ok(true), core.paths.root.display());
            let ic = core.db.integrity_check()?;
            println!("[{}] database      schema v{}, integrity: {ic}", ok(ic == "ok"), core.db.schema_version()?);
            let rep = core.config.report.read().unwrap().clone();
            println!("[{}] config        source={} problems={:?}", ok(rep.problems.is_empty()), rep.source, rep.problems);
            println!("[{}] git           {:?}", ok(forge_core::exec::which("git").is_some()), forge_core::exec::which("git"));
            let bw = forge_core::plugins::bubblewrap_available();
            println!("[{}] sandbox       bubblewrap {}", ok(bw), if bw { "available: plugins run isolated" } else { "UNAVAILABLE: plugins will be blocked (plugins.require_sandbox)" });
            let roots = core.config.get().workspace.roots;
            println!("[{}] roots         {:?}", ok(!roots.is_empty()), roots);
            for r in core.recovery_log.lock().unwrap().iter() { println!("[info] recovery     {r}"); }
        }
    }
    Ok(())
}

fn print_projects(ps: &[workspace::Project]) {
    println!("{:<4} {:<28} {:<12} {:<6} {:<20} PATH", "ID", "NAME", "LANG", "HEALTH", "GIT");
    for p in ps.iter().filter(|p| !p.missing) {
        let lang = p.languages.first().map(|l| l.name.as_str()).unwrap_or("-");
        let git = p.git.as_ref().map(|g| format!("{} {}", g.branch.clone().unwrap_or_default(), if g.modified + g.untracked + g.staged > 0 { "*" } else { "" })).unwrap_or_else(|| "-".into());
        println!("{:<4} {:<28} {:<12} {:<6} {:<20} {}", p.id, truncate(&p.name, 28), lang, p.health, truncate(&git, 20), p.path);
    }
}
fn truncate(s: &str, n: usize) -> String { if s.chars().count() <= n { s.into() } else { s.chars().take(n - 1).collect::<String>() + "…" } }
