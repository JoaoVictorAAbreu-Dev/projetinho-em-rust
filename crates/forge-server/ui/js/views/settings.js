// @ts-check
/**
 * Settings — every control persists to the versioned config (validated server-side,
 * written atomically with a rotating backup). Each section edits a draft and saves
 * explicitly, so a half-typed value is never applied and errors are shown in place.
 */
import { h, replace } from '../core/dom.js';
import { icon } from '../core/icons.js';
import { href } from '../core/router.js';
import { api, post } from '../core/api.js';
import * as keys from '../core/keys.js';
import { bytes, ago, dateTime, shortPath, int, duration } from '../core/format.js';
import { Button, IconButton, Panel, EmptyState, ErrorState, Skeleton, StatusBadge, Switch, Segmented, Input, Banner, Badge, KeyValue, PageHead, Kbd, SearchField } from '../ui/components.js';
import { Select, confirm, toast, act } from '../ui/overlay.js';
import { Table } from '../ui/table.js';
import { R, res, refresh, cfg, saveConfig, workspace, store } from '../state.js';
import { go, scanWorkspace, addWorkspaceDialog, applyTheme, applyDensity } from '../actions.js';
import { region } from './_util.js';
import { enableDialog } from './plugin.js';
import { catalogDialog } from './plugins.js';

const SECTIONS = [
  ['general', 'Monitoring & alerts', 'activity'], ['appearance', 'Appearance', 'sun'], ['workspaces', 'Workspaces', 'layers'], ['automation', 'Automation & commands', 'workflow'],
  ['plugins', 'Plugin permissions', 'shield'], ['notifications', 'Notifications', 'bell'], ['shortcuts', 'Keyboard shortcuts', 'keyboard'], ['data', 'Data management', 'database'], ['diagnostics', 'Diagnostics', 'stethoscope'],
];

/** Mirrors the Rust defaults (UiConfig::default) so bindings can be reset individually. */
const DEFAULT_SHORTCUTS = { palette: 'mod+k', 'projects.search': 'mod+p', 'goto.settings': 'mod+,', 'workspace.new': 'mod+shift+n', 'goto.dashboard': 'g d', 'goto.projects': 'g p', 'goto.search': '/', 'goto.automations': 'g a', 'goto.system': 'g s', 'goto.plugins': 'g x', 'goto.commands': 'g c', 'toggle.sidebar': 'mod+b', 'toggle.theme': 'mod+shift+l', 'workspace.scan': 'mod+shift+r', notifications: 'mod+shift+i' };
const ACTION_LABELS = { palette: 'Open command palette', 'projects.search': 'Search projects', 'goto.settings': 'Open settings', 'workspace.new': 'Add a workspace', 'goto.dashboard': 'Go to Overview', 'goto.projects': 'Go to Projects', 'goto.search': 'Search code', 'goto.automations': 'Go to Automation Studio', 'goto.system': 'Go to System', 'goto.plugins': 'Go to Plugins', 'goto.commands': 'Go to Command Center', 'toggle.sidebar': 'Collapse / expand sidebar', 'toggle.theme': 'Toggle light / dark theme', 'workspace.scan': 'Rescan workspaces', notifications: 'Open notifications', 'goto.activity': 'Go to activity (legacy)' };
const NOTIFY_KINDS = [['notification', 'Workflow & plugin notifications', 'Messages sent by notify steps and plugins'], ['automation.run.finished', 'Failed workflow runs', 'A run ended with an error'], ['task.finished', 'Failed or cancelled commands', 'A command or task did not succeed'],
  ['system.anomaly', 'System anomalies', 'Sustained CPU, memory, disk or process spikes'], ['plugin.crashed', 'Plugin crashes', 'A plugin process exited unexpectedly'], ['plugin.quarantined', 'Plugin quarantined', 'Restarts stopped after repeated crashes'],
  ['automation.guard', 'Automation loop guard', 'A trigger was blocked (cycle, depth or rate limit)'], ['automation.run.recovered', 'Recovered runs', 'A run was interrupted by a crash or shutdown']];

/** @param {HTMLElement} root @param {any} ctx */
export default function settings(root, ctx) {
  const sec = ctx.route.segments[1] || 'general';
  const title = SECTIONS.find(x => x[0] === sec)?.[1] || 'Settings';
  ctx.setHeader({ crumbs: [{ label: 'Settings', href: '#/settings' }, { label: title }] });
  R.config().catch(() => {});
  const nav = h('nav', { class: 'settings-nav', 'aria-label': 'Settings sections' }, SECTIONS.map(([id, label, ic]) => h('a', { class: 'nav-item', href: href('settings', id), 'aria-current': id === sec ? 'page' : null }, icon(ic, { class: 'ico' }), h('span', { class: 'label' }, label))));
  const content = region(ctx, ['config'], () => {
    const c = cfg();
    if (!c) return res('config').status === 'error' ? ErrorState(res('config').error, () => R.config()) : Skeleton({ lines: 8 });
    const rep = res('config').data.report;
    const banner = rep?.read_only ? Banner({ tone: 'warn', title: 'Configuration is read-only', body: 'It was written by a newer FORGE version; changes are disabled to avoid losing settings.' })
      : rep?.quarantined ? Banner({ tone: 'warn', title: 'Configuration was repaired', body: `The file was corrupt and has been quarantined to ${rep.quarantined}. Settings were restored from ${rep.source}.` }) : null;
    const body = ({ general, appearance, workspaces, automation, plugins: pluginsSec, notifications, shortcuts, data, diagnostics })[/** @type {'general'} */ (sec)] || general;
    return h('div', { class: 'col gap-4' }, banner, body(ctx, c));
  });
  root.append(PageHead({ title: 'Settings', desc: 'Stored in your FORGE data directory as versioned TOML; every save is atomic and keeps a backup.' }), h('div', { class: 'settings-layout' }, nav, content));
}

/** Section scaffold: draft editing with Save / Discard and inline server errors.
 * @param {string} title @param {string} sub @param {any} c @param {(draft: any, changed: () => void) => any} build */
function section(title, sub, c, build) {
  const draft = structuredClone(c);
  const err = h('div');
  const save = Button({ label: 'Save changes', icon: 'check', variant: 'primary', size: 'sm', disabled: true, onClick: async () => {
    replace(err);
    try { const saved = await saveConfig(x => Object.assign(x, structuredClone(draft))); applyTheme(saved.ui.theme); applyDensity(saved.ui.density); toast({ title: 'Settings saved', kind: 'ok' }); }
    catch (e) { replace(err, Banner({ tone: 'err', title: 'Not saved', body: /** @type {Error} */ (e).message })); throw e; }
  } });
  // Re-render from the saved config (a new object forces the region to redraw) and undo live previews.
  const discard = Button({ label: 'Discard', size: 'sm', variant: 'ghost', disabled: true, onClick: () => {
    const saved = cfg(); applyTheme(saved.ui.theme); applyDensity(saved.ui.density);
    store.set('config', { ...res('config') });
  } });
  const changed = () => { save.disabled = false; discard.disabled = false; };
  return Panel({ title, sub, body: h('div', { class: 'col gap-4' }, err, build(draft, changed)), foot: h('div', { class: 'row', style: { width: '100%' } }, h('span', { class: 'grow' }, 'Validated by the core before being written.'), discard, save) });
}
/** @param {string} label @param {any} obj @param {string} key @param {() => void} changed @param {{ hint?: string, min?: number, suffix?: string }} [o] */
const num = (label, obj, key, changed, o = {}) => Input({ label: label + (o.suffix ? ` (${o.suffix})` : ''), type: 'number', value: obj[key], hint: o.hint, attrs: { min: o.min ?? 0 }, onInput: (v) => { obj[key] = Number(v); changed(); } });
/** @param {string} label @param {any} obj @param {string} key @param {() => void} changed @param {string} [hint] */
const sw = (label, obj, key, changed, hint) => Switch({ label, hint, checked: !!obj[key], onChange: (v) => { obj[key] = v; changed(); } });

/** Editable list of strings (chips + input). @param {string[]} list @param {() => void} changed @param {string} placeholder @param {string} label */
function chipList(list, changed, placeholder, label) {
  const box = h('div', { class: 'chip-editor', role: 'group', 'aria-label': label });
  const draw = () => replace(box, list.map((v, i) => h('span', { class: 'chip' }, h('span', { class: 'mono' }, v), h('button', { type: 'button', class: 'chip-x', 'aria-label': `Remove ${v}`, onclick: () => { list.splice(i, 1); changed(); draw(); } }, icon('x', { size: 11 })))),
    h('input', { class: 'chip-input mono', placeholder, 'aria-label': `Add to ${label}`, onkeydown: (/** @type {KeyboardEvent} */ e) => {
      const t = /** @type {HTMLInputElement} */ (e.target);
      if ((e.key === 'Enter' || e.key === ',') && t.value.trim()) { e.preventDefault(); for (const v of t.value.split(/[\s,]+/).filter(Boolean)) if (!list.includes(v)) list.push(v); changed(); draw(); setTimeout(() => /** @type {HTMLInputElement|null} */ (box.querySelector('input'))?.focus(), 0); }
      else if (e.key === 'Backspace' && !t.value && list.length) { list.pop(); changed(); draw(); setTimeout(() => /** @type {HTMLInputElement|null} */ (box.querySelector('input'))?.focus(), 0); }
    } }));
  draw();
  return box;
}

/** @param {any} _ctx @param {any} c */
function general(_ctx, c) {
  return section('Monitoring & alerts', 'How often FORGE samples this machine and when it raises anomalies', c, (d, ch) => [
    sw('System monitoring', d.monitor, 'enabled', ch, 'Sample CPU, memory, disk, network and processes'),
    h('div', { class: 'form-grid' },
      num('Sample interval while watching', d.monitor, 'sample_interval_ms', ch, { suffix: 'ms', min: 250, hint: 'When a FORGE window is open' }),
      num('Sample interval when idle', d.monitor, 'idle_sample_interval_ms', ch, { suffix: 'ms', hint: 'Adaptive back-off keeps overhead low' }),
      num('Process table refresh', d.monitor, 'process_interval_ms', ch, { suffix: 'ms', min: 1000, hint: 'The most expensive part; ×3 when idle' }),
      num('Raw metrics retention', d.monitor, 'retention_hours', ch, { suffix: 'hours', hint: '1-minute rollups are kept 30 days longer' })),
    h('div', { class: 'caps' }, 'Anomaly thresholds'),
    h('div', { class: 'form-grid' },
      num('CPU alert', d.monitor, 'cpu_alert_percent', ch, { suffix: '%' }), num('Memory alert', d.monitor, 'mem_alert_percent', ch, { suffix: '%' }),
      num('Disk alert', d.monitor, 'disk_alert_percent', ch, { suffix: '%' }), num('Per-process CPU alert', d.monitor, 'process_cpu_alert_percent', ch, { suffix: '%' }),
      num('Sustained samples required', d.monitor, 'sustained_samples', ch, { min: 1, hint: 'Short spikes never alert' })),
  ]);
}

/** @param {any} _ctx @param {any} c */
function appearance(_ctx, c) {
  return section('Appearance', 'Theme and density apply immediately after saving', c, (d, ch) => [
    h('div', { class: 'field' }, h('span', { class: 'field-label' }, 'Theme'), h('div', { class: 'theme-picker', role: 'radiogroup', 'aria-label': 'Theme' }, [['dark', 'Dark', 'moon'], ['light', 'Light', 'sun'], ['system', 'Match system', 'settings']].map(([v, l, ic]) =>
      h('button', { type: 'button', role: 'radio', 'aria-checked': String(d.ui.theme === v), class: 'theme-opt', 'data-theme-preview': v === 'system' ? null : v, onclick: (/** @type {any} */ e) => {
        d.ui.theme = v; ch(); e.currentTarget.parentElement.querySelectorAll('[role=radio]').forEach((/** @type {Element} */ x) => x.setAttribute('aria-checked', 'false')); e.currentTarget.setAttribute('aria-checked', 'true'); applyTheme(v);
      } }, h('span', { class: `swatch-preview ${v}` }, h('i'), h('i'), h('i')), h('span', { class: 'row gap-1' }, icon(ic, { size: 13 }), l))))),
    h('div', { class: 'field' }, h('span', { class: 'field-label' }, 'Density'), Segmented({ label: 'Density', value: d.ui.density, options: [{ value: 'comfortable', label: 'Comfortable' }, { value: 'compact', label: 'Compact' }], onChange: (v) => { d.ui.density = v; ch(); applyDensity(v); } }),
      h('span', { class: 'hint' }, 'Compact shortens rows and controls for information-dense screens.')),
    sw('Start with the sidebar collapsed', d.ui, 'sidebar_collapsed', ch, 'Toggle any time with ' + keys.label(c.ui.shortcuts['toggle.sidebar'] || 'mod+b')),
  ]);
}

/** @param {any} _ctx @param {any} c */
function workspaces(_ctx, c) {
  const roots = workspace.roots();
  const projects = res('projects').data || [];
  return h('div', { class: 'col gap-4' },
    Panel({ title: 'Workspace folders', sub: 'Each folder is scanned for projects; select one in the sidebar to focus on it', flush: true,
      actions: [Button({ label: 'Rescan', icon: 'refresh', size: 'sm', variant: 'ghost', onClick: scanWorkspace }), Button({ label: 'Add workspace', icon: 'plus', size: 'sm', variant: 'primary', kbd: c.ui.shortcuts['workspace.new'], onClick: addWorkspaceDialog })],
      body: roots.length ? h('div', { class: 'list' }, roots.map((/** @type {string} */ r) => h('div', { class: 'list-row' }, icon('folder', { size: 15 }),
        h('div', { class: 'grow col', style: { gap: '1px' } }, h('span', { class: 'primary mono' }, shortPath(r)), h('span', { class: 'secondary' }, `${projects.filter((/** @type {any} */ p) => !p.missing && (p.path === r || p.path.startsWith(r + '/'))).length} projects`)),
        workspace.get() === r ? Badge('selected', 'accent') : Button({ label: 'Focus', size: 'sm', variant: 'ghost', onClick: () => workspace.set(r) }),
        IconButton({ icon: 'trash', label: `Remove workspace ${r}`, size: 'sm', onClick: async () => {
          if (!(await confirm({ title: 'Remove workspace?', message: `FORGE stops scanning ${r}. Its projects become “missing” at the next scan; files on disk are not touched.`, danger: true, confirmLabel: 'Remove' }))) return;
          await act('Remove workspace', () => workspace.remove(r), 'Workspace removed');
        } }))))
        : EmptyState({ compact: true, icon: 'folder', title: 'No workspaces', message: 'Add a folder that contains your projects.', actions: [Button({ label: 'Add workspace', icon: 'plus', variant: 'primary', onClick: addWorkspaceDialog })] }) }),
    section('Discovery', 'How deep to look and what to ignore', c, (d, ch) => [
      h('div', { class: 'form-grid' }, num('Scan depth', d.workspace, 'scan_depth', ch, { min: 1, hint: 'Folder levels below each workspace (1–20)' }), num('Automatic rescan', d.workspace, 'auto_scan_interval_secs', ch, { suffix: 'seconds', min: 60 })),
      h('div', { class: 'field' }, h('span', { class: 'field-label' }, 'Ignored folder names'), chipList(d.workspace.ignore_dirs, ch, 'add name, press Enter', 'Ignored folder names'), h('span', { class: 'hint' }, 'Never descended into during discovery (e.g. node_modules, target).')),
    ]));
}

/** @param {any} _ctx @param {any} c */
function automation(_ctx, c) {
  return h('div', { class: 'col gap-4' },
    section('Automation engine', 'Limits that keep automations safe', c, (d, ch) => [
      sw('Automation enabled', d.automation, 'enabled', ch, 'When off, only manual runs execute'),
      h('div', { class: 'form-grid' }, num('Parallel runs', d.automation, 'max_parallel_runs', ch, { min: 1 }), num('Max event chain depth', d.automation, 'max_chain_depth', ch, { min: 1, hint: 'Stops runaway trigger chains' }),
        num('Max automatic runs per workflow / minute', d.automation, 'max_runs_per_minute', ch, { min: 1 }), num('History kept per workflow', d.automation, 'history_per_workflow', ch, { min: 1, suffix: 'runs' })),
    ]),
    section('Command execution', 'Applies to the Command Center, project tasks and workflow exec steps', c, (d, ch) => [
      h('div', { class: 'field' }, h('span', { class: 'field-label' }, 'Allowed programs'), chipList(d.exec.allowed_programs, ch, 'add program, press Enter', 'Allowed programs'),
        h('span', { class: 'hint' }, 'Commands never run through a shell. Adding a shell (bash, sh) lets automations run arbitrary scripts; allowlist changes are audited.')),
      d.exec.allowed_programs.some((/** @type {string} */ p) => ['sh', 'bash', 'zsh', 'fish'].includes(p)) ? Banner({ tone: 'warn', title: 'A shell is allowlisted', body: 'Workflows and commands can now run arbitrary shell scripts.' }) : null,
      h('div', { class: 'form-grid' }, num('Default timeout', d.exec, 'default_timeout_secs', ch, { suffix: 'seconds', min: 1 }), num('Max captured output', d.exec, 'max_output_bytes', ch, { suffix: 'bytes', min: 1024 }), num('Concurrent commands', d.exec, 'max_concurrent', ch, { min: 1 })),
    ]));
}

/** @param {any} ctx @param {any} c */
function pluginsSec(ctx, c) {
  R.plugins().catch(() => {}); R.permissions().catch(() => {});
  const table = region(ctx, ['plugins'], () => {
    const ps = res('plugins').data;
    if (!ps) return Skeleton({ lines: 4 });
    if (!ps.length) return EmptyState({ compact: true, icon: 'plugin', title: 'No plugins installed', actions: [Button({ label: 'Go to Plugins', size: 'sm', onClick: () => go('plugins') })] });
    return Table({ label: 'Plugin permissions', rows: ps, rowKey: (p) => p.name, columns: [
      { key: 'name', label: 'Plugin', sort: (p) => p.name, render: (p) => h('a', { href: href('plugins', p.name), style: { fontWeight: 500 } }, p.name) },
      { key: 'status', label: 'Status', render: (p) => StatusBadge(p.running ? 'running' : p.status) },
      { key: 'granted', label: 'Granted', render: (p) => p.granted.length ? h('span', { class: 'mono xs' }, p.granted.join(', ')) : h('span', { class: 'subtle' }, 'none') },
      { key: 'requested', label: 'Requested', render: (p) => h('span', { class: 'subtle xs' }, `${p.granted.length}/${p.manifest.permissions.length}`) },
      { key: 'actions', label: '', align: 'right', render: (p) => h('div', { class: 'row gap-1', style: { justifyContent: 'flex-end' } },
        Button({ label: 'Change', size: 'sm', icon: 'shield', disabled: !p.compatible, onClick: () => enableDialog(p) }),
        p.granted.length && p.enabled ? Button({ label: 'Revoke all', size: 'sm', variant: 'danger', onClick: async () => {
          if (!(await confirm({ title: `Revoke all permissions from ${p.name}?`, message: 'The plugin is restarted with no permissions; calls that need them will be denied.', danger: true, confirmLabel: 'Revoke' }))) return;
          await act('Revoke', () => post(`/plugins/${p.name}/enable`, { permissions: [] }), 'Permissions revoked'); refresh('plugins');
        } }) : null) },
    ] });
  });
  return h('div', { class: 'col gap-4' },
    Panel({ title: 'Granted permissions', sub: 'What each plugin may do through the host API', flush: true, body: table }),
    section('Plugin runtime', 'Isolation and resource limits for every plugin process', c, (d, ch) => [
      sw('Plugins enabled', d.plugins, 'enabled', ch),
      sw('Require OS sandbox', d.plugins, 'require_sandbox', ch, 'Recommended. Without bubblewrap, plugins are refused rather than run unconfined.'),
      !d.plugins.require_sandbox ? Banner({ tone: 'warn', title: 'Sandbox not required', body: 'If bubblewrap is unavailable, plugins will run with your user’s full file and network access.' }) : null,
      h('div', { class: 'form-grid' }, num('Request timeout', d.plugins, 'request_timeout_ms', ch, { suffix: 'ms', min: 100 }), num('Max restarts per 5 min', d.plugins, 'max_restarts', ch),
        num('Memory limit', d.plugins, 'memory_limit_mb', ch, { suffix: 'MB' }), num('CPU time limit', d.plugins, 'cpu_time_limit_secs', ch, { suffix: 'seconds' })),
      h('div', { class: 'field' }, h('span', { class: 'field-label' }, 'Catalog folders'), chipList(d.plugins.catalog_dirs, ch, '/absolute/path, press Enter', 'Catalog folders'), h('span', { class: 'hint' }, 'Local folders of plugin folders shown in Plugins → Catalog.')),
    ]),
    h('div', { class: 'row' }, Button({ label: 'Add catalog folder…', icon: 'plus', size: 'sm', variant: 'ghost', onClick: catalogDialog })));
}

/** @param {any} _ctx @param {any} c */
function notifications(_ctx, c) {
  return section('Notifications', 'Which events show a toast. Everything is still recorded in the notification center.', c, (d, ch) => [
    h('div', { class: 'list', style: { border: '1px solid var(--line)', borderRadius: 'var(--r-md)' } }, NOTIFY_KINDS.map(([k, l, desc]) => h('div', { class: 'list-row' },
      h('div', { class: 'grow col', style: { gap: '1px' } }, h('span', { class: 'primary' }, l), h('span', { class: 'secondary' }, desc)),
      Switch({ label: l, hideLabel: true, checked: d.ui.notify_on.includes(k), onChange: (v) => { d.ui.notify_on = v ? [...new Set([...d.ui.notify_on, k])] : d.ui.notify_on.filter((/** @type {string} */ x) => x !== k); ch(); } })))),
  ]);
}

/** @param {any} _ctx @param {any} c */
function shortcuts(_ctx, c) {
  return section('Keyboard shortcuts', 'Chords (Ctrl/⌘ + key) work everywhere; sequences like “g p” work outside text fields', c, (d, ch) => {
    const conflictBox = h('div');
    const tbody = h('div', { class: 'list', style: { border: '1px solid var(--line)', borderRadius: 'var(--r-md)' } });
    const draw = () => {
      const conflicts = keys.conflicts(d.ui.shortcuts);
      conflictBox.hidden = !conflicts.length; // an empty box would still take a flex gap
      replace(conflictBox, conflicts.length ? Banner({ tone: 'warn', title: 'Conflicting shortcuts', body: conflicts.map(g => g.map(a => /** @type {any} */ (ACTION_LABELS)[a] || a).join(' and ')).join('; ') }) : null);
      replace(tbody, Object.keys(d.ui.shortcuts).sort((a, b) => (/** @type {any} */ (ACTION_LABELS)[a] || a).localeCompare(/** @type {any} */ (ACTION_LABELS)[b] || b)).map(action => {
        const spec = d.ui.shortcuts[action];
        const clash = conflicts.some(g => g.includes(action));
        const rec = Button({ label: 'Record', size: 'sm', variant: 'ghost', icon: 'keyboard', onClick: (e) => recordInto(/** @type {HTMLElement} */ (e.currentTarget), action) });
        return h('div', { class: 'list-row' }, h('span', { class: 'primary grow' }, /** @type {any} */ (ACTION_LABELS)[action] || action),
          clash ? Badge('conflict', 'warn', 'alert') : null, h('span', { style: { minWidth: '110px', textAlign: 'right' } }, Kbd(spec)), rec,
          spec !== /** @type {any} */ (DEFAULT_SHORTCUTS)[action] && /** @type {any} */ (DEFAULT_SHORTCUTS)[action] ? IconButton({ icon: 'retry', label: 'Reset to default', size: 'sm', onClick: () => { d.ui.shortcuts[action] = /** @type {any} */ (DEFAULT_SHORTCUTS)[action]; ch(); draw(); } }) : null);
      }));
    };
    /** Capture the next key combination (Esc cancels). @param {HTMLElement} btn @param {string} action */
    const recordInto = (btn, action) => {
      btn.textContent = 'Press keys…'; btn.setAttribute('aria-live', 'assertive');
      const seq = /** @type {string[]} */ ([]); let t = 0;
      const finish = (/** @type {string} */ spec) => { document.removeEventListener('keydown', on, true); if (spec) { d.ui.shortcuts[action] = spec; ch(); } draw(); };
      const on = (/** @type {KeyboardEvent} */ e) => {
        e.preventDefault(); e.stopPropagation();
        if (e.key === 'Escape') { finish(''); return; }
        const spec = keys.specFromEvent(e); if (!spec) return;
        if (spec.includes('+')) { finish(spec); return; }
        seq.push(spec); clearTimeout(t); btn.textContent = seq.join(' ') + ' …';
        if (seq.length >= 2) finish(seq.join(' ')); else t = window.setTimeout(() => finish(seq.join(' ')), 900);
      };
      document.addEventListener('keydown', on, true);
    };
    draw();
    return [conflictBox, tbody, h('p', { class: 'subtle xs' }, 'Record captures a chord (with Ctrl/⌘/Alt) or up to two plain keys as a sequence. Esc cancels.')];
  });
}

/** @param {any} ctx @param {any} c */
function data(ctx, c) {
  const diag = region(ctx, ['diag'], () => {
    const r = res('diag');
    if (!r.data) return r.status === 'error' ? ErrorState(r.error, loadDiag) : Skeleton({ lines: 5 });
    const d = r.data.db;
    return h('div', { class: 'col gap-3' }, KeyValue([['Database', h('span', { class: 'mono xs' }, d.path)], ['Size', `${bytes(d.bytes)} + ${bytes(d.wal_bytes)} write-ahead log`], ['Schema', `v${d.schema_version}`], ['Integrity', d.quick_check === 'ok' ? Badge('ok', 'ok', 'check') : Badge(d.quick_check, 'err')]]),
      h('div', { class: 'grid g-metrics' }, Object.entries(d.rows).map(([k, v]) => h('div', { class: 'metric', style: { padding: '10px 12px' } }, h('div', { class: 'm-label' }, k.replace(/_/g, ' ')), h('div', { class: 'm-value', style: { fontSize: 'var(--text-lg)' } }, int(/** @type {number} */ (v)))))));
  });
  const loadDiag = () => import('../core/store.js').then(m => m.load('diag', () => api('/diagnostics'), { force: true })).catch(() => {});
  loadDiag();
  const maint = (/** @type {string} */ action, /** @type {string} */ label, /** @type {string} */ msg, /** @type {boolean} */ danger) => h('div', { class: 'list-row' }, h('div', { class: 'grow col', style: { gap: '1px' } }, h('span', { class: 'primary' }, label), h('span', { class: 'secondary', style: { whiteSpace: 'normal' } }, msg)),
    Button({ label: label.split(' ')[0], size: 'sm', variant: danger ? 'danger' : 'secondary', onClick: async () => {
      if (danger && !(await confirm({ title: `${label}?`, message: msg + ' This cannot be undone.', danger: true, confirmLabel: label.split(' ')[0] }))) return;
      const r = /** @type {any} */ (await act(label, () => post('/maintenance', { action })));
      toast({ title: label, message: r.message, kind: 'ok' }); loadDiag(); refresh('tasks');
    } }));
  const backups = h('div', null, Skeleton({ lines: 3 }));
  api('/config/backups').then((/** @type {any} */ list) => replace(backups, list.length ? h('div', { class: 'list' }, list.slice(0, 10).map((/** @type {string} */ b) => {
    const ts = Number(b.match(/(\d{10,})/)?.[1] || 0);
    return h('div', { class: 'list-row' }, icon('file', { size: 14 }), h('span', { class: 'mono xs grow' }, b), h('span', { class: 'secondary' }, ts ? `${dateTime(ts)} · ${ago(ts)}` : ''),
      Button({ label: 'Restore', size: 'sm', onClick: async () => {
        if (!(await confirm({ title: 'Restore this configuration?', message: `Settings are replaced with ${b}. The current configuration is backed up first.`, confirmLabel: 'Restore' }))) return;
        await act('Restore', () => post('/config/restore', { name: b }), 'Configuration restored'); refresh('config');
      } }));
  })) : EmptyState({ compact: true, title: 'No backups yet', message: 'A backup is written before every settings change.' }))).catch(e => replace(backups, ErrorState(e)));
  const exportCfg = () => {
    const blob = new Blob([JSON.stringify(c, null, 2)], { type: 'application/json' });
    const a = h('a', { href: URL.createObjectURL(blob), download: `forge-config-${new Date().toISOString().slice(0, 10)}.json` });
    document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    toast({ title: 'Configuration exported', kind: 'ok' });
  };
  return h('div', { class: 'col gap-4' },
    Panel({ title: 'Storage', sub: 'Local SQLite database (WAL mode)', actions: [IconButton({ icon: 'refresh', label: 'Refresh storage stats', size: 'sm', onClick: loadDiag })], body: diag }),
    Panel({ title: 'Maintenance', sub: 'Every action is recorded in the audit log', flush: true, body: h('div', { class: 'list' },
      maint('vacuum', 'Compact database', 'Checkpoints the write-ahead log and reclaims free space. Safe at any time.', false),
      maint('clear_task_history', 'Clear command history', 'Deletes finished command and task runs (running ones are kept).', true),
      maint('clear_events', 'Clear event history', 'Deletes the persisted event log (notification history comes from it).', true),
      maint('clear_resolved_anomalies', 'Clear resolved anomalies', 'Deletes anomalies that are no longer active.', true)) }),
    Panel({ title: 'Configuration backups', sub: 'Written automatically before each change (last 10 kept)', flush: true, actions: [Button({ label: 'Export current', icon: 'download', size: 'sm', onClick: exportCfg })], body: backups }));
}

/** @param {any} ctx @param {any} _c */
function diagnostics(ctx, _c) {
  const load = () => import('../core/store.js').then(m => m.load('diag', () => api('/diagnostics'), { force: true })).catch(() => {});
  load();
  const info = region(ctx, ['diag'], () => {
    const r = res('diag');
    if (!r.data) return r.status === 'error' ? ErrorState(r.error, load) : Skeleton({ lines: 6 });
    const d = r.data;
    const tool = (/** @type {string|null} */ v, /** @type {string} */ missing) => v ? h('span', { class: 'mono xs' }, v) : h('span', { class: 'warn-fg' }, missing);
    return h('div', { class: 'col gap-4' },
      d.recovery?.length ? Banner({ tone: 'warn', title: 'Recovered at startup', body: h('ul', { style: { margin: 0, paddingLeft: '18px' } }, d.recovery.map((/** @type {string} */ x) => h('li', null, x))) }) : null,
      d.events_dropped ? Banner({ tone: 'warn', title: `${d.events_dropped} events were not persisted`, body: 'The persistence queue overflowed during a burst. Live updates were unaffected.' }) : null,
      h('div', { class: 'grid g-2' },
        Panel({ title: 'Application', body: KeyValue([['Version', d.version], ['Uptime', duration(d.uptime_ms)], ['Data directory', h('span', { class: 'mono xs' }, d.data_dir)], ['Config file', h('span', { class: 'mono xs' }, d.config_path)],
          ['Database', `schema v${d.db.schema_version} · ${bytes(d.db.bytes)} · integrity ${d.db.quick_check}`]]) }),
        Panel({ title: 'Environment', body: KeyValue([['OS', `${d.os.family} ${d.os.kernel || ''} (${d.os.arch})`], ['git', tool(d.tools.git, 'not found — git features disabled')],
          ['bubblewrap', tool(d.tools.bubblewrap, 'not found — plugins blocked')], ['Sandbox usable', d.tools.sandbox_usable ? Badge('yes', 'ok', 'check') : Badge('no', 'warn', 'alert')], ['python3', tool(d.tools.python3, 'not found — Python plugins cannot run')]]) })),
      h('div', { class: 'row' }, Button({ label: 'Copy diagnostics report', icon: 'copy', size: 'sm', onClick: () => navigator.clipboard?.writeText(JSON.stringify(d, null, 2)).then(() => toast({ title: 'Diagnostics copied', kind: 'ok' }), () => toast({ title: 'Clipboard unavailable', kind: 'warn' })) }),
        Button({ label: 'Re-run checks', icon: 'refresh', size: 'sm', variant: 'ghost', onClick: load })));
  });
  let outcome = '';
  let q = '';
  const auditBox = h('div', null, Skeleton({ lines: 6 }));
  const loadAudit = () => api('/audit?limit=300').then((/** @type {any} */ rows) => {
    const shown = rows.filter((/** @type {any} */ r) => (!outcome || r.outcome === outcome) && (!q || `${r.actor} ${r.action} ${JSON.stringify(r.detail)}`.toLowerCase().includes(q.toLowerCase())));
    replace(auditBox, Table({ label: 'Security audit log', rows: shown, rowKey: (r) => `${r.ts}-${r.action}-${r.actor}`, maxHeight: '420px', sort: { key: 'ts', dir: 'desc' },
      empty: EmptyState({ compact: true, icon: 'shield', title: 'No audit entries match' }),
      columns: [
        { key: 'ts', label: 'Time', sort: (r) => r.ts, render: (r) => h('span', { class: 'subtle xs' }, dateTime(r.ts)) },
        { key: 'outcome', label: 'Outcome', sort: (r) => r.outcome, render: (r) => r.outcome === 'denied' ? Badge('denied', 'err', 'lock') : Badge(r.outcome, 'ok', 'check') },
        { key: 'actor', label: 'Actor', sort: (r) => r.actor, render: (r) => h('span', { class: 'mono xs' }, r.actor) },
        { key: 'action', label: 'Action', sort: (r) => r.action, render: (r) => h('span', { class: 'mono xs' }, r.action) },
        { key: 'detail', label: 'Detail', render: (r) => h('span', { class: 'mono xs subtle', title: JSON.stringify(r.detail) }, JSON.stringify(r.detail)) },
      ] }));
  }).catch(e => replace(auditBox, ErrorState(e, loadAudit)));
  loadAudit();
  return h('div', { class: 'col gap-4' }, info,
    Panel({ title: 'Security audit log', sub: 'Command runs, plugin grants and denials, loop-guard interventions, configuration changes', flush: true,
      actions: [SearchField({ placeholder: 'Filter', label: 'Filter audit log', width: '180px', onInput: (v) => { q = v; loadAudit(); } }),
        Select({ label: 'Outcome', value: '', options: [{ value: '', label: 'All outcomes' }, { value: 'denied', label: 'Denied only' }, { value: 'allowed', label: 'Allowed only' }], onChange: (v) => { outcome = v; loadAudit(); } })], body: auditBox }));
}
