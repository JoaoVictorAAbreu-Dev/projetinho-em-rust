# FORGE — Test & Benchmark Results

Recorded on the development machine (Linux 7.0, 4 logical CPUs, 13 GiB RAM, Rust 1.100.0, bubblewrap 0.11.1, git 2.53).
Reproduce with `make test` and `make bench`. Nothing below is hand-edited: it is the output of those commands.

## Test suite — 61 passed, 0 failed

`cargo test --workspace --locked`. The 2 *ignored* entries are not skipped tests: they are the child-process entry points
that the SIGKILL crash tests launch (re-executing the test binary) and then kill.

### `unittests src/lib.rs` — ok. 12 passed

- ✅ `automation::tests::conditions`
- ✅ `automation::tests::cron_five_fields`
- ✅ `automation::tests::render_does_not_reparse`
- ✅ `automation::tests::transitions`
- ✅ `automation::tests::validation_rejects_templated_program`
- ✅ `events::tests::child_chain`
- ✅ `events::tests::fanout`
- ✅ `monitor::tests::ewma_ignores_short_spike_and_flags_sustained`
- ✅ `monitor::tests::proc_net_dev_parses_on_linux`
- ✅ `util::tests::ct`
- ✅ `util::tests::glob`
- ✅ `util::tests::trunc_boundary`

### `tests/automation.rs` — ok. 13 passed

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

### `tests/concurrency.rs` — ok. 5 passed

- ✅ `cancel_racing_completion_never_produces_illegal_states`
- ✅ `concurrent_mutations_keep_invariants`
- ✅ `concurrent_triggers_respect_concurrency_limits`
- ✅ `event_bus_does_not_block_publishers_on_slow_subscribers`
- ✅ `runtime_stays_responsive_during_heavy_scan_and_commands`

### `tests/exec_security.rs` — ok. 7 passed

- ✅ `cancellation_and_output_cap`
- ✅ `environment_is_sanitized`
- ✅ `program_allowlist_and_validation`
- ✅ `project_task_api_cannot_run_undiscovered_programs`
- ✅ `shell_metacharacters_are_inert`
- ✅ `timeout_kills_the_whole_process_group`
- ✅ `working_directory_is_confined_to_roots`

### `tests/plugins.rs` — ok. 8 passed

- ✅ `crashing_plugin_is_isolated_restarted_and_quarantined`
- ✅ `granted_permissions_work_and_events_are_namespaced`
- ✅ `hanging_and_flooding_plugins_are_bounded`
- ✅ `incompatible_plugins_are_refused`
- ✅ `install_rejects_symlinks_and_bad_manifests`
- ✅ `malicious_plugin_is_contained`
- ✅ `sandbox_is_required_by_default`
- ✅ `tampered_plugin_is_not_started`

### `tests/recovery.rs` — ok. 9 passed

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

### `tests/workspace.rs` — ok. 4 passed

- ✅ `bare_repo_worktrees_are_projects`
- ✅ `discovers_and_classifies_real_projects`
- ✅ `git_dirty_state_health_and_missing_projects`
- ✅ `scanning_a_malicious_repo_does_not_execute_its_config`

### `tests/api.rs` — ok. 3 passed

- ✅ `errors_map_to_meaningful_status_codes`
- ✅ `invalid_config_update_is_rejected_and_previous_kept`
- ✅ `security_boundary`

### Sandbox-less mode

`FORGE_DISABLE_BWRAP=1 cargo test -p forge-core --test plugins` exercises the refusal path
(`sandbox_is_required_by_default` → plugin status `blocked`). In that mode the 5 tests that need a real sandbox
print `SKIPPED: bubblewrap unavailable` and return early — they are **not** counted as evidence in that mode.

### Notable evidence captured during the run

- `scanning_a_malicious_repo_does_not_execute_its_config`: *“plain `git status` executes the payload: true (FORGE does not)”* — the attack is real on this machine's git.
- `malicious_plugin_is_contained` probe output: canary in real `$HOME`, `forge.db`, `config.toml`, `~/.ssh/id_ed25519`, `/etc/shadow` → all `FileNotFoundError` (not mounted); network → `BLOCKED:OSError`; `projects.list`/`events.emit`/`storage.set`/`notify` → `DENIED:-32001`; writing its own code → `DENIED:OSError`.
- `runtime_stays_responsive_during_heavy_scan_and_commands`: 30 projects scanned while 6 CPU-bound commands ran; worst observed scheduling/query latency ≈ 9 ms (assertion: < 250 ms).

## Benchmarks (`cargo bench`, release build)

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
