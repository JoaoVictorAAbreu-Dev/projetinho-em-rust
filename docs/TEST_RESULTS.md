# FORGE — Test & Benchmark Results

Recorded on the development machine (Linux 7.0, 4 logical CPUs, 13 GiB RAM, Rust 1.100.0, bubblewrap 0.11.1, git 2.53).
Reproduce with `make test` and `make bench`. Nothing below is hand-edited: it is the output of those commands.

## Rust test suite — 68 passed, 0 failed

`cargo test --workspace --locked`. The 2 *ignored* entries are not skipped tests: they are the child-process entry points
that the SIGKILL crash tests launch (re-executing the test binary) and then kill.

### `forge-core` · `unittests src/lib.rs` — ok. 13 passed

- ✅ `automation::tests::conditions`
- ✅ `automation::tests::cron_five_fields`
- ✅ `automation::tests::render_does_not_reparse`
- ✅ `automation::tests::transitions`
- ✅ `automation::tests::validation_rejects_templated_program`
- ✅ `events::tests::child_chain`
- ✅ `events::tests::fanout`
- ✅ `monitor::tests::ewma_ignores_short_spike_and_flags_sustained`
- ✅ `monitor::tests::proc_diskstats_counts_whole_disks_only`
- ✅ `monitor::tests::proc_net_dev_parses_on_linux`
- ✅ `util::tests::ct`
- ✅ `util::tests::glob`
- ✅ `util::tests::trunc_boundary`

### `forge-core` · `tests/automation.rs` — ok. 13 passed

- ✅ `cancellation_stops_a_running_workflow`
- ✅ `chain_depth_limit_stops_long_distinct_chains`
- ✅ `chained_steps_pass_outputs_and_templates_stay_literal`
- ✅ `concurrency_skip_policy_allows_one_run_at_a_time`
- ✅ `event_triggers_conditions_and_emitted_events`
- ✅ `failure_stops_chain_unless_continue_on_error`
- ✅ `interval_schedule_fires_and_respects_disable`
- ✅ `manual_resume_continues_from_checkpoint_with_outputs`
- ✅ `mutual_recursion_between_workflows_is_broken`
- ✅ `rate_limiter_caps_event_storms`
- ✅ `retries_with_backoff_then_succeeds`
- ✅ `self_triggering_and_wildcard_workflows_terminate`
- ✅ `validation_rejects_dangerous_or_broken_definitions`

### `forge-core` · `tests/concurrency.rs` — ok. 5 passed

- ✅ `cancel_racing_completion_never_produces_illegal_states`
- ✅ `concurrent_mutations_keep_invariants`
- ✅ `concurrent_triggers_respect_concurrency_limits`
- ✅ `event_bus_does_not_block_publishers_on_slow_subscribers`
- ✅ `runtime_stays_responsive_during_heavy_scan_and_commands`

### `forge-core` · `tests/exec_security.rs` — ok. 7 passed

- ✅ `cancellation_and_output_cap`
- ✅ `environment_is_sanitized`
- ✅ `program_allowlist_and_validation`
- ✅ `project_task_api_cannot_run_undiscovered_programs`
- ✅ `shell_metacharacters_are_inert`
- ✅ `timeout_kills_the_whole_process_group`
- ✅ `working_directory_is_confined_to_roots`

### `forge-core` · `tests/plugins.rs` — ok. 8 passed

- ✅ `crashing_plugin_is_isolated_restarted_and_quarantined`
- ✅ `granted_permissions_work_and_events_are_namespaced`
- ✅ `hanging_and_flooding_plugins_are_bounded`
- ✅ `incompatible_plugins_are_refused`
- ✅ `install_rejects_symlinks_and_bad_manifests`
- ✅ `malicious_plugin_is_contained`
- ✅ `sandbox_is_required_by_default`
- ✅ `tampered_plugin_is_not_started`

### `forge-core` · `tests/recovery.rs` — ok. 10 passed

- ✅ `anomalies_left_open_by_a_previous_process_are_closed_on_start`
- ⏭️ `child_db_writer` (ignored — crash-test child entry point)
- ⏭️ `child_workflow_runner` (ignored — crash-test child entry point)
- ✅ `corrupt_config_is_quarantined_and_last_good_backup_restored`
- ✅ `interrupted_task_runs_are_marked_on_restart`
- ✅ `migrations_are_idempotent_checksummed_and_forward_only`
- ✅ `old_config_is_migrated_and_newer_config_is_read_only`
- ✅ `second_instance_on_same_data_dir_is_refused`
- ✅ `semantically_invalid_config_falls_back_to_defaults_without_backups`
- ✅ `sigkill_during_writes_leaves_consistent_database`
- ✅ `sigkill_mid_workflow_auto_resumes_idempotent_step`
- ✅ `sigkill_mid_workflow_non_idempotent_requires_review`

### `forge-core` · `tests/workspace.rs` — ok. 4 passed

- ✅ `bare_repo_worktrees_are_projects`
- ✅ `discovers_and_classifies_real_projects`
- ✅ `git_dirty_state_health_and_missing_projects`
- ✅ `scanning_a_malicious_repo_does_not_execute_its_config`

### `forge-server` · `tests/api.rs` — ok. 8 passed

- ✅ `analytics_reflect_recorded_runs`
- ✅ `diagnostics_maintenance_and_assets`
- ✅ `errors_map_to_meaningful_status_codes`
- ✅ `invalid_config_update_is_rejected_and_previous_kept`
- ✅ `plugin_catalog_reports_install_state_and_updates`
- ✅ `security_boundary`
- ✅ `ui_state_persists_and_rejects_bad_input`
- ✅ `workspaces_are_validated_canonicalized_and_deduplicated`

### Sandbox-less mode

`FORGE_DISABLE_BWRAP=1 cargo test -p forge-core --test plugins` exercises the refusal path
(`sandbox_is_required_by_default` → plugin status `blocked`). In that mode the 5 tests that need a real sandbox
print `SKIPPED: bubblewrap unavailable` and return early — they are **not** counted as evidence in that mode.

### Notable evidence captured during the run

- `scanning_a_malicious_repo_does_not_execute_its_config`: *“plain `git status` executes the payload: true (FORGE does not)”* — the attack is real on this machine's git.
- `malicious_plugin_is_contained` probe output: canary in real `$HOME`, `forge.db`, `config.toml`, `~/.ssh/id_ed25519`, `/etc/shadow` → all `FileNotFoundError` (not mounted); network → `BLOCKED:OSError`; `projects.list`/`events.emit`/`storage.set`/`notify` → `DENIED:-32001`; writing its own code → `DENIED:OSError`.
- `runtime_stays_responsive_during_heavy_scan_and_commands`: 30 projects scanned while 6 CPU-bound commands ran; worst observed scheduling/query latency ≈ 9 ms (assertion: < 250 ms).

## Frontend

### Unit tests (`make ui-test`, node:test) — 19 passed, 0 failed

- ✅ bytes uses binary units and sensible precision
- ✅ duration and relative time
- ✅ splitArgs tokenizes like a shell but stays literal (no expansion)
- ✅ fuzzy prefers contiguous and word-start matches
- ✅ tones and paths
- ✅ store treats structurally equal payloads as unchanged
- ✅ definition → graph → definition round-trips
- ✅ connections follow sequential engine semantics
- ✅ validation reports per-node problems instead of silently fixing them
- ✅ insert and remove keep the chain intact
- ✅ parse and classify specs
- ✅ matching respects platform modifier and physical keys
- ✅ labels and recording
- ✅ conflict detection
- ✅ linear scale and inverse
- ✅ nice ticks cover the max with round steps
- ✅ time ticks are aligned and inside the range
- ✅ segments break lines at data gaps; nearest is binary search
- ✅ count axes use whole-number steps; byte axes stay binary-aligned when pinned

### Type check (`make ui-typecheck`)

TypeScript 5.6.3 over all of `ui/js` (`checkJs`, `noUnusedLocals`): **0 errors**.

### Browser end-to-end (`make e2e`) — 58 passed, 0 failed

Real `forge` daemon on a throwaway workspace with real git repositories (one tracking a local bare remote), driven in headless Chromium over the DevTools protocol.

```
✔ app boots and connects to the live stream
✔ route #/overview renders without errors
✔ route #/projects renders without errors
✔ route #/projects?view=table renders without errors
✔ route #/projects?tab=insights renders without errors
✔ route #/projects/1 renders without errors
✔ route #/projects/1/git renders without errors
✔ route #/projects/1/tasks renders without errors
✔ route #/projects/1/runs renders without errors
✔ route #/projects/1/settings renders without errors
✔ route #/commands renders without errors
✔ route #/automations renders without errors
✔ route #/automations?tab=executions renders without errors
✔ route #/automations?tab=analytics renders without errors
✔ route #/automations/new renders without errors
✔ route #/automations/new?template=nightly-tests renders without errors
✔ route #/system renders without errors
✔ route #/system?range=1h renders without errors
✔ route #/plugins renders without errors
✔ route #/plugins?tab=catalog renders without errors
✔ route #/search?q=TODO renders without errors
✔ route #/settings/general renders without errors
✔ route #/settings/appearance renders without errors
✔ route #/settings/workspaces renders without errors
✔ route #/settings/automation renders without errors
✔ route #/settings/plugins renders without errors
✔ route #/settings/notifications renders without errors
✔ route #/settings/shortcuts renders without errors
✔ route #/settings/data renders without errors
✔ route #/settings/diagnostics renders without errors
✔ relaunching without a route reopens the last screen
✔ every button and link has an accessible name
✔ Ctrl+K opens the palette; typing and Enter navigates
✔ Ctrl+P opens project search scoped to projects
✔ Ctrl+, opens settings
✔ Ctrl+Shift+N opens "Add workspace"; Escape closes it
✔ sequence shortcut "g p" navigates to projects
✔ Ctrl+B collapses the sidebar and persists it
✔ theme toggle switches and persists to config
✔ project filter narrows results without losing focus
✔ git view shows the uncommitted file of beta-web
✔ git tab pushes the unpushed commit to the upstream through the Command Center
✔ a folder without git can be initialized from its Git tab
✔ Command Center runs a real command and streams its output
✔ Command Center rejects a non-allowlisted program with guidance
✔ Studio: template → save → run → run succeeds with step overlay
✔ Studio validation blocks saving an incomplete exec step
✔ analytics reflect the executed run
✔ plugin catalog lists bundled plugins and installs one
✔ installed plugin can be enabled and disabled from its card
✔ settings save persists and invalid values are rejected in place
✔ system view renders live charts with data
✔ dashboard lists active processes and links into a filtered process table
✔ time axes never repeat a label
✔ runs-per-day chart drills into that day's executions
✔ content area has no horizontal overflow at desktop width
✔ layout adapts to a narrow window without overflow
✔ widening the window again leaves no overflow
58 passed, 0 failed
```

### Desktop engine

The overview, projects, system, Automation Studio, plugins and settings routes were loaded inside WebKitGTK 2.52 (the desktop app's engine) via a GI probe: shell rendered, no uncaught errors, `color-mix()` supported.

## Benchmarks (`cargo bench`, release build)

> Recorded at the baseline commit `be455ed`. The frontend redesign did not change these code paths, except that each monitor sample now also reads `/proc/diskstats` (one small file read). Re-run with `make bench`.

### Core (`cargo bench -p forge-core`)

```
FORGE core benchmarks — 4 logical CPUs

event bus publish+deliver (in-memory)        200000 ops in 299.79ms → 667127 ops/s
                                             delivered 136473, dropped-for-lagging-subscriber 63527
durable events (batched, synchronous=FULL)   burst of 15000: publish 21.08ms; persisted 15000, dropped 0; drained in 135.03ms → 111088 events/s to disk
full workspace scan (discover+analyze+persist) 200 projects / 12400 files in 72.53ms
analyze one project (60 files)               n=50     p50= 609.914µs p95= 956.193µs p99=   1.439ms max=   1.439ms
list 200 projects from SQLite                n=200    p50=   1.287ms p95=   1.793ms p99=   3.733ms max=   4.307ms
content search (2990 files)                  n=5      p50=  75.836ms p95=  94.121ms p99=  94.121ms max=  94.121ms
exec spawn+wait (`true`, validated)          n=200    p50=   1.067ms p95=   1.640ms p99=   2.135ms max=   3.354ms
workflow trigger→succeeded (2 steps, durable) n=200    p50=   2.433ms p95=   5.223ms p99=   6.736ms max=   8.623ms
monitor sample cost (incl. process scans)    n=5      p50= 576.000µs p95=  98.309ms p99=  98.309ms max=  98.309ms
FORGE self CPU                               avg 1.07% of one machine's CPU while sampling every 2s (incl. this benchmark's own work)
```

### HTTP API (`cargo bench -p forge-server`)

16 concurrent clients, new TCP connection per request, alternating `GET /api/projects` (300 projects) and `GET /api/status`; the load generator shares the same 4 CPUs.

```
API (idle): 1600 requests, 16 concurrent clients, 707 req/s | p50=20.56ms p95=44.45ms p99=51.70ms max=75.13ms
API (during full rescan of 300 projects): 1600 requests, 16 concurrent clients, 548 req/s | p50=25.43ms p95=59.45ms p99=76.84ms max=107.44ms
```

### Optimizations driven by these measurements

| Finding | Before | Change | After |
|---|---|---|---|
| API requests queued on the single SQLite connection | idle p50 51 ms, 278 req/s; during rescans p50 117 ms, 128 req/s | Read-only WAL connection pool; `/api/status` uses aggregate SQL | idle p50 20.6 ms, 707 req/s; during rescans p50 25.4 ms, 548 req/s |
| Monitor sample dominated by sysinfo network refresh (16 interfaces) | p50 7.4 ms / sample | Read `/proc/net/dev` directly; disks every 30 s | p50 0.58 ms / sample |
| Process-table refresh (1 549 processes) | ~70–160 ms every 10 s | 3× longer interval when no UI is connected | same cost, ⅓ as often when idle |
| Durable-event bursts overflowed the persistence queue silently | 20k burst: drops only logged | Queue 8k → 64k; `events_dropped` counter in `/api/status` | 15k burst: 15 000 persisted, 0 dropped, ≈111k events/s |
| Plugin handshake shared the per-request timeout | cold sandbox start could fail under load | handshake budget `max(request_timeout, 10 s)` | flake gone (3 consecutive full runs green) |

Interpretation notes:
- *event bus “dropped-for-lagging-subscriber”*: the in-memory broadcast is bounded (4096) by design; a subscriber that cannot keep up with a 200k tight-loop burst is told how many events it missed instead of blocking publishers. Durable events are persisted independently of subscribers (see the durable line: 0 dropped).
- *monitor max ≈ 98 ms*: the periodic full process-table scan; typical samples are sub-millisecond.
- *FORGE self CPU ≈ 1 %*: measured by FORGE about itself while the benchmark process was also doing other work.
