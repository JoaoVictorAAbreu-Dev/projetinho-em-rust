# FORGE

**A local-first developer operations platform.** FORGE discovers the projects on your machine,
shows their real git and health state, runs their tasks safely, automates workflows with
event/schedule triggers, monitors system resources with anomaly detection, and runs plugins in an
OS sandbox — all offline, in one ~11 MB Rust binary with a native desktop window.

- **Core:** Rust · tokio · SQLite (WAL) · versioned TOML config
- **Interface:** native window (WebKitGTK via tao/wry) or any browser on `127.0.0.1`; keyboard-first, dark/light
- **Isolation:** plugins are separate processes in a bubblewrap sandbox with explicit, audited permissions

Docs: [Architecture & engineering challenges](docs/ARCHITECTURE.md) · [Test & benchmark results](docs/TEST_RESULTS.md)

---

## Quick start

### 1. Prerequisites (Debian/Ubuntu)

```bash
sudo apt install build-essential pkg-config git python3 bubblewrap \
                 libwebkit2gtk-4.1-dev libsoup-3.0-dev     # last two only for the desktop app
curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh   # Rust; the exact version is pinned in rust-toolchain.toml
```

`bubblewrap` is needed to run plugins (FORGE refuses to run them unsandboxed by default).
`python3` is only needed for the bundled example plugins.

### 2. Build

```bash
make release        # = cargo build --workspace --release --locked
```

Produces `target/release/forge` (daemon + CLI) and `target/release/forge-desktop` (native app).
Builds are reproducible: toolchain pinned (`rust-toolchain.toml`), dependencies locked (`Cargo.lock`, `--locked`),
SQLite bundled, UI embedded in the binary (no npm, no network at runtime).

### 3. Run

```bash
./target/release/forge-desktop          # native window
# or headless + browser:
./target/release/forge serve --open     # prints an authenticated http://127.0.0.1:<port>/auth?token=… URL
```

On first start FORGE uses existing `~/Projects`, `~/Projetos`, `~/dev`, `~/code`, `~/src`, `~/workspace`,
`~/development` as workspace roots. Add others in **Settings → Workspace** or:

```bash
./target/release/forge add-root ~/some/folder
./target/release/forge scan             # one-shot scan with a table of results
./target/release/forge doctor           # environment + data integrity check
```

Data lives in `$FORGE_HOME` (default `~/.local/share/forge`, mode 0700): `forge.db`, `config.toml`,
`config-backups/`, `plugins/`, `logs/forge.log` (structured JSON logs).

### 4. Try the example plugins

```bash
./target/release/forge plugin-install plugins/todo-scanner   # installs disabled
./target/release/forge plugin-install plugins/event-stats
```

Then **Plugins → todo-scanner → Review & enable**, grant permissions, and run *Scan projects for TODO markers*.
(Stop a running daemon first or install from the UI: **Plugins → Install from folder**.)

---

## Feature matrix

✅ implemented and verified by automated tests or measured · ◐ implemented with a documented limitation

| Area | Capability | Status | Where / evidence |
|---|---|---|---|
| **Architecture** | Modular core engine | ✅ | `crates/forge-core` (10 modules, `Core` composition root) |
| | Event-driven communication | ✅ | `events.rs`; causation chains; WebSocket stream to UI |
| | Plugin architecture | ✅ | `plugins.rs`, JSON-RPC over stdio, API 1.1.0 |
| | Persistent local database + migrations | ✅ | `db.rs`, `migrations/*.sql`, checksummed, forward-only — `recovery.rs` |
| | Background tasks | ✅ | scans, task runs, workflow runs, monitor thread, plugin supervisors |
| | Configurable automation engine | ✅ | `automation.rs` — 13 tests |
| | System resource monitoring | ✅ | `monitor.rs` |
| | Command execution layer | ✅ | `exec.rs` — 7 security tests |
| | Project & workspace manager | ✅ | `workspace.rs` — 4 tests |
| | Versioned configuration | ✅ | `config.rs` — v1→v2 migration, backups, recovery |
| **A. Workspace** | Discover projects (incl. bare-repo worktrees, symlink-safe) | ✅ | `workspace.rs::discover` |
| | Detect languages & frameworks | ✅ | 27 languages; React/Next/Vite/Django/Axum/… |
| | Git repositories (branch, ahead/behind, changes, commits, branches) | ✅ | hardened git CLI |
| | Project health & metadata | ✅ | 0–100 score with explanations |
| | Recent activity | ✅ | max(last commit, newest file) |
| | Custom categories | ✅ | create/assign/delete, colors |
| **B. Automation** | Event-triggered workflows | ✅ | glob patterns on event kinds |
| | Scheduled (interval, cron) & conditional | ✅ | conditions + per-step `when` |
| | Chained operations with output passing | ✅ | `{{steps.X.output}}` templates (argv-safe) |
| | Failures & retries | ✅ | exponential backoff; deterministic errors not retried |
| | Execution history | ✅ | per-attempt step records, definition snapshots |
| | Cancellation & recovery | ✅ | cancel; checkpoint resume after SIGKILL (tested) |
| **C. System** | CPU, RAM, disk, network | ✅ | live (2 s) + history (raw 48 h, 1-min rollups 30 d) |
| | Abnormal consumption detection | ✅ | thresholds + EWMA baseline, sustained, hysteresis |
| | Expensive background processes | ✅ | top processes + sustained per-process CPU anomalies |
| | Historical metrics | ✅ | 15m / 1h / 6h / 24h / 7d |
| | Actionable diagnostics | ✅ | memory pressure, swap, full disks (+ stale build dirs), load, zombies, unpushed work, FORGE overhead |
| **D. Plugins** | Stable interface | ✅ | documented protocol + Python SDK (`plugins/sdk`) |
| | Discovery & installation | ✅ | install from folder (validated, hashed, copied); auto-discovery of dropped-in folders |
| | Permission-based capabilities | ✅ | 7 permissions, user grants a subset, denials audited |
| | Isolation of untrusted plugins | ✅ (Linux) | bubblewrap — `malicious_plugin_is_contained` |
| | Crash containment | ✅ | restart with backoff, quarantine after repeated crashes |
| | Version compatibility | ✅ | semver `forge_api` requirement |
| **E. Command center** | Unified dashboard | ✅ | health, activity, attention list, live metrics, events |
| | Integrated task execution | ✅ | discovered tasks + ad-hoc argv commands, live output, cancel |
| | Git status visualization | ✅ | working tree, commits, branches |
| | Workspace configuration | ✅ | Settings view (all config sections, backups/restore) |
| | Search across projects | ✅ | metadata, file names, contents; regex; .gitignore-aware |
| | Customizable shortcuts | ✅ | `ui.shortcuts` (chords + sequences), editable in Settings |
| **UX** | Keyboard-first, command palette | ✅ | `Ctrl/⌘+K`, `g p`, `/`, `j/k/↵`, `Esc`, `?` |
| | Dark & light themes | ✅ | system / dark / light |
| | Responsive | ✅ | sidebar collapses < 860 px |
| | Real state only, useful empty states | ✅ | no demo data anywhere |

## Using FORGE

**Keyboard** (defaults; change in Settings): `Ctrl/⌘+K` command palette (navigate, open projects, run tasks,
run workflows, plugin commands) · `g d` dashboard · `g p` projects · `/` search · `g a` automations ·
`g l` tasks & activity · `g s` system · `g x` plugins · `g ,` settings · `Ctrl/⌘+Shift+L` theme ·
`Ctrl/⌘+Shift+R` rescan · `j`/`k`/`↵` lists · `Esc` back · `?` help.

**A workflow** (Automations → New workflow; templates included):

```json
{
  "name": "Notify on failed tasks",
  "trigger": { "type": "event", "pattern": "task.finished" },
  "conditions": [{ "path": "event.payload.status", "op": "ne", "value": "succeeded" }],
  "steps": [
    { "name": "alert", "action": { "type": "notify", "title": "Task {{event.payload.status}}", "message": "{{event.payload.label}}" } }
  ]
}
```

Triggers: `manual`, `interval {every_secs}`, `cron {expr}` (5 or 6 fields), `event {pattern}`.
Actions: `exec`, `project_task`, `notify`, `emit`, `delay`, `plugin`, `scan`, `fail`.
Step options: `retry {max_attempts, backoff_ms, multiplier}`, `timeout_secs`, `continue_on_error`, `idempotent`, `when`.
Workflow options: `concurrency {max, on_busy: skip|queue}`, `timeout_secs`, `on_interrupt: fail|resume`.

**A plugin** is a folder with `forge-plugin.toml` + code (any language). Minimal Python example using the SDK:

```toml
name = "hello"
version = "1.0.0"
forge_api = "^1.0"
entry = ["python3", "main.py"]
permissions = ["notify"]

[[commands]]
id = "greet"
title = "Say hello"
```

```python
from forge_plugin import Plugin   # copy plugins/sdk/forge_plugin.py next to main.py
p = Plugin()

@p.command("greet")
def greet(params):
    p.call("notify", {"title": "Hello", "message": "from a sandboxed plugin"})
    return {"ok": True}

p.run()
```

## Testing

```bash
make test            # 61 tests: unit, integration, security, concurrency, crash-recovery, API
make test-nosandbox  # the "no bubblewrap" refusal path
make lint            # clippy -D warnings + JS syntax check
make bench           # benchmarks (release)
```

Highlights (full list and numbers in [docs/TEST_RESULTS.md](docs/TEST_RESULTS.md)):
crash tests use **real `SIGKILL`**; the plugin isolation test plants a canary in the real home directory;
the git test first proves plain `git status` executes a hostile repo's `core.fsmonitor` payload, then proves FORGE does not.
No core feature is mocked — tests run real SQLite, processes, git, and bubblewrap.

Selected measurements (4-CPU laptop, release build): workflow trigger→completion p50 2.4 ms; validated command
spawn p50 1.1 ms; 200-project / 12 400-file scan 73–250 ms; durable event persistence ≈111k events/s (`synchronous=FULL`);
monitor sample p50 0.58 ms; API with 16 concurrent clients p50 20.6 ms idle / 25.4 ms during continuous rescans.

## Repository layout

```
crates/forge-core      engine: db, events, config, exec, workspace, search, monitor, automation, plugins
crates/forge-server    axum REST + WebSocket adapter, security middleware, embedded UI (ui/)
crates/forge           CLI + headless daemon
crates/forge-desktop   native window (tao + wry/WebKitGTK)
plugins/               SDK + example plugins (todo-scanner, event-stats)
docs/                  ARCHITECTURE.md, TEST_RESULTS.md
```

## Known limitations

Stated plainly — these are not hidden:

- **Platform: Linux only as delivered.** The core uses POSIX process groups, `flock`, `/proc` and
  `std::os::unix` APIs; the plugin sandbox is bubblewrap (Linux user namespaces). macOS would need
  modest porting and a different sandbox; Windows is not supported. Without bubblewrap, plugins are
  refused unless you set `plugins.require_sandbox = false` (then only rlimits + permission checks apply).
- **Sandbox strength** is that of bubblewrap with its default seccomp behaviour (no custom syscall
  filter). It isolates filesystem, network, PIDs and IPC; it does not defend against kernel exploits.
  `RLIMIT_AS` (default 512 MB) can break runtimes that reserve large virtual memory (JVM, some Node
  builds) — raise `plugins.memory_limit_mb` for those.
- **Same-user threat model.** The API token protects against other users, other machines and web
  pages; malware already running as *your* user can read the token file, like any other local secret.
- **Idempotence is declared, not verified.** Auto-resume after a crash trusts the step's `idempotent`
  flag; non-idempotent steps always wait for a human.
- **Schedules** have ±0.5 s resolution and are not back-filled for time FORGE was not running.
- **Search** is a bounded linear scan (5 s deadline, 1 MB files), not an index.
- **Git** is visualization + read-only commands from the UI; there is no commit/push UI. Any git
  command can still be run as an ad-hoc command or workflow step.
- **Durable events** can be skipped under extreme bursts (> 65 536 queued); the count is surfaced as
  `events_dropped` in `/api/status`. Broadcast subscribers that lag are told how many events they missed.
- **Workflow editor** is a validated JSON editor with templates, not a visual builder.
- **Monitoring** covers CPU/memory/swap/disk/network/processes; no GPU or temperature sensors.
  The full process-table scan costs ~70–160 ms on a machine with ~1.5k processes (every 10 s while
  the UI is open, every 30 s otherwise).
- **Desktop verification:** the UI was screenshot-tested in headless Chromium; in WebKitGTK (the
  desktop engine) it was verified by launching the app and by an in-engine DOM probe, not by image capture.
- **Packaging:** no .deb/AppImage/auto-update yet; build from source.
