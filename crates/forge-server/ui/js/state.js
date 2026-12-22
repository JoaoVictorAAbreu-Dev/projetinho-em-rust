// @ts-check
/**
 * Application state: typed loaders for every backend resource, workspace selection,
 * config persistence, and the notification feed. Views read through here so data
 * flows one way: API → store → view.
 */
import { api, put, post } from './core/api.js';
import { store, load, refresh, res, local } from './core/store.js';
import * as live from './core/live.js';

/** Resource keys + loaders. */
export const R = {
  status: () => load('status', () => api('/status'), { maxAge: 2000 }),
  config: () => load('config', () => api('/config')),
  projects: () => load('projects', () => api('/projects')),
  categories: () => load('categories', () => api('/categories')),
  workflows: () => load('workflows', () => api('/workflows')),
  plugins: () => load('plugins', () => api('/plugins')),
  catalog: () => load('catalog', () => api('/plugins/catalog')),
  permissions: () => load('permissions', () => api('/plugins/permissions'), { maxAge: 3_600_000 }),
  tasks: () => load('tasks', () => api('/tasks?limit=200')),
  runs: () => load('runs', () => api('/runs?limit=100')),
  anomalies: () => load('anomalies', () => api('/system/anomalies')),
  diagnosticsSys: () => load('sysdiag', () => api('/system/diagnostics')),
  current: () => load('current', () => api('/system/current'), { maxAge: 1500 }),
  automationAnalytics: (/** @type {number} */ days) => load('an-auto-' + days, () => api(`/analytics/automation?days=${days}`), { maxAge: 15_000 }),
  projectAnalytics: (/** @type {number} */ days) => load('an-proj-' + days, () => api(`/analytics/projects?days=${days}`), { maxAge: 60_000 }),
};
export { res, refresh, store };

/** @returns {any} */ export const cfg = () => res('config').data?.config;

/** Persist a config change (validated server-side); returns the saved config. @param {(c: any) => void} mutate */
export async function saveConfig(mutate) {
  const next = structuredClone(cfg());
  mutate(next);
  const saved = await put('/config', next);
  store.set('config', { status: 'ready', data: { ...res('config').data, config: saved }, error: null, at: Date.now() });
  return saved;
}

// ------------------------------------------------------------------ persistent UI state
/** Interface state kept by the core (`/api/ui-state`). Browser storage alone does not
 * survive a relaunch: the local server binds a new port each time, and storage is
 * per-origin. Writes go to both (local for instant reloads), the core write debounced. */
const uiCache = /** @type {Record<string, any>} */ ({});
const uiTimers = /** @type {Record<string, number>} */ ({});
export const uiState = {
  async load() { try { Object.assign(uiCache, await api('/ui-state')); } catch { /* older core or offline: fall back to local */ } },
  /** @param {string} k @param {any} d */ get: (k, d) => (k in uiCache ? uiCache[k] : local.get(k, d)),
  /** @param {string} k @param {any} v */
  set(k, v) {
    local.set(k, v);
    if (JSON.stringify(uiCache[k]) === JSON.stringify(v)) return;
    uiCache[k] = v;
    clearTimeout(uiTimers[k]);
    uiTimers[k] = window.setTimeout(() => put(`/ui-state/${encodeURIComponent(k)}`, v).catch(() => {}), 400);
  },
};

// ------------------------------------------------------------------ workspaces
/** Workspace = a configured root folder. Selection is a per-device preference. */
export const workspace = {
  /** @returns {string} '' = all */ get: () => store.get('workspace') ?? uiState.get('workspace', ''),
  /** @param {string} root */ set(root) { uiState.set('workspace', root); store.set('workspace', root); },
  /** @returns {string[]} */ roots: () => cfg()?.workspace?.roots || [],
  /** @param {string} p */ contains(p) { const w = workspace.get(); return !w || p === w || p.startsWith(w.endsWith('/') ? w : w + '/'); },
  /** @param {string} path */ async add(path) { const r = await post('/workspaces', { path }); await refresh('config'); return /** @type {any} */ (r).path; },
  /** @param {string} path */ async remove(path) { await api('/workspaces', { method: 'DELETE', body: { path } }); if (workspace.get() === path) workspace.set(''); await refresh('config'); },
};

/** Projects visible in the selected workspace (missing projects excluded). @returns {any[]} */
export const visibleProjects = () => (res('projects').data || []).filter((/** @type {any} */ p) => !p.missing && workspace.contains(p.path));

// ------------------------------------------------------------------ notifications
/** @typedef {{ id: string, kind: string, title: string, message: string, level: 'info'|'ok'|'warn'|'err', ts: number, href?: string }} Note */

const NOTE_KINDS = ['notification', 'system.anomaly', 'plugin.crashed', 'plugin.quarantined', 'automation.run.finished', 'task.finished', 'automation.guard', 'automation.run.recovered'];

/** Translate an event into a notification (or null if not noteworthy). @param {import('./core/live.js').ForgeEvent} e @returns {Note | null} */
export function toNote(e) {
  const p = e.payload || {};
  const id = e.id || `${e.kind}-${e.ts}`;
  switch (true) {
    case e.kind === 'notification': return { id, kind: e.kind, title: p.title || 'Notification', message: p.message || '', level: p.level === 'error' ? 'err' : p.level === 'warning' ? 'warn' : 'info', ts: e.ts, href: p.run_id ? `#/automations/run/${p.run_id}` : undefined };
    case e.kind === 'system.anomaly': return { id, kind: e.kind, title: 'System anomaly', message: p.message || p.kind, level: p.severity === 'critical' ? 'err' : 'warn', ts: e.ts, href: '#/system' };
    case e.kind === 'plugin.crashed': return { id, kind: e.kind, title: `Plugin ${p.name} crashed`, message: p.reason || '', level: 'err', ts: e.ts, href: `#/plugins/${p.name}` };
    case e.kind === 'plugin.quarantined': return { id, kind: e.kind, title: `Plugin ${p.name} quarantined`, message: 'Crashed repeatedly; restart it manually after investigating.', level: 'err', ts: e.ts, href: `#/plugins/${p.name}` };
    case e.kind === 'automation.run.finished' && p.status === 'failed': return { id, kind: e.kind, title: 'Workflow run failed', message: p.error || '', level: 'err', ts: e.ts, href: `#/automations/run/${p.run_id}` };
    case e.kind === 'automation.run.recovered': return { id, kind: e.kind, title: 'Workflow run recovered after restart', message: p.message || p.action, level: 'warn', ts: e.ts, href: `#/automations/run/${p.run_id}` };
    case e.kind === 'task.finished' && p.status !== 'succeeded': return { id, kind: e.kind, title: `Command ${p.status}`, message: p.label || '', level: p.status === 'cancelled' ? 'info' : 'err', ts: e.ts, href: `#/commands/${p.run_id}` };
    case e.kind.startsWith('automation.guard'): return { id, kind: e.kind, title: 'Automation loop guard', message: p.message || '', level: 'warn', ts: e.ts, href: p.workflow_id ? `#/automations/${p.workflow_id}` : undefined };
    default: return null;
  }
}

export const notes = {
  /** @returns {Note[]} */ all: () => store.get('notes') || [],
  /** @param {Note} n */ push(n) { store.update('notes', (l = []) => (l.some((/** @type {Note} */ x) => x.id === n.id) ? l : [n, ...l].slice(0, 300))); },
  lastSeen: () => store.get('notesSeen') ?? local.get('notesSeen', 0),
  markAllRead() { const t = Date.now(); local.set('notesSeen', t); store.set('notesSeen', t); },
  unread: () => notes.all().filter(n => n.ts > notes.lastSeen()).length,
  /** Load durable history once at boot. */
  async init() {
    // First launch: existing history is not "unread" — start caught up.
    if (local.get('notesSeen', null) == null) { local.set('notesSeen', Date.now()); store.set('notesSeen', Date.now()); }
    const evs = await api('/events?limit=400').catch(() => []);
    const list = /** @type {any[]} */ (evs).filter(e => NOTE_KINDS.some(k => e.kind.startsWith(k))).map(toNote).filter(Boolean);
    store.set('notes', list);
  },
};

/** Whether an event kind should raise a toast (Settings → Notifications). @param {string} kind */
export const toastEnabled = (kind) => (cfg()?.ui?.notify_on || []).some((/** @type {string} */ k) => kind.startsWith(k));

// ------------------------------------------------------------------ live output
/** @type {Map<string, string[]>} */
export const outputs = new Map();
const MAX_LINES = 5000;
/** @param {string} id @param {string} line */
function appendOutput(id, line) {
  let buf = outputs.get(id);
  if (!buf) { buf = []; outputs.set(id, buf); if (outputs.size > 50) outputs.delete(/** @type {string} */ (outputs.keys().next().value)); }
  buf.push(line);
  if (buf.length > MAX_LINES) buf.splice(0, buf.length - MAX_LINES);
}

// ------------------------------------------------------------------ live wiring
let wired = false;
/** Keep resources fresh from the event stream (debounced per resource). */
export function wireLive() {
  if (wired) return; wired = true;
  /** @type {Record<string, number>} */ const timers = {};
  const soon = (/** @type {string} */ key, ms = 300) => { clearTimeout(timers[key]); timers[key] = window.setTimeout(() => refresh(key), ms); };
  live.on('project.', () => soon('projects'));
  live.on('workspace.scan.completed', () => { soon('projects', 50); soon('categories'); });
  live.on('automation.', (e) => { if (!e.kind.startsWith('automation.step.output')) { soon('workflows'); soon('runs'); } });
  // Finished runs change analytics; refresh any range that has been loaded (no-op otherwise).
  live.on('automation.run.finished', () => { for (const d of [7, 14, 30, 90]) soon('an-auto-' + d, 400); });
  live.on('plugin.', () => { soon('plugins'); soon('catalog'); });
  live.on('task.started', () => soon('tasks', 50));
  live.on('task.finished', () => soon('tasks', 50));
  live.on('config.changed', () => soon('config', 50));
  live.on('system.anomaly', () => soon('anomalies'));
  // Live command/step output, buffered per run (bounded) so it survives navigation.
  live.on('task.output', (e) => appendOutput(e.payload.run_id, e.payload.line));
  live.on('automation.step.output', (e) => appendOutput(e.payload.run_id, e.payload.line));
  live.on('metrics.sample', (e) => {
    store.set('sample', e.payload);
    store.update('liveSamples', (l = []) => { const n = [...l, e.payload]; return n.length > 600 ? n.slice(-600) : n; });
  });
}
