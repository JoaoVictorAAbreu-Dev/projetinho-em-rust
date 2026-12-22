# FORGE — Architecture

FORGE is a local-first developer operations platform: a Rust core engine, a local
HTTP/WebSocket adapter, an embedded web UI, and a native desktop shell.

```
 ┌──────────────── forge-desktop (tao + wry / WebKitGTK) ───────────────┐
 │  native window, navigation locked to the local origin                │
 └───────────────────────────────┬──────────────────────────────────────┘
                                 │ http://127.0.0.1:<random port>  (token + Host + Origin checks)
 ┌──────────────── forge-server (axum) ─────────────────────────────────┐
 │  REST /api/*   WebSocket /ws (event stream)   embedded UI (vanilla JS)│
 └───────────────────────────────┬──────────────────────────────────────┘
                                 │ Arc<Core>
 ┌──────────────── forge-core ──────────────────────────────────────────┐
 │                                                                      │
 │  Workspace ─┐  Monitor ─┐  Automation ─┐  Plugins ─┐  Task runner ─┐  │
 │             └───────────┴──── EventBus (broadcast + batched persistence)
 │                                                                      │
 │  Exec layer (argv-only, allowlist, confinement, process groups)      │
 │  Db (SQLite WAL, migrations)          ConfigStore (versioned TOML)   │
 └──────────────────────────────────────────────────────────────────────┘
          │                                        │
     forge.db (0600)                      plugin processes ── bubblewrap sandbox
```

The `forge` binary is a headless daemon + CLI over the same core.

## 1. Technology choices

| Concern | Choice | Why |
|---|---|---|
| Core language | **Rust (edition 2024)** | Memory safety without GC pauses for a long-running daemon; real threads + async; `Send`/`Sync` make data races compile errors; single static binary. |
| Async runtime | **tokio** | Mature multi-threaded scheduler, process management, timers, cancellation (`tokio-util`). |
| Storage | **SQLite (rusqlite, bundled)** in WAL mode | Embedded, zero-ops, transactional DDL (atomic migrations), crash-safe journal. Bundled → identical SQLite on every machine. |
| Config | **TOML** | Human-editable, comments, good serde support. |
| HTTP/WS | **axum** | Thin, typed extractors, tower middleware for the security layer. |
| UI | **Vanilla ES modules, no build step** | Fully offline, nothing to `npm install`, reproducible: the UI is `include_str!`'d into the binary. A strict CSP is possible because there is no inline script. |
| Desktop shell | **tao + wry** (the libraries under Tauri) | Native WebKitGTK window without Tauri's CLI/bundler toolchain; ~100 lines. |
| Plugin isolation | **Separate processes + bubblewrap** | Process isolation gives crash containment for free; bubblewrap (unprivileged user namespaces) gives filesystem/network/PID isolation. WASM was considered (see trade-offs). |
| System metrics | **sysinfo** | Cross-platform; lets us refresh only the subsystems we need. |

## 2. Module responsibilities

| Module (`crates/forge-core/src`) | Responsibility |
|---|---|
| `lib.rs` (`Core`) | Composition root. Starts modules in order, runs crash recovery *before* accepting work, implements `ActionHost` for the engine, single-flight scans, task runs, graceful shutdown, single-instance lock. |
| `db.rs` | One serialized **writer** connection (`with` / `call`) plus a pool of read-only WAL connections (`read`); checksummed forward-only migrations; audit log. |
| `events.rs` | `Event` (kind, payload, source, causation `chain`, `depth`), broadcast fan-out, batched durable persistence with retention. |
| `config.rs` | Versioned config, step-wise migrations, validation, atomic writes, rotating backups, corruption recovery. |
| `exec.rs` | The only way FORGE runs user-level commands. Validation + execution + containment. |
| `workspace.rs` | Discovery, language/framework/task detection, hardened git, health scoring, categories. |
| `search.rs` | Bounded, cancellable cross-project search. |
| `monitor.rs` | Sampling thread, adaptive cadence, anomaly detection (thresholds + EWMA), rollups, diagnostics. |
| `automation.rs` | Workflow model, validation, templating, admission control (loop guards), execution with retries/timeouts/cancellation, checkpoints, recovery, scheduler. |
| `plugins.rs` | Manifest/compat, install (hash, copy), sandbox command, JSON-RPC supervisor, permission-gated host API, crash/restart/quarantine. |

## 3. Data model (SQLite, schema v4)

`migrations/0001_init.sql`, `0002_audit_kv.sql`, `0003_disk_io.sql` (disk read/write throughput in raw and 1-minute metrics), `0004_ui_state.sql` (interface state that survives restarts):

- `projects` — path (unique), detected metadata as JSON columns, git snapshot, health, *user-owned* fields (`category_id`, `pinned`) that scans never overwrite, `missing` flag.
- `categories` — `ON DELETE SET NULL` from projects.
- `workflows` — definition JSON + monotonically increasing `version`.
- `workflow_runs` — **snapshot of the definition** (history stays truthful after edits), `status` (CHECK constraint), `current_step` checkpoint, `resumed_from`.
- `step_runs` — one row per *attempt* (`UNIQUE(run_id, step_index, attempt)`), output (capped 64 KB), error.
- `events` — durable events (retention 20 000).
- `metrics` (raw, ~every 10 s) and `metrics_1m` (rollups), `anomalies`.
- `plugins` — manifest, content hash, granted permissions, status, crash count. `plugin_kv` — per-plugin storage (quota 1000 keys).
- `ui_state` — key → JSON (last screen, selected workspace); keys validated, values ≤ 4 KiB.
- `task_runs`, `audit_log`, `schema_migrations` (version, name, sha256).

## 4. Event contracts

Every event: `{id, kind, payload, source: system|user|workflow{workflow_id,run_id}|plugin{name}, ts, depth, chain[], parent_id}`.

| Kind | Payload | Durable |
|---|---|---|
| `core.started` | `{version}` | ✓ |
| `workspace.scan.started` / `.completed` | roots / ScanReport | ✓ |
| `project.discovered` / `project.updated` | `{project_id, name, path}` | ✓ |
| `task.started` / `task.finished` | `{run_id, project_id, label, status, exit_code}` | ✓ |
| `task.output`, `automation.step.output` | `{run_id, line}` | ephemeral |
| `automation.run.started` / `.finished` | `{run_id, workflow_id, status, error}` | ✓ (child of trigger event) |
| `automation.run.recovered` | `{run_id, action, message}` | ✓ |
| `automation.guard.{cycle,depth,rate}` | `{workflow_id, message}` | **ephemeral, never triggers workflows** |
| `system.anomaly` / `.resolved` | `{kind, severity, message, data}` | ✓ |
| `metrics.sample` | Sample (only while a UI is watching) | ephemeral |
| `plugin.{installed,started,crashed,quarantined}` | `{name, ...}` | ✓ |
| `plugin.<name>.<kind>` | plugin-defined (namespaced) | ✓ |
| `notification` | `{title, message, level}` | ✓ |

Workflows match kinds with globs (`project.*`, `a.**`, `*`). Plugins receive only kinds they
declared in `subscribes` (and never their own events).

## 5. Plugin protocol (API 1.1.0)

Newline-delimited JSON-RPC 2.0 over stdio; max line 1 MB (longer = protocol violation → killed).

Host → plugin: `initialize {api_version, plugin, granted}` (must answer within the request
timeout), `command {command, params}`, notification `event {kind, payload, ts}`.

Plugin → host (each permission-gated, denials audited, 100 calls/s/plugin):

| Method | Permission | Notes |
|---|---|---|
| `projects.list` | `projects:read` | minimized fields: id, name, path, languages, frameworks, branch |
| `notify` | `notify` | title ≤ 200, message ≤ 2000 chars |
| `events.emit` | `events:emit` | kind forced to `plugin.<name>.<kind>`, payload ≤ 64 KB |
| `storage.get/set/delete` | `storage` | own namespace only, 1000 keys, 256 KB values |
| `log` | — | to the plugin's log ring |

Filesystem/network capabilities are enforced by the sandbox mounts, not by trust:
`fs:projects` adds read-only binds of workspace roots; `net` shares the network namespace.

## 6. Engineering challenges — how each is solved and proven

| # | Challenge | Mechanism | Proof (test) |
|---|---|---|---|
| 1 | Concurrent operations corrupting state | Single serialized writer connection (reads use a separate read-only pool); multi-statement changes in transactions; existence checks inside the same transaction; run state machine enforced via conditional `UPDATE … WHERE status=?`; per-workflow semaphores; single-flight scan lock; single-instance `flock`. | `concurrency.rs`: 32 threads × 100 mutations racing deletions + 8 concurrent scans → integrity ok, 0 dangling FKs, no duplicates; 10 concurrent triggers with `max=1` never overlap; 40 cancel-vs-complete races never produce illegal states. `recovery.rs::second_instance…` |
| 2 | DB consistency after unexpected termination | WAL + `synchronous=FULL`; every logical change is one transaction; migrations transactional. | `recovery.rs::sigkill_during_writes…`: 5 rounds of real `SIGKILL` mid-write → `integrity_check = ok` and row count always a multiple of the batch size (no torn transaction). |
| 3 | Isolating plugins from user data | Separate process in bubblewrap: new mount/PID/net/IPC namespaces, home & FORGE data dir not mounted, plugin dir read-only, `--cap-drop ALL`, `--clearenv`; rlimits (AS, CPU, NOFILE, core); permission-gated host API; content hashing; refuses to run unsandboxed by default. | `plugins.rs::malicious_plugin_is_contained`: canary in real `$HOME`, `forge.db`, config, `~/.ssh`, `/etc/shadow` → all `FileNotFoundError`; network blocked; 4 ungranted API calls denied + audited; cannot modify its own code. |
| 4 | Automation loops | Causation chain cycle check, max depth, per-workflow rate limit (automatic triggers), guard notices are ephemeral & in a reserved namespace, plugins never receive their own events. | `automation.rs`: A↔B mutual recursion → exactly 1 run each; `*`-pattern self-feeding workflow terminates; 6-hop chain stops at depth 3; 50-event storm → 5 runs. |
| 5 | Partially completed workflows | Per-attempt step records; checkpoint advanced in the same transaction as step success; startup recovery marks `interrupted`; auto-resume only if `on_interrupt=resume` **and** the in-flight step is `idempotent`; manual resume restores prior outputs; resumption is a new linked run. | `recovery.rs::sigkill_mid_workflow_auto_resumes_idempotent_step` (completed step not re-executed), `…non_idempotent_requires_review`; `automation.rs::manual_resume…`. |
| 6 | Monitoring overhead | Selective refresh; process table on a slower cadence without tasks/cmdline/env; adaptive interval (2 s watched / 10 s idle); persistence every 10 s + 1-min rollups + retention; self-CPU recorded and surfaced. | Benchmarks (`cargo bench -p forge-core`) report per-sample cost and FORGE's own CPU; visible live in the System view. |
| 7 | Incompatible plugin versions | `forge_api` semver requirement checked at install, discovery and every start; incompatible plugins recorded and never started. | `plugins.rs::incompatible_plugins_are_refused`. |
| 8 | Corrupted configuration | Atomic writes + rotating backups; parse/validate failure → quarantine file, newest valid backup, else defaults; recovered config written back; v1→v2 migration; newer schema → read-only. | `recovery.rs::corrupt_config…`, `semantically_invalid…`, `old_config_is_migrated_and_newer_config_is_read_only`. |
| 9 | Command injection | No shell anywhere; argv only; program allowlist (no shells by default); templating never touches `program`; cwd canonicalized & confined; env sanitized (rejects `LD_PRELOAD`, `NODE_OPTIONS`, …); task API only runs *discovered* tasks; option-like script names rejected; git invoked with `core.fsmonitor`/`core.hooksPath` overridden. | `exec_security.rs` (6 payload styles inert, allowlist, confinement incl. symlink escape, env, process-group kill); `workspace.rs::scanning_a_malicious_repo…` (proves vanilla `git status` *does* execute the payload on this machine and FORGE does not). |
| 10 | Responsiveness under load | All blocking work on the blocking pool / dedicated threads; bounded scan worker pool; semaphores for commands and runs; broadcast never blocks publishers; persistence via `try_send` batching. | `concurrency.rs::runtime_stays_responsive…` (worst scheduling/query latency during scan + 6 CPU-bound commands); `event_bus_does_not_block…`; API benchmark under concurrent rescans. |

## 7. Security model summary

- **Local API**: 127.0.0.1 only; 256-bit per-launch token (constant-time compare) via Bearer or
  HttpOnly SameSite=Strict cookie; `Host` allowlist (DNS rebinding); `Origin` check on mutations
  and WebSocket (CSRF / CSWSH); CSP `script-src 'self'`, `frame-ancestors 'none'`; 1 MB body limit.
- **UI**: no `innerHTML` with data — all untrusted strings (commit messages, process names, plugin
  output) go through `textContent`. Desktop webview refuses navigation away from the local origin.
- **Files**: data dir 0700, DB/config/token 0600; atomic writes.
- **Audit log**: command runs and denials, plugin installs/grants/denials/tamper, allowlist changes,
  loop-guard interventions.

## 8. Trade-offs and alternatives considered

- **Single writer + read pool (changed after measuring).** The first design used one connection for
  everything, on the theory that reads are microseconds at workstation scale. The API benchmark
  disproved it under concurrency: with 16 clients, p50 latency was 51 ms (≈16 × one 300-row list)
  because reads queued on the mutex. Reads now use a pool of `query_only` WAL connections (p50 20.6 ms,
  2.5× throughput); writes stay on one connection, which keeps the "no `SQLITE_BUSY`, every change
  is one transaction" property.
- **Process + bubblewrap vs WASM plugins.** WASM (wasmtime) gives portable, fine-grained isolation
  but forces plugin authors into WASI toolchains and adds a large dependency. Processes let plugins
  be written in any language; bubblewrap is Linux-only, so on other OSes plugins are refused by
  default (`require_sandbox = true`) rather than silently run unconfined.
- **Polling scheduler (500 ms tick) vs timer wheel.** Simple, restart-safe (no persisted timers),
  and cheap at tens of workflows; schedule resolution is ±0.5 s, which is fine for dev automation.
- **Auto-resume only for idempotent steps.** Replaying a non-idempotent step (deploy, migration)
  after a crash could do damage; FORGE prefers to ask a human.
- **Vanilla JS UI vs a framework.** No build pipeline or node_modules in the trust chain; the cost
  is more manual DOM code, mitigated by a tiny `h()` builder that is also the XSS defense.
- **Git via CLI vs libgit2/gitoxide.** Uses the user's git (same behaviour as their terminal, honours
  worktrees/config) and avoids a heavy C dependency; hardened against hostile repo config.
