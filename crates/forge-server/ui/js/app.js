// @ts-check
/** FORGE frontend entry: shell, routing, palette, shortcuts, boot. */
import { h, replace, announce } from './core/dom.js';
import { icon, brandMark } from './core/icons.js';
import { current, navigate, href } from './core/router.js';
import { setUnauthorizedHandler } from './core/api.js';
import { local } from './core/store.js';
import * as keys from './core/keys.js';
import * as live from './core/live.js';
import { percent, pct, shortPath } from './core/format.js';
import { IconButton, Kbd, EmptyState, Button } from './ui/components.js';
import { menu, toast, modalOpen, tooltip, confirm } from './ui/overlay.js';
import { openPalette, paletteOpen } from './ui/palette.js';
import { R, res, store, cfg, workspace, notes, toNote, toastEnabled, wireLive, visibleProjects, uiState } from './state.js';
import { go, scanWorkspace, addWorkspaceDialog, toggleTheme, toggleSidebar, openNotifications, applyTheme, applyDensity, runTask, runWorkflow } from './actions.js';

import dashboard from './views/dashboard.js';
import projects from './views/projects.js';
import project from './views/project.js';
import commands from './views/commands.js';
import automations from './views/automations.js';
import studio from './views/studio.js';
import run from './views/run.js';
import system from './views/system.js';
import plugins from './views/plugins.js';
import plugin from './views/plugin.js';
import settings from './views/settings.js';
import search from './views/search.js';

/** @typedef {{ crumbs: { label: string, href?: string }[], actions?: Node[] }} Header */
/** @typedef {{ route: import('./core/router.js').Route, setHeader: (h: Header) => void, on: (keys: string|string[], fn: Function) => void, live: (prefix: string, fn: (e: any) => void) => void, every: (ms: number, fn: () => void) => void, onCleanup: (fn: () => void) => void }} Ctx */

const NAV = [
  { id: 'overview', label: 'Overview', icon: 'overview', sc: 'goto.dashboard' },
  { id: 'projects', label: 'Projects', icon: 'projects', sc: 'goto.projects', count: () => visibleProjects().length },
  { id: 'commands', label: 'Command Center', icon: 'terminal', sc: 'goto.commands', count: () => (res('tasks').data || []).filter((/** @type {any} */ t) => t.status === 'running').length || null, live: true },
  { id: 'automations', label: 'Automation Studio', icon: 'workflow', sc: 'goto.automations', count: () => res('status').data?.counts?.active_runs || null, live: true },
  { id: 'system', label: 'System', icon: 'activity', sc: 'goto.system' },
  { id: 'plugins', label: 'Plugins', icon: 'plugin', sc: 'goto.plugins', count: () => (res('plugins').data || []).filter((/** @type {any} */ p) => ['quarantined', 'error', 'tampered'].includes(p.status)).length || null, alert: true },
];

/** Route table → view + section id (for nav highlighting). */
function resolve(/** @type {string[]} */ seg) {
  const [a, b] = seg;
  if (!a || a === 'overview') return { view: dashboard, nav: 'overview' };
  if (a === 'projects') return { view: b ? project : projects, nav: 'projects' };
  if (a === 'commands') return { view: commands, nav: 'commands' };
  if (a === 'automations') return { view: b === 'run' ? run : b ? studio : automations, nav: 'automations' };
  if (a === 'system') return { view: system, nav: 'system' };
  if (a === 'plugins') return { view: b ? plugin : plugins, nav: 'plugins' };
  if (a === 'settings') return { view: settings, nav: 'settings' };
  if (a === 'search') return { view: search, nav: 'projects' };
  return { view: null, nav: '' };
}

// ------------------------------------------------------------------ shell
const shell = {
  app: h('div', { class: 'app', 'data-collapsed': String(local.get('sidebar', false)) }),
  nav: h('nav', { class: 'sb-section', 'aria-label': 'Main' }),
  wsSlot: h('div', { class: 'sb-section', style: { paddingTop: '10px' } }),
  foot: h('div', { class: 'sb-foot' }),
  crumbs: h('nav', { class: 'crumbs', 'aria-label': 'Breadcrumb' }),
  actions: h('div', { class: 'topbar-actions' }),
  content: h('main', { class: 'content', id: 'main', tabindex: '-1' }),
  bell: /** @type {HTMLElement | null} */ (null),
};

function buildShell() {
  const sidebar = h('aside', { class: 'sidebar', 'aria-label': 'Sidebar' },
    h('div', { class: 'sb-head' }, h('a', { class: 'brand', href: '#/overview', 'aria-label': 'FORGE overview' }, brandMark(), h('span', { class: 'brand-word' }, 'FORGE')),
      h('div', { class: 'spacer hide-collapsed' }), h('span', { class: 'hide-collapsed' }, IconButton({ icon: 'sidebar', label: 'Collapse sidebar', kbd: cfg()?.ui?.shortcuts?.['toggle.sidebar'], size: 'sm', onClick: toggleSidebar }))),
    h('div', { class: 'sb-scroll' }, shell.wsSlot, h('div', { class: 'sb-label caps' }, 'Workspace'), shell.nav),
    shell.foot);
  const searchBtn = h('button', { type: 'button', class: 'global-search', 'aria-label': 'Search projects, commands and settings', onclick: () => openCommandPalette() },
    icon('search'), h('span', { class: 'label grow', style: { textAlign: 'left' } }, 'Search or run a command…'), Kbd(cfg()?.ui?.shortcuts?.palette || 'mod+k'));
  shell.bell = IconButton({ icon: 'bell', label: 'Notifications', kbd: cfg()?.ui?.shortcuts?.notifications, onClick: () => { openNotifications(); setTimeout(syncBell, 50); } });
  const topbar = h('header', { class: 'topbar' }, shell.crumbs, h('div', { class: 'spacer' }), shell.actions, h('div', { class: 'divider', style: { width: '1px', height: '20px', margin: '0 4px' } }),
    searchBtn, shell.bell, IconButton({ icon: 'settings', label: 'Settings & preferences', kbd: cfg()?.ui?.shortcuts?.['goto.settings'], onClick: () => go('settings') }));
  replace(shell.app, sidebar, h('div', { class: 'main' }, h('a', { class: 'sr-only', href: '#main', onclick: (/** @type {Event} */ e) => { e.preventDefault(); shell.content.focus(); } }, 'Skip to content'), topbar, shell.content));
  replace(document.body, shell.app, h('div', { class: 'toasts', id: 'toasts', 'aria-live': 'polite' }), h('div', { id: 'sr-live', class: 'sr-only', 'aria-live': 'polite' }));
}

function drawWorkspace() {
  const roots = workspace.roots(); const sel = workspace.get();
  const name = sel ? sel.split('/').filter(Boolean).pop() : 'All workspaces';
  const btn = h('button', { type: 'button', class: 'nav-item', 'aria-haspopup': 'menu', 'aria-label': `Workspace: ${name}`, style: { border: '1px solid var(--line)', background: 'var(--bg-surface)', height: '34px' } },
    icon('layers', { class: 'ico' }), h('span', { class: 'label' }, name), h('span', { class: 'meta hide-collapsed' }, icon('chevronDown', { size: 13 })));
  tooltip(btn, sel ? shortPath(sel) : `${roots.length} workspace root${roots.length === 1 ? '' : 's'}`);
  btn.addEventListener('click', () => menu(btn.getBoundingClientRect(), [
    { group: 'Switch workspace' },
    { label: 'All workspaces', hint: String((res('projects').data || []).filter((/** @type {any} */ p) => !p.missing).length), checked: !sel, onSelect: () => workspace.set('') },
    ...roots.map((/** @type {string} */ r) => ({ label: r.split('/').filter(Boolean).pop() || r, hint: shortPath(r), checked: sel === r, onSelect: () => workspace.set(r) })),
    'sep',
    { label: 'Add workspace…', icon: 'plus', hint: keys.label(cfg()?.ui?.shortcuts?.['workspace.new'] || ''), onSelect: addWorkspaceDialog },
    { label: 'Manage workspaces', icon: 'settings', onSelect: () => go('settings/workspaces') },
  ], { label: 'Workspaces', returnFocus: btn }));
  replace(shell.wsSlot, btn);
}

function drawNav() {
  const active = resolve(current().segments).nav;
  replace(shell.nav, NAV.map(n => {
    const c = n.count?.();
    const el = h('a', { class: 'nav-item', href: href(n.id), 'aria-current': active === n.id ? 'page' : null },
      icon(n.icon, { class: 'ico' }), h('span', { class: 'label' }, n.label),
      c ? (n.alert ? h('span', { class: 'meta', style: { color: 'var(--err)' }, 'aria-label': `${c} need attention` }, '●' + c) : n.live ? h('span', { class: 'meta row gap-1' }, h('span', { class: 'dot live pulse', 'aria-hidden': 'true' }), c) : h('span', { class: 'meta' }, c)) : null);
    tooltip(el, n.label, cfg()?.ui?.shortcuts?.[n.sc]);
    return el;
  }));
}

function drawFoot() {
  const sample = store.get('sample') || res('current').data?.sample;
  const ws = store.get('ws');
  const st = res('status').data;
  const settingsActive = resolve(current().segments).nav === 'settings';
  const conn = h('div', { class: 'nav-item', style: { cursor: 'default', height: 'auto', padding: '6px 8px', alignItems: 'flex-start' }, role: 'status', 'aria-label': ws === 'open' ? 'Connected to FORGE core' : 'Disconnected from FORGE core — reconnecting' },
    h('span', { class: ['dot', ws === 'open' ? 'live' : 'err'].join(' '), style: { marginTop: '5px' } }),
    h('div', { class: 'label col', style: { gap: '0' } },
      h('span', { class: 'xs', style: { color: 'var(--fg-muted)' } }, ws === 'open' ? 'Core connected' : 'Reconnecting…'),
      sample ? h('span', { class: 'xs subtle num' }, `CPU ${percent(sample.cpu)} · RAM ${percent(pct(sample.mem_used, sample.mem_total))}`) : null,
      st ? h('span', { class: 'xs subtle' }, `v${st.version} · schema ${st.schema_version}`) : null));
  replace(shell.foot,
    h('a', { class: 'nav-item', href: '#/settings', 'aria-current': settingsActive ? 'page' : null }, icon('settings', { class: 'ico' }), h('span', { class: 'label' }, 'Settings')),
    conn);
}

function syncBell() {
  const n = notes.unread();
  const b = shell.bell; if (!b) return;
  b.querySelector('.count')?.remove();
  if (n) b.append(h('span', { class: 'count', 'aria-hidden': 'true' }, n > 99 ? '99+' : n));
  b.setAttribute('aria-label', n ? `Notifications, ${n} unread` : 'Notifications');
}

// ------------------------------------------------------------------ routing + views
let cleanups = /** @type {(() => void)[]} */ ([]);
function mountView() {
  cleanups.forEach(f => { try { f(); } catch { /* ignore */ } }); cleanups = [];
  const route = current();
  const { view } = resolve(route.segments);
  drawNav(); drawFoot();
  const root = h('div', { class: 'page' });
  replace(shell.content, root);
  shell.content.scrollTop = 0;
  /** @type {Ctx} */
  const ctx = {
    route,
    setHeader(hd) {
      replace(shell.crumbs, hd.crumbs.flatMap((c, i) => [i ? h('span', { class: 'sep', 'aria-hidden': 'true' }, '/') : null,
        i === hd.crumbs.length - 1 ? h('span', { class: 'current', 'aria-current': 'page' }, c.label) : h('a', { href: c.href || '#' }, c.label)]));
      replace(shell.actions, ...(hd.actions || []));
      document.title = `${hd.crumbs[hd.crumbs.length - 1]?.label || 'FORGE'} · FORGE`;
    },
    on(k, fn) { cleanups.push(store.on(k, /** @type {any} */ (fn))); },
    live(prefix, fn) { cleanups.push(live.on(prefix, fn)); },
    every(ms, fn) { const t = setInterval(fn, ms); cleanups.push(() => clearInterval(t)); },
    onCleanup(fn) { cleanups.push(fn); },
  };
  if (!view) {
    ctx.setHeader({ crumbs: [{ label: 'Not found' }] });
    root.append(EmptyState({ icon: 'alertCircle', title: 'This page does not exist', message: `No view matches “${route.path}”.`, actions: [Button({ label: 'Go to overview', onClick: () => go('overview') })] }));
    return;
  }
  uiState.set('route', location.hash); // reopened on the next launch (see boot)
  // Error boundary: a failing view never takes the shell down.
  try { view(root, ctx); }
  catch (e) {
    console.error(e);
    replace(root, EmptyState({ error: true, title: 'This view crashed', message: /** @type {Error} */ (e).message, actions: [Button({ label: 'Reload view', icon: 'refresh', onClick: mountView })] }));
  }
  announce(document.title);
}

// ------------------------------------------------------------------ palette
function commandList() {
  const sc = cfg()?.ui?.shortcuts || {};
  /** @type {import('./ui/palette.js').Command[]} */ const cmds = [];
  for (const n of NAV) cmds.push({ id: 'nav-' + n.id, label: `Go to ${n.label}`, group: 'Navigation', icon: n.icon, kbd: sc[n.sc], run: () => go(n.id) });
  cmds.push({ id: 'nav-settings', label: 'Go to Settings', group: 'Navigation', icon: 'settings', kbd: sc['goto.settings'], run: () => go('settings') });
  cmds.push({ id: 'nav-search', label: 'Search code across projects', group: 'Navigation', icon: 'search', kbd: sc['goto.search'], run: () => go('search') });
  const A = (/** @type {string} */ id, /** @type {string} */ label, /** @type {string} */ ic, /** @type {() => any} */ fn, /** @type {string} */ k = '', kw = '') => cmds.push({ id, label, group: 'Actions', icon: ic, kbd: k, run: fn, keywords: kw });
  A('scan', 'Rescan workspace', 'refresh', scanWorkspace, sc['workspace.scan'], 'discover projects');
  A('ws-new', 'Add workspace…', 'plus', addWorkspaceDialog, sc['workspace.new'], 'new folder root');
  A('wf-new', 'New workflow', 'workflow', () => go('automations/new'), '', 'automation create');
  A('cmd-new', 'Run a command…', 'terminal', () => go('commands'), '', 'terminal shell execute');
  A('plugin-install', 'Install plugin from folder…', 'plugin', () => go('plugins?install=1'));
  A('theme', 'Toggle light/dark theme', document.documentElement.dataset.theme === 'dark' ? 'sun' : 'moon', toggleTheme, sc['toggle.theme'], 'appearance');
  A('sidebar', 'Toggle sidebar', 'sidebar', toggleSidebar, sc['toggle.sidebar']);
  A('notes', 'Open notifications', 'bell', openNotifications, sc.notifications);
  A('shortcuts', 'Keyboard shortcuts', 'keyboard', () => go('settings/shortcuts'));
  for (const r of workspace.roots()) A('ws-' + r, `Switch to workspace ${r.split('/').pop()}`, 'layers', () => workspace.set(r), '', shortPath(r));
  if (workspace.get()) A('ws-all', 'Show all workspaces', 'layers', () => workspace.set(''));
  for (const p of visibleProjects()) {
    cmds.push({ id: 'p-' + p.id, label: p.name, sub: shortPath(p.path), group: 'Projects', icon: 'projects', keywords: [p.languages?.[0]?.name, ...(p.frameworks || [])].join(' '), run: () => go(`projects/${p.id}`) });
    for (const t of p.tasks || []) cmds.push({ id: `t-${p.id}-${t.id}`, label: `${t.label}`, sub: p.name, group: 'Run task', icon: 'play', run: () => runTask(p.id, t.id) });
  }
  for (const w of res('workflows').data || []) {
    cmds.push({ id: 'w-' + w.id, label: `Open workflow: ${w.name}`, group: 'Automations', icon: 'workflow', run: () => go(`automations/${w.id}`) });
    cmds.push({ id: 'wr-' + w.id, label: `Run workflow: ${w.name}`, group: 'Automations', icon: 'play', run: () => runWorkflow(w.id) });
  }
  for (const p of res('plugins').data || []) {
    cmds.push({ id: 'pl-' + p.name, label: `Plugin: ${p.name}`, group: 'Plugins', icon: 'plugin', run: () => go(`plugins/${p.name}`) });
    if (p.running) for (const c of p.manifest.commands) cmds.push({ id: `plc-${p.name}-${c.id}`, label: `${p.name}: ${c.title}`, group: 'Plugins', icon: 'zap', run: () => go(`plugins/${p.name}?run=${encodeURIComponent(c.id)}`) });
  }
  for (const [id, label] of [['general', 'General'], ['appearance', 'Appearance'], ['workspaces', 'Workspaces'], ['automation', 'Automation'], ['plugins', 'Plugin permissions'], ['notifications', 'Notifications'], ['shortcuts', 'Keyboard shortcuts'], ['data', 'Data management'], ['diagnostics', 'Diagnostics']])
    cmds.push({ id: 'set-' + id, label: `Settings: ${label}`, group: 'Settings', icon: 'settings', run: () => go(`settings/${id}`) });
  return cmds;
}
export function openCommandPalette(scope = /** @type {'all'|'projects'} */ ('all')) {
  openPalette({ scope, commands: commandList, dynamic: scope === 'all' ? (q) => [{ id: 'search-code', label: `Search code for “${q}”`, group: 'Search', icon: 'search', run: () => navigate('search', { query: { q } }) }] : undefined });
}

// ------------------------------------------------------------------ shortcuts
function installShortcuts() {
  /** @type {Record<string, () => any>} */
  const run = {
    palette: () => openCommandPalette('all'), 'projects.search': () => openCommandPalette('projects'), 'goto.settings': () => go('settings'),
    'workspace.new': addWorkspaceDialog, 'goto.dashboard': () => go('overview'), 'goto.projects': () => go('projects'), 'goto.search': () => go('search'),
    'goto.automations': () => go('automations'), 'goto.system': () => go('system'), 'goto.plugins': () => go('plugins'), 'goto.commands': () => go('commands'),
    'toggle.sidebar': toggleSidebar, 'toggle.theme': toggleTheme, 'workspace.scan': scanWorkspace, notifications: openNotifications,
  };
  keys.install({
    bindings: () => cfg()?.ui?.shortcuts || {},
    blocked: () => modalOpen() || paletteOpen(),
    run: (action) => {
      // Global chords work even when a dialog is open, except the palette/notification toggles stack poorly.
      if ((modalOpen() || paletteOpen()) && action !== 'palette' && action !== 'projects.search') return false;
      const f = run[action]; if (!f) return false; f(); return true;
    },
  });
  document.addEventListener('keydown', (e) => { if (e.key === '?' && !modalOpen() && !/^(INPUT|TEXTAREA)$/.test(/** @type {HTMLElement} */ (e.target).tagName)) go('settings/shortcuts'); });
}

// ------------------------------------------------------------------ boot
async function boot() {
  applyTheme(local.get('theme', 'dark'));
  setUnauthorizedHandler(() => {
    replace(document.body, h('div', { style: { display: 'grid', placeItems: 'center', height: '100vh', padding: '24px' } },
      EmptyState({ icon: 'lock', title: 'Not authenticated', message: 'FORGE protects its local API with a per-launch token. Open the authenticated URL printed by `forge serve`, or launch the desktop app.' })));
  });
  try { await Promise.all([R.config(), uiState.load()]); }
  catch (e) {
    replace(document.body, h('div', { style: { display: 'grid', placeItems: 'center', height: '100vh' } }, EmptyState({ error: true, title: 'Cannot reach FORGE core', message: /** @type {Error} */ (e).message, actions: [Button({ label: 'Retry', icon: 'refresh', onClick: () => location.reload() })] })));
    return;
  }
  const ui = cfg().ui;
  applyTheme(ui.theme); applyDensity(ui.density || 'comfortable');
  shell.app.setAttribute('data-collapsed', String(local.get('sidebar', ui.sidebar_collapsed)));
  matchMedia('(prefers-color-scheme: light)').addEventListener('change', () => { if (cfg()?.ui?.theme === 'system') applyTheme('system'); });
  buildShell();
  wireLive(); live.connect();
  Promise.allSettled([R.status(), R.projects(), R.workflows(), R.plugins(), R.tasks(), R.categories(), R.current(), notes.init()]).then(() => { drawNav(); drawFoot(); drawWorkspace(); syncBell(); });
  store.on(['projects', 'plugins', 'tasks', 'status', 'workspace'], () => drawNav());
  store.on(['config', 'workspace'], () => drawWorkspace());
  store.on(['sample', 'ws', 'status'], () => drawFoot());
  store.on(['notes', 'notesSeen'], () => syncBell());
  setInterval(() => R.status().catch(() => {}), 5000);
  live.on('', (e) => {
    const n = toNote(e); if (!n) return;
    notes.push(n);
    if (toastEnabled(e.kind)) toast({ title: n.title, message: n.message, kind: n.level, action: n.href ? { label: 'View', onClick: () => { location.hash = /** @type {string} */ (n.href); } } : undefined });
  });
  window.addEventListener('hashchange', mountView);
  window.addEventListener('error', (e) => toast({ title: 'Unexpected error', message: e.message, kind: 'err' }));
  window.addEventListener('unhandledrejection', (e) => { if (e.reason?.name !== 'AbortError' && !e.reason?.status) toast({ title: 'Unexpected error', message: String(e.reason?.message || e.reason), kind: 'err' }); });
  installShortcuts();
  if (!location.hash) {
    // Persistent navigation: reopen the last screen, if it still resolves to a view.
    const last = String(uiState.get('route', ''));
    const seg = last.replace(/^#\/?/, '').split('?')[0].split('/').filter(Boolean);
    if (last.startsWith('#/') && resolve(seg).view) { history.replaceState(null, '', last); mountView(); }
    else navigate('overview', { replace: true });
  } else mountView();
}

boot();

export { confirm };
