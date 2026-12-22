# FORGE

**A local-first developer operations platform.** FORGE discovers the projects on your machine,
shows their real git and health state, runs their tasks safely, automates workflows with
event/schedule triggers, monitors system resources with anomaly detection, and runs plugins in an
OS sandbox — all offline, in one ~11 MB Rust binary with a native desktop window.

- **Core:** Rust · tokio · SQLite (WAL) · versioned TOML config
- **Interface:** native window (WebKitGTK via tao/wry) or any browser on `127.0.0.1`; keyboard-first, dark/light,
  dependency-free typed ES modules with an in-house design system, SVG charts and a visual workflow editor
- **Isolation:** plugins are separate processes in a bubblewrap sandbox with explicit, audited permissions

Docs: [Architecture & engineering challenges](docs/ARCHITECTURE.md) · [Frontend & design system](docs/FRONTEND.md) · [Test & benchmark results](docs/TEST_RESULTS.md)

![FORGE overview](docs/screenshots/overview.png)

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
| **E. Command center** | Unified dashboard | ✅ | health, attention list, live metrics, active processes, recent projects/runs, plugins, alerts; charts drill into System and Executions |
| | Integrated task execution | ✅ | discovered tasks + ad-hoc argv commands, live output, cancel |
| | Git status & remote operations | ✅ | working tree, commits, branches; fetch / pull --ff-only / push / init from the Git tab (hardened, audited exec) |
| | Workspace configuration | ✅ | Settings view (all config sections, backups/restore) |
| | Search across projects | ✅ | metadata, file names, contents; regex; .gitignore-aware |
| | Customizable shortcuts | ✅ | `ui.shortcuts` (chords + sequences), editable in Settings |
| **Automation Studio** | Visual workflow canvas | ✅ | draggable nodes, drag-to-connect, drop from library, pan/zoom, conditional skip branches, per-node validation |
| | Execution history, logs, retry/resume | ✅ | step timeline with attempts and live logs; resume from checkpoint |
| | Automation analytics | ✅ | runs per day by outcome, duration trend, most executed, failure frequency, recurring errors |
| **UX** | Design system | ✅ | tokens + components with full state model — [docs/FRONTEND.md](docs/FRONTEND.md) |
| | Keyboard-first, command palette | ✅ | `Ctrl/⌘+K`, `Ctrl/⌘+P`, `Ctrl/⌘+,`, `Ctrl/⌘+Shift+N`, `g p`, editable bindings |
| | Notification center, workspace selector | ✅ | unread count, filters; workspace = configured root |
| | Dark & light themes, density | ✅ | dark-first; contrast checked against WCAG AA |
| | Responsive | ✅ | sidebar collapses < 900 px; e2e checks no horizontal overflow |
| | Real state only, useful empty states | ✅ | no demo data anywhere; loading / empty / error+retry everywhere |

## Using FORGE

**Keyboard** (defaults; change in Settings → Keyboard shortcuts): `Ctrl/⌘+K` command palette (navigate,
open projects, run tasks, run workflows, plugin commands, settings) · `Ctrl/⌘+P` search projects ·
`Ctrl/⌘+,` settings · `Ctrl/⌘+Shift+N` add workspace · `Ctrl/⌘+B` sidebar · `Ctrl/⌘+Shift+L` theme ·
`Ctrl/⌘+Shift+R` rescan · `g d`/`g p`/`g c`/`g a`/`g s`/`g x` go to Overview/Projects/Command Center/
Automations/System/Plugins · `/` code search · `j`/`k`/`↵` lists · `?` shortcut reference.

**Building workflows**: Automation Studio → *New workflow* (or a template). Drag steps from the library,
connect nodes by dragging from a node's right port, configure them in the inspector, `Ctrl/⌘+S` to save.
The JSON tab shows the exact definition, for example:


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
make test            # Rust unit/integration/security/concurrency/crash-recovery/API tests + UI unit tests
make test-nosandbox  # the "no bubblewrap" refusal path
make lint            # clippy -D warnings + frontend type-check (TypeScript via npx, dev-only)
make e2e             # 58 browser checks: real daemon + headless Chromium (set CHROME=… if not auto-found)
make bench           # benchmarks (release)
```

Highlights (full list and numbers in [docs/TEST_RESULTS.md](docs/TEST_RESULTS.md)):
crash tests use **real `SIGKILL`**; the plugin isolation test plants a canary in the real home directory;
the git test first proves plain `git status` executes a hostile repo's `core.fsmonitor` payload, then proves FORGE does not.
No core feature is mocked — tests run real SQLite, processes, git, and bubblewrap.

Selected measurements (4-CPU laptop, release build): workflow trigger→completion p50 2.4 ms; validated command
spawn p50 1.1 ms; 200-project / 12 400-file scan 73–250 ms; durable event persistence ≈111k events/s (`synchronous=FULL`);
monitor sample p50 0.58 ms; API with 16 concurrent clients p50 20.6 ms idle / 25.4 ms during continuous rescans.

## Screenshots

Generated by the e2e suite from its synthetic test workspace.

| | |
|---|---|
| ![Projects](docs/screenshots/projects.png) | ![Automation Studio](docs/screenshots/studio-branch.png) |
| ![System](docs/screenshots/system.png) | ![Automation analytics](docs/screenshots/automation-analytics.png) |
| ![Command Center](docs/screenshots/command-center.png) | ![Project insights](docs/screenshots/project-insights.png) |
| ![Light theme](docs/screenshots/projects-light.png) | ![Narrow window](docs/screenshots/narrow-projects.png) |

## Repository layout

```
crates/forge-core      engine: db, events, config, exec, workspace, search, monitor, automation, plugins
crates/forge-server    axum REST + WebSocket adapter, security middleware, embedded UI (ui/, see docs/FRONTEND.md)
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
- **Git** from the UI covers status, fetch, fast-forward pull, push and init. There is no staging,
  commit, branch switching or merge UI (no backend API for them); any git command can still be run
  as an ad-hoc command or workflow step. FORGE cannot answer credential prompts: pushes and fetches rely
  on your SSH agent or credential helper; without one the command fails or is stopped at the
  command timeout.
- **Processes** are observed, not controlled: the core has no endpoint to signal or kill a process,
  so the UI offers none.
- **Automation Studio layout** is left-to-right only; long workflows are fitted by zooming out
  (down to 35 %) rather than wrapping.
- **Durable events** can be skipped under extreme bursts (> 65 536 queued); the count is surfaced as
  `events_dropped` in `/api/status`. Broadcast subscribers that lag are told how many events they missed.
- **Workflow editor** has no minimap, multi-select or copy/paste; workflows are sequential (conditional
  steps are skipped, not branched in parallel) because that is what the engine executes.
- **Monitoring** covers CPU/memory/swap/disk/network/processes; no GPU or temperature sensors.
  The full process-table scan costs ~70–160 ms on a machine with ~1.5k processes (every 10 s while
  the UI is open, every 30 s otherwise).
- **Desktop verification:** the UI is tested end-to-end in headless Chromium; in WebKitGTK (the
  desktop engine) it was verified by launching the app and by an in-engine DOM probe, not by image capture.
- **Packaging:** no .deb/AppImage/auto-update yet; build from source.
