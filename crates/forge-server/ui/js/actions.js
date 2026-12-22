// @ts-check
/** Application-wide actions used by the shell, command palette, shortcuts and views. */
import { h, replace } from './core/dom.js';
import { post } from './core/api.js';
import { navigate } from './core/router.js';
import { local } from './core/store.js';
import { dialog, drawer, toast, act } from './ui/overlay.js';
import { Input, Button, Badge, EmptyState, Segmented } from './ui/components.js';
import { icon } from './core/icons.js';
import { ago, shortPath } from './core/format.js';
import { R, cfg, saveConfig, workspace, notes, store, refresh } from './state.js';

export const go = (/** @type {string} */ path) => navigate(path);

export async function scanWorkspace() {
  try {
    toast({ title: 'Scanning workspace…', timeout: 2000 });
    const r = /** @type {any} */ (await post('/scan'));
    toast({ title: 'Scan complete', message: `${r.found} projects · ${r.new} new · ${r.missing} missing · ${r.duration_ms} ms`, kind: 'ok' });
    refresh('projects');
    return r;
  } catch (e) {
    toast({ title: /** @type {any} */ (e).status === 409 ? 'A scan is already running' : 'Scan failed', message: /** @type {Error} */ (e).message, kind: /** @type {any} */ (e).status === 409 ? 'warn' : 'err' });
  }
}

/** Ctrl/⌘+Shift+N — a workspace is a root folder whose projects FORGE discovers. */
export function addWorkspaceDialog() {
  const input = Input({ label: 'Folder', placeholder: '~/code  or  /home/you/projects', id: 'ws-path', mono: true,
    hint: 'FORGE scans this folder (up to the configured depth) for git repositories and build manifests.' });
  dialog({
    title: 'Add workspace', initialFocus: '#ws-path',
    body: h('div', { class: 'col gap-3' }, input),
    actions: [{ label: 'Add & scan', variant: 'primary', icon: 'plus', onClick: async () => {
      const v = /** @type {HTMLInputElement} */ (document.getElementById('ws-path')).value.trim();
      if (!v) throw new Error('Enter a folder path');
      const path = await workspace.add(v);
      workspace.set(path);
      const r = await scanWorkspace();
      toast({ title: 'Workspace added', message: `${shortPath(path)}${r ? ` · ${r.found} projects in total` : ''}`, kind: 'ok' });
      go('projects');
      return true;
    } }],
  });
}

export function applyTheme(/** @type {string} */ t) {
  const eff = t === 'system' ? (matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark') : t;
  document.documentElement.dataset.theme = eff;
  local.set('theme', t);
}
export function applyDensity(/** @type {string} */ d) { document.documentElement.dataset.density = d; }

export async function toggleTheme() {
  const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
  applyTheme(next);
  await saveConfig(c => { c.ui.theme = next; }).catch(e => toast({ title: 'Theme not saved', message: e.message, kind: 'err' }));
}

export async function toggleSidebar() {
  const app = document.querySelector('.app'); if (!app) return;
  const collapsed = app.getAttribute('data-collapsed') !== 'true';
  app.setAttribute('data-collapsed', String(collapsed));
  local.set('sidebar', collapsed);
  await saveConfig(c => { c.ui.sidebar_collapsed = collapsed; }).catch(() => {});
}

/** Notification center (drawer). */
export function openNotifications() {
  let filter = 'all';
  const listEl = h('div', { class: 'list' });
  const FILTERS = { all: () => true, alerts: (/** @type {any} */ n) => n.level === 'err' || n.level === 'warn', automation: (/** @type {any} */ n) => n.kind.startsWith('automation'), system: (/** @type {any} */ n) => n.kind.startsWith('system') || n.kind.startsWith('plugin') };
  const seen = notes.lastSeen();
  const draw = () => {
    const items = notes.all().filter(/** @type {any} */ (FILTERS)[filter]);
    replace(listEl, items.length ? items.map(n => {
      const row = h(n.href ? 'a' : 'div', { class: 'list-row', href: n.href, style: { alignItems: 'flex-start', paddingTop: '10px', paddingBottom: '10px' }, onclick: () => d.close() },
        h('span', { class: `${{ err: 'err', warn: 'warn', ok: 'ok', info: 'info' }[n.level]}-fg`, style: { marginTop: '1px' } }, icon({ err: 'alertCircle', warn: 'alert', ok: 'checkCircle', info: 'info' }[n.level], { label: n.level })),
        h('div', { class: 'grow col', style: { gap: '2px' } }, h('div', { class: 'row' }, h('span', { class: 'primary grow ellipsis' }, n.title), n.ts > seen ? Badge('New', 'accent') : null),
          n.message ? h('div', { class: 'secondary', style: { whiteSpace: 'normal', overflowWrap: 'anywhere' } }, n.message.slice(0, 240)) : null,
          h('div', { class: 'secondary' }, ago(n.ts))));
      return row;
    }) : EmptyState({ icon: 'bell', title: 'You’re all caught up', message: 'Failures, anomalies, plugin crashes and workflow notifications appear here.', compact: true }));
  };
  const head = h('div', { class: 'row', style: { padding: '10px 16px', borderBottom: '1px solid var(--line)' } },
    Segmented({ label: 'Filter notifications', value: filter, onChange: (v) => { filter = v; draw(); }, options: [{ value: 'all', label: 'All' }, { value: 'alerts', label: 'Alerts' }, { value: 'automation', label: 'Automation' }, { value: 'system', label: 'System' }] }));
  const d = drawer({ label: 'Notifications', title: 'Notifications', body: h('div', null, head, listEl),
    actions: [Button({ label: 'Mark all read', size: 'sm', variant: 'ghost', onClick: () => { notes.markAllRead(); draw(); } })], onClose: () => notes.markAllRead() });
  draw();
}

/** Run a discovered task of a project and jump to its live output. @param {number} projectId @param {string} taskId */
export async function runTask(projectId, taskId) {
  const r = /** @type {any} */ (await act('Run task', () => post(`/projects/${projectId}/run`, { task_id: taskId })));
  refresh('tasks');
  go(`commands/${r.run_id}`);
}

/** Trigger a workflow and open its run. @param {string} id */
export async function runWorkflow(id) {
  const r = /** @type {any} */ (await act('Run workflow', () => post(`/workflows/${id}/run`, { params: {} })));
  refresh('runs');
  go(`automations/run/${r.run_id}`);
}

export { R, cfg, store };
