# FORGE — Frontend architecture & design system

The UI lives in `crates/forge-server/ui/` and is embedded into the binary at build time
(`crates/forge-server/build.rs` walks the folder, so there is no hand-maintained asset list).
It is served by the local server and shown in the native window (WebKitGTK) or any browser.

![Overview](screenshots/overview.png)

## 1. Stack decision

| Option considered | Decision | Reason |
|---|---|---|
| React + React Flow + ECharts/Recharts | **Not adopted** | Would add a bundler, an npm dependency tree and a build step to a product whose core promises are offline, reproducible builds and a strict CSP (`script-src 'self'`). The existing UI was already dependency-free. |
| Vanilla ES modules, typed with JSDoc + `// @ts-check` | **Adopted** | Zero runtime dependencies, no build, served as-is. TypeScript (pinned, dev-only via `npx`) type-checks the code with `noUnusedLocals`. |
| SVG charts and node editor written in-house | **Adopted** | The required chart types (line/area/stacked, columns, bars, donut, heatmap, sparkline) and a sequential-workflow editor are a few hundred lines each, fully themable through tokens and accessible by construction. |

Trade-off: no minimap, multi-select or copy/paste in the editor, and no chart zoom/brush — the
features a large library would bring for free. They are listed under limitations.

## 2. Structure

```
ui/
  index.html                 loads the stylesheets and js/app.js
  css/tokens.css             every color, size, radius, shadow, z-index and duration
  css/base.css · layout.css  reset/typography/utilities · application shell and grids
  css/components.css         component states (default/hover/focus/active/disabled/loading/success/error)
  css/charts.css · views.css · studio.css
  js/core/                   dom (XSS boundary), icons, format, api, store, router, keys, live
  js/ui/                     components, overlay (tooltip/menu/select/dialog/drawer/toast), table, palette
  js/charts/                 scale (pure), timeseries, bars, donut, heatmap, sparkline, tooltip, card
  js/studio/                 graph model (pure) + templates
  js/state.js · actions.js   resources/workspace/notifications · app-wide actions
  js/views/                  one module per screen
  js/app.js                  shell, routing, palette commands, shortcuts, boot
  tests/*.test.mjs           unit tests (node:test)    tests/e2e/run.mjs   browser end-to-end
```

## 3. Visual identity & design tokens

FORGE's accent is **ember** (`#ff7a3d` dark / `#c2410c` light) — the heat of a forge — used
sparingly: focus rings, primary actions, the active navigation marker and the most important
series in a chart. Everything else is built from deep neutral surfaces layered by lightness,
1 px hairlines and restrained status colors. Corners are 4–8 px, shadows exist only on
floating surfaces, and density is high but aligned to a 4 px grid.

| Group | Tokens |
|---|---|
| Surfaces | `--bg-canvas` `--bg-sunken` `--bg-panel` `--bg-surface` `--bg-raised` `--bg-hover` `--bg-active` `--bg-overlay` |
| Lines | `--line-subtle` `--line` `--line-strong` |
| Text | `--fg` `--fg-muted` `--fg-subtle` `--fg-disabled` `--fg-on-accent` |
| Accent / status | `--accent*`, `--ok` `--warn` `--err` `--info` (+ `-soft`) |
| Data viz | `--c1`…`--c6`, `--chart-grid`, `--chart-axis` |
| Type | `--font-sans` `--font-mono`, `--text-2xs`…`--text-2xl`, weights, tracking |
| Space / shape | `--s-0`…`--s-10` (4 px grid), `--r-xs`…`--r-lg` |
| Elevation / layers | `--shadow-1` `--shadow-pop` `--shadow-modal` `--focus-ring`, `--z-*` |
| Motion | `--dur-1/2/3`, `--ease-out`, `--ease-in-out` (zeroed under `prefers-reduced-motion`) |
| Density | `[data-density=compact]` changes `--control-h`, `--row-h` |

Contrast was computed (not eyeballed): body text ≥ 15:1, muted ≥ 7:1, subtle ≥ 4.5:1 on every
surface it is used on, ember 7.6:1 on canvas, dark-on-ember button text 7.4:1; light theme
values were darkened until all status colors pass 4.5:1.

## 4. Components

`js/ui/components.js`, `overlay.js`, `table.js`, `palette.js`:

Button / IconButton (async handlers drive `loading → success | error` automatically) · Input
(label, hint, error, `aria-invalid`) · SearchField · Select (button + listbox with type-ahead) ·
Tabs (roving focus, arrow keys) · Segmented · Switch (`role=switch`) · Tooltip (hover delay,
immediate on keyboard focus) · Dialog / confirm (focus trap, Esc, focus restore) · Drawer ·
Toast (polite/assertive live region, pause on hover, optional action) · Context menu (right
click, Shift+F10, ContextMenu key) · Badge / Status (distinct icon per state so meaning never
depends on color) · MetricCard · Meter (`role=meter`) · HealthRing · Panel · Table (sortable
headers with `aria-sort`, keyboard row navigation, context menus) · ChartCard (loading /
error+retry / empty / ready) · EmptyState / ErrorState / Skeleton · Banner · KeyValue · Command
palette (combobox with `aria-activedescendant`).

## 5. Data flow

```
REST /api/* ──load()──► store (resource: status · data · error · at) ──► region(view, keys, render)
WebSocket /ws ──live.on(prefix)──► invalidate resources · buffer command output · metric samples
```

* `store.load` de-duplicates in-flight requests and **ignores responses identical to the cached
  data**, so polling never resets inputs, scroll or expanded sections.
* Views are composed of independent *regions*; each re-renders only when its keys change and
  contains its own error boundary. The shell wraps every view in another boundary.
* Live events invalidate exactly what they affect (e.g. `automation.run.finished` refreshes
  runs, workflows and any loaded analytics range).
* URL state: filters, tabs, ranges and selections live in the hash query, so every view is
  linkable and survives reloads; in-view selection uses `replaceState` to avoid remounting.

## 6. Screens — objective, information, actions, prevention, recovery

| Screen | Primary objective | Key information | Error prevention | Recovery |
|---|---|---|---|---|
| Overview | Know if anything is wrong, then go fix it | Derived attention list (anomalies, failed/interrupted runs, plugin faults, conflicts, poor health, sandbox, startup recovery), live metrics, runs per day, running work | Attention items link straight to the cause | "Resume", "Restart" etc. one click away on the target page |
| Projects | Find a project and see its state | Health, stack, branch, changes, activity, category; Insights tab with commit heatmap and distributions | Filters in URL; "clear filters" empty state | Rescan; missing projects flagged, not deleted |
| Project detail | Understand and act on one project | Health factors, stack, git files/commits/branches, tasks, run history | Only discovered tasks run by id | Re-analyse; run history |
| Command Center | Run a command and watch it | Live output, status, exit code, duration, history | Client tokenization without a shell; allowlist errors explained with a link to fix | Cancel, run again, history recall (↑/↓) |
| Automation Studio | Build workflows safely | Canvas, inspector, validation list, last-run overlay, executions | Per-node validation blocks saving; program can't be templated; connections that would loop are refused | Undo node deletion; draft auto-kept and offered on return; resume runs from checkpoint |
| Run detail | Understand a run | Step timeline with every attempt, errors, logs, triggering event | — | Resume from checkpoint, cancel, run again |
| System | See resource use and what causes it | CPU/memory/disk I/O/network (live or 15m–7d), per-core, volumes, processes, diagnostics, anomalies | Ranges limited to what is stored, with explanations when empty | Diagnostics suggest concrete actions |
| Plugins | Install and control extensions safely | Status, sandbox, crashes, permissions, compatibility, catalog with updates | Permission review before enable/update; incompatible plugins cannot be enabled | Restart, quarantine banner, logs |
| Settings | Configure FORGE | Nine sections | Drafts saved explicitly; server-side validation with inline errors; shortcut conflict detection | Discard; config backups with restore; maintenance actions confirmed |

## 7. Charts

| Chart | Used for | Interaction & accessibility |
|---|---|---|
| Time series (line/area/stacked) | CPU, memory (bytes, axis max = installed RAM), disk I/O, network, duration trend | Crosshair tooltip on hover; focusable, ←/→/Home/End scrub; gap-aware lines; `aria-label` with latest values |
| Column chart (stacked) | Runs per day by outcome, weekly commits | Hover tooltip; integer axes for counts; visually hidden data table |
| Bar list | Rankings (processes, workflows, failures, projects, health issues) | Rows are buttons/links with value in title |
| Donut | Language distribution, memory by process | Legend entries focusable; hover/focus highlights segment |
| Calendar heatmap | Commit activity (30 d – 1 y) | Per-day tooltip; summary in `aria-label` |
| Sparkline | Metric card trends | Summary (latest/min/max) in `aria-label` |

Every chart sits in a container with a title, units in the subtitle, and loading, empty and
error (with retry) states. No value is fabricated: empty ranges say so and explain why.

## 8. Automation Studio semantics

The engine runs one trigger, optional AND-conditions, then steps **sequentially**; a step's
`when` condition skips it when false. The canvas encodes exactly that: one outgoing and one
incoming edge per node, a conditions gate only right after the trigger, and steps with `when`
drawn with a dashed *else: skip* path. Positions persist in the definition's `layout` field
(ignored by the engine). The JSON tab shows exactly what the server will validate.

## 9. Keyboard

| Shortcut | Action |
|---|---|
| Ctrl/⌘ K | Command palette |
| Ctrl/⌘ P | Search projects |
| Ctrl/⌘ , | Settings |
| Ctrl/⌘ Shift N | Add a workspace |
| Ctrl/⌘ B | Collapse / expand sidebar |
| Ctrl/⌘ Shift L | Toggle theme |
| Ctrl/⌘ Shift R | Rescan workspaces |
| Ctrl/⌘ Shift I | Notifications |
| Ctrl/⌘ S | Save workflow (Studio) |
| g d · g p · g c · g a · g s · g x · / | Go to Overview · Projects · Command Center · Automations · System · Plugins · Search |
| ? | Shortcut reference |
| j / k · ↑ / ↓ · Enter | Move in tables and lists, open |
| Delete · arrows | Remove / move the selected workflow node |

All bindings are editable (Settings → Keyboard shortcuts) with a key recorder and conflict
detection; new actions added in later versions are merged into existing configs.

## 10. Accessibility (target: WCAG 2.2 AA)

Semantic landmarks (`nav`, `main`, `header`, labelled `section`s), skip link, visible focus ring
on every interactive element, accessible names on all controls (verified automatically in the
e2e suite), ARIA patterns for tabs, listbox, combobox, menu, dialog, switch and meter, live
regions for toasts and streaming output, status conveyed by icon + text (never color alone),
`prefers-reduced-motion` honored, keyboard alternatives for every pointer interaction
(including connecting workflow nodes).

## 11. Backend integration

All screens use real endpoints. Added for this redesign (with Rust tests):
`GET /api/analytics/automation?days=`, `GET /api/analytics/projects?days=`,
`GET /api/plugins/catalog`, `GET /api/diagnostics`, `POST /api/maintenance`,
`POST|DELETE /api/workspaces`, disk I/O in samples/history (schema v3), workflow `layout`,
plugin `category`, and UI preferences in the config (`notify_on`, `sidebar_collapsed`, `density`).

Persistent navigation: `GET /api/ui-state` and `PUT /api/ui-state/{key}` (schema v4, `ui_state` table) keep
the last screen and the selected workspace in the core, because the server binds a new port on every launch
and browser storage is per-origin.

## 12. Testing

| Layer | Command | What it covers |
|---|---|---|
| Unit | `make ui-test` | formatting, argv tokenizer, fuzzy matching, shortcut parsing/matching/labels/conflicts, chart scales, workflow graph ⇄ definition, connection rules, validation |
| Types | `make ui-typecheck` | the whole frontend under TypeScript 5.6 (`checkJs`, `noUnusedLocals`) |
| End-to-end | `make e2e` | 58 checks against the real daemon in headless Chromium (routes, accessibility names, shortcuts, palette, filters, git view, git push to a real remote and git init, command execution, allowlist rejection, studio save/run/validation, analytics, catalog install, plugin enable/disable from cards, settings validation, live charts, dashboard drill-downs, unique time-axis labels, relaunch restores the last screen, no overflow at desktop or narrow widths) |
| Desktop engine | manual probe | the same routes load without errors inside WebKitGTK (the desktop app's engine) |

## 13. Known limitations

* **Workflow editor scope**: no minimap, multi-select, copy/paste or general undo (undo exists
  for node deletion; unsaved work is kept as a draft). Parallel branches are not offered because
  the engine executes steps sequentially.
* **Charts** have no zoom/brush; historical ranges show 1-minute averages beyond 2 h.
* **Workspaces** are configured root folders; there are no named multi-root groups. "New
  workspace" adds a root.
* **Localization**: UI copy is English; dates and numbers follow the browser locale.
* **Notification read state** is per device (local storage).
* **Assistive technology**: accessibility is verified by automated checks and code review, not
  yet by testing with a real screen reader (Orca/NVDA/VoiceOver).
* **Plugin catalog** is offline by design: it lists local folders; there is no remote registry.
* **Disk I/O** metrics are Linux-only (`/proc/diskstats`).
