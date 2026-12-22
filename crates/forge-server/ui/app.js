// FORGE UI — dependency-free ES module. All dynamic text is inserted with textContent
// (via h()), never innerHTML: project names, commit messages, process names and plugin
// output are untrusted input.
'use strict';

// ------------------------------------------------------------------ DOM helpers
function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  if (attrs) for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'value') el.value = v;
    else if (k === 'checked') el.checked = !!v;
    else el.setAttribute(k, v === true ? '' : String(v));
  }
  append(el, kids);
  return el;
}
function append(el, kids) {
  for (const k of kids.flat(Infinity)) {
    if (k == null || k === false) continue;
    el.appendChild(k instanceof Node ? k : document.createTextNode(String(k)));
  }
}
const $ = (s, r = document) => r.querySelector(s);
const clear = (el) => { while (el.firstChild) el.removeChild(el.firstChild); return el; };

// ------------------------------------------------------------------ formatting
const fmtBytes = (b) => { if (b == null) return '–'; const u = ['B', 'KB', 'MB', 'GB', 'TB']; let i = 0; let v = b; while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; } return (i ? v.toFixed(1) : v) + ' ' + u[i]; };
const fmtRate = (b) => fmtBytes(b) + '/s';
const pct = (a, b) => (b ? (a * 100) / b : 0);
function ago(ts) {
  if (!ts) return 'never';
  const s = Math.round((Date.now() - ts) / 1000);
  if (s < 5) return 'just now'; if (s < 60) return s + 's ago';
  const m = Math.round(s / 60); if (m < 60) return m + 'm ago';
  const hr = Math.round(m / 60); if (hr < 48) return hr + 'h ago';
  const d = Math.round(hr / 24); if (d < 60) return d + 'd ago';
  return Math.round(d / 30) + 'mo ago';
}
const dur = (ms) => ms == null ? '–' : ms < 1000 ? ms + 'ms' : ms < 60000 ? (ms / 1000).toFixed(1) + 's' : Math.floor(ms / 60000) + 'm ' + Math.round((ms % 60000) / 1000) + 's';
const time = (ts) => ts ? new Date(ts).toLocaleTimeString() : '–';
const healthColor = (n) => n >= 80 ? 'var(--ok)' : n >= 55 ? 'var(--warn)' : 'var(--err)';
const statusBadge = (s) => {
  const m = { succeeded: 'b-ok', running: 'b-info', queued: 'b-mute', failed: 'b-err', cancelled: 'b-mute', interrupted: 'b-warn', timeout: 'b-err', skipped: 'b-mute',
    enabled: 'b-info', disabled: 'b-mute', installed: 'b-mute', discovered: 'b-mute', error: 'b-err', crashed: 'b-err', quarantined: 'b-err', incompatible: 'b-warn', tampered: 'b-err', blocked: 'b-warn', restarting: 'b-warn' };
  return h('span', { class: 'badge ' + (m[s] || 'b-mute') }, s === 'running' ? h('span', { class: 'dot run' }) : null, s);
};
const LANG_COLORS = { Rust: '#dea584', TypeScript: '#3178c6', JavaScript: '#f1e05a', Python: '#3572a5', Go: '#00add8', Java: '#b07219', Kotlin: '#a97bff', Ruby: '#701516', PHP: '#4f5d95', C: '#555555', 'C++': '#f34b7d', 'C#': '#178600', Swift: '#f05138', Dart: '#00b4ab', Shell: '#89e051', HTML: '#e34c26', CSS: '#663399', Vue: '#41b883', Svelte: '#ff3e00', Elixir: '#6e4a7e', Lua: '#000080', Zig: '#ec915c', SQL: '#e38c00' };

// ------------------------------------------------------------------ API
class ApiError extends Error { constructor(status, code, msg) { super(msg); this.status = status; this.code = code; } }
async function api(path, opts = {}) {
  const init = { method: opts.method || 'GET', headers: {}, credentials: 'same-origin' };
  if (opts.body !== undefined) { init.headers['Content-Type'] = 'application/json'; init.body = JSON.stringify(opts.body); }
  const r = await fetch('/api' + path, init);
  const text = await r.text();
  let data = null; try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  if (!r.ok) {
    if (r.status === 401) { S.authFailed = true; renderShell(); }
    throw new ApiError(r.status, data?.error?.code || 'http', data?.error?.message || ('HTTP ' + r.status));
  }
  return data;
}
async function act(label, fn, okMsg) {
  try { const r = await fn(); if (okMsg) toast(okMsg, '', 'ok'); return r; }
  catch (e) { toast(label + ' failed', e.message, 'err'); throw e; }
}

// ------------------------------------------------------------------ state
const S = {
  route: { view: 'dashboard', parts: [] }, status: null, projects: [], categories: [], workflows: [], plugins: [], tasks: [],
  sample: null, live: [], processes: [], wsOk: false, authFailed: false, events: [], selected: 0, config: null,
  projFilter: { q: '', lang: '', cat: '', sort: 'activity' }, runOutputs: {}, theme: 'system', shortcuts: {},
};
let renderTimer = null;
const scheduleRender = (ms = 120) => { clearTimeout(renderTimer); renderTimer = setTimeout(renderView, ms); };

// ------------------------------------------------------------------ toasts
function toast(title, msg = '', kind = 'info') {
  const t = h('div', { class: 'toast ' + kind, role: 'status' }, h('div', { class: 't' }, title), msg ? h('div', { class: 'm' }, msg) : null);
  $('#toasts').appendChild(t);
  setTimeout(() => t.remove(), kind === 'err' ? 8000 : 4500);
}

// ------------------------------------------------------------------ theme
function applyTheme(t) {
  S.theme = t;
  const eff = t === 'system' ? (matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark') : t;
  document.documentElement.dataset.theme = eff;
  try { localStorage.setItem('forge.theme', t); } catch {}
}
async function toggleTheme() {
  const eff = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
  applyTheme(eff);
  if (S.config) { S.config.ui.theme = eff; try { S.config = await api('/config', { method: 'PUT', body: S.config }); } catch {} }
  scheduleRender(0);
}
matchMedia('(prefers-color-scheme: light)').addEventListener('change', () => S.theme === 'system' && applyTheme('system'));

// ------------------------------------------------------------------ WebSocket
let ws = null;
function connectWs() {
  ws = new WebSocket(`ws://${location.host}/ws`);
  ws.onopen = () => { S.wsOk = true; renderSidebarFoot(); };
  ws.onclose = () => { S.wsOk = false; renderSidebarFoot(); setTimeout(connectWs, 2000); };
  ws.onmessage = (m) => { try { onEvent(JSON.parse(m.data)); } catch (e) { console.error(e); } };
}
function onEvent(e) {
  const k = e.kind;
  if (k === 'metrics.sample') {
    S.sample = e.payload; S.live.push(e.payload); if (S.live.length > 600) S.live.shift();
    if (S.route.view === 'system' || S.route.view === 'dashboard') updateLiveWidgets();
    return;
  }
  if (k === 'task.output' || k === 'automation.step.output') {
    const id = e.payload.run_id; (S.runOutputs[id] ||= []).push(e.payload.line);
    if (S.runOutputs[id].length > 2000) S.runOutputs[id].splice(0, 500);
    const pre = document.querySelector(`pre[data-run="${CSS.escape(id)}"]`);
    if (pre) { const atBottom = pre.scrollTop + pre.clientHeight >= pre.scrollHeight - 20; pre.textContent += e.payload.line + '\n'; if (atBottom) pre.scrollTop = pre.scrollHeight; }
    return;
  }
  S.events.unshift(e); if (S.events.length > 200) S.events.pop();
  if (k === 'notification') toast(e.payload.title || 'Notification', e.payload.message || '', e.payload.level === 'error' ? 'err' : 'info');
  else if (k === 'system.anomaly') toast('System anomaly', e.payload.message || e.payload.kind, 'warn');
  else if (k === 'plugin.crashed') toast(`Plugin ${e.payload.name} crashed`, e.payload.reason, 'err');
  else if (k === 'plugin.quarantined') toast(`Plugin ${e.payload.name} quarantined`, 'Crashed repeatedly; restart it manually after investigating.', 'err');
  else if (k === 'automation.run.finished' && e.payload.status === 'failed') toast('Workflow failed', e.payload.error || '', 'err');
  else if (k === 'task.finished') toast(`Task ${e.payload.status}`, e.payload.label, e.payload.status === 'succeeded' ? 'ok' : 'err');
  else if (k.startsWith('automation.guard')) toast('Automation loop guard', e.payload.message, 'warn');
  else if (k === 'workspace.scan.completed') toast('Scan complete', `${e.payload.found} projects · ${e.payload.new} new · ${dur(e.payload.duration_ms)}`, 'ok');
  if (k.startsWith('project.') || k.startsWith('workspace.')) refresh('projects');
  if (k.startsWith('automation.')) refresh('workflows');
  if (k.startsWith('plugin.')) refresh('plugins');
  if (k.startsWith('task.')) refresh('tasks');
  scheduleRender(250);
}
const refreshing = {};
async function refresh(what) {
  if (refreshing[what]) return; refreshing[what] = true;
  try {
    if (what === 'projects') { S.projects = await api('/projects'); S.categories = await api('/categories'); }
    if (what === 'workflows') S.workflows = await api('/workflows');
    if (what === 'plugins') S.plugins = await api('/plugins');
    if (what === 'tasks') S.tasks = await api('/tasks?limit=100');
    if (what === 'status') S.status = await api('/status');
  } catch (e) { console.warn(what, e); }
  finally { refreshing[what] = false; }
  scheduleRender();
}

// ------------------------------------------------------------------ routing
const VIEWS = [
  { id: 'dashboard', label: 'Dashboard', ico: '◧', sc: 'goto.dashboard' },
  { id: 'projects', label: 'Projects', ico: '▤', sc: 'goto.projects' },
  { id: 'search', label: 'Search', ico: '⌕', sc: 'goto.search' },
  { id: 'automations', label: 'Automations', ico: '⟳', sc: 'goto.automations' },
  { id: 'activity', label: 'Tasks & Activity', ico: '▶', sc: 'goto.activity' },
  { id: 'system', label: 'System', ico: '◔', sc: 'goto.system' },
  { id: 'plugins', label: 'Plugins', ico: '⬡', sc: 'goto.plugins' },
  { id: 'settings', label: 'Settings', ico: '⚙', sc: 'goto.settings' },
];
function parseRoute() {
  const parts = location.hash.replace(/^#\/?/, '').split('/').filter(Boolean).map(decodeURIComponent);
  S.route = { view: parts[0] || 'dashboard', parts: parts.slice(1) };
  S.selected = 0;
}
const go = (...p) => { location.hash = '#/' + p.map(encodeURIComponent).join('/'); };
window.addEventListener('hashchange', () => { parseRoute(); renderShell(); });

// ------------------------------------------------------------------ shell
function renderShell() {
  const app = clear($('#app'));
  if (S.authFailed) {
    app.style.display = 'block';
    app.appendChild(h('div', { class: 'fullscreen-msg' }, h('div', { class: 'col', style: { alignItems: 'center', maxWidth: '460px' } },
      h('div', { class: 'brand-mark', style: { width: '40px', height: '40px', fontSize: '20px' } }, 'F'),
      h('h2', null, 'Not authenticated'),
      h('p', { class: 'dim' }, 'FORGE protects its local API with a per-launch token. Open the authenticated URL printed by ', h('code', null, 'forge serve'), ' or launch the desktop app.'))));
    return;
  }
  app.style.display = '';
  const nav = h('nav', { class: 'sidebar', 'aria-label': 'Main' },
    h('div', { class: 'brand' }, h('div', { class: 'brand-mark' }, 'F'), h('span', null, 'FORGE')),
    VIEWS.map(v => h('button', { class: 'nav-item', 'aria-current': S.route.view === v.id ? 'page' : null, onclick: () => go(v.id), title: v.label },
      h('span', { class: 'ico', 'aria-hidden': 'true' }, v.ico), h('span', { class: 'label' }, v.label),
      v.id === 'projects' && S.projects.length ? h('span', { class: 'nav-count' }, S.projects.filter(p => !p.missing).length) : null,
      v.id === 'automations' && S.status?.counts.active_runs ? h('span', { class: 'nav-count' }, h('span', { class: 'dot run' })) : null)),
    h('div', { class: 'sidebar-foot', id: 'sidebar-foot' }));
  const main = h('main', { id: 'main' }, h('header', { class: 'topbar', id: 'topbar' }), h('div', { class: 'content', id: 'content' }));
  app.append(nav, main);
  renderSidebarFoot();
  renderView();
}
function renderSidebarFoot() {
  const f = $('#sidebar-foot'); if (!f) return;
  clear(f);
  f.append(
    h('button', { class: 'nav-item', onclick: openPalette, title: 'Command palette' }, h('span', { class: 'ico' }, '⌘'), h('span', { class: 'label' }, 'Commands'), h('span', { class: 'kbd kbd-hint' }, scLabel('palette'))),
    h('button', { class: 'nav-item', onclick: toggleTheme, title: 'Toggle theme' }, h('span', { class: 'ico' }, document.documentElement.dataset.theme === 'dark' ? '☾' : '☀'), h('span', { class: 'label' }, 'Theme')),
    h('div', { class: 'conn', title: S.wsOk ? 'Live connection to FORGE core' : 'Disconnected — retrying' }, h('span', { class: 'dot ' + (S.wsOk ? 'ok' : 'err') }), h('span', null, S.wsOk ? 'Live' : 'Reconnecting…'), S.status ? h('span', { class: 'right' }, 'v' + S.status.version) : null));
}
function topbar(titleParts, ...actions) {
  const t = clear($('#topbar'));
  const hd = h('h1', null);
  titleParts.forEach((p, i) => { if (i) hd.append(h('span', { class: 'muted' }, '  /  ')); hd.append(typeof p === 'string' ? p : h('span', { class: 'crumb', onclick: p.go }, p.label)); });
  t.append(hd, h('div', { class: 'spacer' }), ...actions.flat().filter(a => a != null && a !== false));
}
function renderView() {
  const c = $('#content'); if (!c || S.authFailed) return;
  const keepScroll = $('#main')?.scrollTop || 0;
  const focusId = document.activeElement?.id; const selStart = document.activeElement?.selectionStart;
  clear(c);
  const v = S.route.view;
  try {
    ({ dashboard: viewDashboard, projects: viewProjects, search: viewSearch, automations: viewAutomations, activity: viewActivity, system: viewSystem, plugins: viewPlugins, settings: viewSettings }[v] || viewDashboard)(c);
  } catch (e) { console.error(e); c.append(h('div', { class: 'banner err' }, 'Render error: ' + e.message)); }
  $('#main').scrollTop = keepScroll;
  if (focusId) { const el = document.getElementById(focusId); if (el) { el.focus(); try { if (selStart != null) el.setSelectionRange(selStart, selStart); } catch {} } }
  document.querySelectorAll('.nav-item[aria-current]').forEach(n => n.removeAttribute('aria-current'));
  const idx = VIEWS.findIndex(x => x.id === v); const items = document.querySelectorAll('.sidebar > .nav-item'); if (items[idx]) items[idx].setAttribute('aria-current', 'page');
}

const empty = (title, msg, ...actions) => h('div', { class: 'empty' }, h('div', { class: 'big' }, title), msg ? h('div', null, msg) : null, actions.length ? h('div', { class: 'row' }, actions) : null);
const card = (title, body, ...actions) => h('section', { class: 'card' }, h('div', { class: 'card-h' }, title, h('span', { class: 'spacer' }), ...actions), body);

// ------------------------------------------------------------------ dashboard
function viewDashboard(c) {
  topbar(['Dashboard'], h('button', { class: 'btn', onclick: scanNow, title: 'Rescan workspace (' + scLabel('workspace.scan') + ')' }, '↻ Scan workspace'));
  const st = S.status;
  if (st?.recovery?.length) c.append(h('div', { class: 'banner warn', role: 'alert' }, h('strong', null, 'Recovered from an unclean shutdown'), h('ul', { style: { margin: 0, paddingLeft: '18px' } }, st.recovery.map(r => h('li', null, r)))));
  if (st && !st.sandbox.bubblewrap) c.append(h('div', { class: 'banner info' }, 'Bubblewrap is not available: plugins ', st.sandbox.required ? 'are blocked' : 'run WITHOUT an OS sandbox', '. Install the bubblewrap package to enable isolated plugins.'));
  const ps = S.projects.filter(p => !p.missing);
  const dirty = ps.filter(p => p.git && (p.git.modified + p.git.staged + p.git.untracked) > 0);
  const unpushed = ps.filter(p => p.git?.ahead > 0);
  const s = S.sample;
  c.append(h('div', { class: 'grid g4' },
    statCard('Projects', ps.length, `${ps.filter(p => p.is_git).length} git repositories`),
    statCard('Uncommitted', dirty.length, `${unpushed.length} with unpushed commits`),
    statCard('Automations', S.workflows.length, `${S.workflows.filter(w => w.enabled).length} enabled · ${st?.counts.active_runs ?? 0} running`),
    h('div', { class: 'card stat', id: 'dash-cpu' }, h('div', { class: 'label' }, 'CPU / Memory'), h('div', { class: 'value num' }, s ? `${s.cpu.toFixed(0)}% · ${pct(s.mem_used, s.mem_total).toFixed(0)}%` : '–'), h('canvas', { class: 'chart', style: { height: '36px' }, id: 'dash-spark' }))));

  if (!ps.length) {
    const roots = S.config?.config.workspace.roots || [];
    c.append(card('Get started', empty('No projects discovered yet', roots.length ? `FORGE scans ${roots.join(', ')}.` : 'Add a workspace root (a folder containing your projects) in Settings.',
      h('button', { class: 'btn primary', onclick: () => go('settings') }, 'Add workspace root'), h('button', { class: 'btn', onclick: scanNow }, 'Scan now'))));
  }
  const attention = ps.filter(p => p.health < 80).sort((a, b) => a.health - b.health).slice(0, 8);
  const recent = [...ps].sort((a, b) => (b.last_activity || 0) - (a.last_activity || 0)).slice(0, 8);
  c.append(h('div', { class: 'grid g2' },
    card('Recently active', recent.length ? h('div', { class: 'list' }, recent.map(p => projectRow(p))) : empty('Nothing yet')),
    card('Needs attention', attention.length ? h('div', { class: 'list' }, attention.map(p => h('div', { class: 'li', onclick: () => go('projects', p.id) },
      healthBar(p.health), h('div', { class: 'grow' }, h('div', { class: 'title ellipsis' }, p.name), h('div', { class: 'meta ellipsis' }, p.health_notes.slice(0, 2).join(' · ')))))) : empty('All projects look healthy', ps.length ? 'Health ≥ 80 everywhere.' : null))));
  c.append(h('div', { class: 'grid g2' },
    card('Recent tasks', S.tasks.length ? h('div', { class: 'list' }, S.tasks.slice(0, 6).map(taskRow)) : empty('No tasks run yet', 'Open a project and run one of its discovered tasks.'), h('a', { href: '#/activity' }, 'All')),
    card('Live activity', S.events.length ? h('div', { class: 'list' }, S.events.slice(0, 10).map(eventRow)) : empty('Waiting for events…', 'Events from scans, tasks, automations and plugins stream here.'))));
  updateLiveWidgets();
}
const statCard = (label, value, sub) => h('div', { class: 'card stat' }, h('div', { class: 'label' }, label), h('div', { class: 'value num' }, value), h('div', { class: 'sub' }, sub));
const healthBar = (n) => h('div', { class: 'health', title: `Health ${n}/100`, role: 'img', 'aria-label': `Health ${n} of 100` }, h('i', { style: { width: n + '%', background: healthColor(n) } }));
function eventRow(e) {
  return h('div', { class: 'li', style: { cursor: 'default' } }, h('span', { class: 'mono muted', style: { width: '70px', flex: 'none' } }, time(e.ts)),
    h('span', { class: 'chip mono' }, e.kind), h('span', { class: 'meta ellipsis grow' }, summarizeEvent(e)), e.depth ? h('span', { class: 'chip', title: 'Causation depth' }, 'd' + e.depth) : null);
}
function summarizeEvent(e) {
  const p = e.payload || {};
  return p.message || p.name || p.label || p.workflow || p.title || (p.status ? `${p.status}` : '') || (p.path ?? '') || '';
}

// ------------------------------------------------------------------ projects
function projectRow(p, i, sel) {
  const g = p.git; const dirtyN = g ? g.modified + g.staged + g.untracked : 0;
  return h('div', { class: 'li' + (sel ? ' sel' : ''), onclick: () => go('projects', p.id), 'data-idx': i, role: 'link', tabindex: -1 },
    healthBar(p.health),
    h('div', { class: 'grow', style: { minWidth: '160px' } }, h('div', { class: 'row' }, h('span', { class: 'title ellipsis' }, p.name), p.pinned ? h('span', { class: 'muted', title: 'Pinned' }, '★') : null,
      p.category_id ? catChip(p.category_id) : null),
      h('div', { class: 'meta ellipsis mono' }, p.path.replace(/^\/home\/[^/]+/, '~'))),
    h('div', { class: 'row chips' },
      p.languages.slice(0, 2).map(l => h('span', { class: 'chip' }, h('span', { class: 'dot', style: { background: LANG_COLORS[l.name] || 'var(--text-3)' } }), l.name)),
      p.frameworks.slice(0, 2).map(f => h('span', { class: 'chip' }, f))),
    g ? h('span', { class: 'chip mono', title: g.upstream || 'no upstream' }, '⎇ ', g.branch || '?', dirtyN ? h('span', { style: { color: 'var(--warn)' } }, ' ●' + dirtyN) : null, g.ahead ? ' ↑' + g.ahead : null, g.behind ? ' ↓' + g.behind : null) : h('span', { class: 'chip muted' }, 'no git'),
    h('span', { class: 'meta num', style: { width: '76px', textAlign: 'right', whiteSpace: 'nowrap', flex: 'none' } }, ago(p.last_activity)));
}
function catChip(id) { const c = S.categories.find(x => x.id === id); return c ? h('span', { class: 'chip', style: { borderColor: c.color, color: c.color } }, c.name) : null; }
function filteredProjects() {
  const f = S.projFilter; const q = f.q.toLowerCase();
  let ps = S.projects.filter(p => !p.missing);
  if (q) ps = ps.filter(p => (p.name + ' ' + p.path + ' ' + p.frameworks.join(' ') + ' ' + p.languages.map(l => l.name).join(' ')).toLowerCase().includes(q));
  if (f.lang) ps = ps.filter(p => p.languages.some(l => l.name === f.lang));
  if (f.cat) ps = ps.filter(p => String(p.category_id || '') === f.cat);
  const sorts = { activity: (a, b) => (b.pinned - a.pinned) || ((b.last_activity || 0) - (a.last_activity || 0)), health: (a, b) => a.health - b.health, name: (a, b) => a.name.localeCompare(b.name) };
  return ps.sort(sorts[f.sort]);
}
function viewProjects(c) {
  if (S.route.parts[0]) return viewProject(c, Number(S.route.parts[0]));
  topbar(['Projects'], h('button', { class: 'btn', onclick: scanNow }, '↻ Scan'));
  const langs = [...new Set(S.projects.flatMap(p => p.languages.slice(0, 1).map(l => l.name)))].sort();
  const f = S.projFilter;
  const upd = (k) => (e) => { f[k] = e.target.value; S.selected = 0; renderView(); };
  c.append(h('div', { class: 'row wrap' },
    h('input', { class: 'input grow', id: 'proj-q', placeholder: 'Filter projects…  (j/k to move, Enter to open)', value: f.q, oninput: upd('q'), 'aria-label': 'Filter projects' }),
    h('select', { class: 'input', onchange: upd('lang'), 'aria-label': 'Language' }, h('option', { value: '' }, 'All languages'), langs.map(l => h('option', { value: l, selected: f.lang === l }, l))),
    h('select', { class: 'input', onchange: upd('cat'), 'aria-label': 'Category' }, h('option', { value: '' }, 'All categories'), S.categories.map(x => h('option', { value: String(x.id), selected: f.cat === String(x.id) }, `${x.name} (${x.count})`))),
    h('select', { class: 'input', onchange: upd('sort'), 'aria-label': 'Sort' }, [['activity', 'Recent activity'], ['health', 'Health (worst first)'], ['name', 'Name']].map(([v, l]) => h('option', { value: v, selected: f.sort === v }, l))),
    h('button', { class: 'btn', onclick: newCategoryDialog }, '+ Category')));
  const ps = filteredProjects();
  S.listLen = ps.length; S.listOpen = (i) => ps[i] && go('projects', ps[i].id);
  c.append(card(`${ps.length} project${ps.length === 1 ? '' : 's'}`, ps.length ? h('div', { class: 'list', id: 'list' }, ps.map((p, i) => projectRow(p, i, i === S.selected)))
    : S.projects.length ? empty('No projects match the filters') : empty('No projects discovered', 'Add a workspace root in Settings, then scan.', h('button', { class: 'btn primary', onclick: () => go('settings') }, 'Settings'))));
}
function viewProject(c, id) {
  const p = S.projects.find(x => x.id === id);
  if (!p) { topbar([{ label: 'Projects', go: () => go('projects') }, 'Not found']); c.append(empty('Project not found', 'It may have been removed. Try rescanning.')); return; }
  const tab = S.route.parts[1] || 'overview';
  topbar([{ label: 'Projects', go: () => go('projects') }, p.name],
    h('button', { class: 'btn ghost', onclick: () => act('Pin', () => api(`/projects/${id}/pin`, { method: 'PUT', body: { pinned: !p.pinned } })).then(() => refresh('projects')), title: 'Pin to top' }, p.pinned ? '★ Pinned' : '☆ Pin'),
    h('select', { class: 'input', 'aria-label': 'Category', onchange: (e) => act('Set category', () => api(`/projects/${id}/category`, { method: 'PUT', body: { category_id: e.target.value ? Number(e.target.value) : null } })).then(() => refresh('projects')) },
      h('option', { value: '' }, 'No category'), S.categories.map(x => h('option', { value: x.id, selected: p.category_id === x.id }, x.name))),
    h('button', { class: 'btn', onclick: () => act('Refresh', () => api(`/projects/${id}/refresh`, { method: 'POST' }), 'Project refreshed').then(() => refresh('projects')) }, '↻ Refresh'));
  c.append(h('div', { class: 'row wrap' }, h('span', { class: 'mono dim' }, p.path), h('span', { class: 'muted' }, '· updated ' + ago(p.updated_at)), h('span', { class: 'muted' }, '· active ' + ago(p.last_activity))));
  const tabs = [['overview', 'Overview'], ['git', 'Git'], ['tasks', `Tasks (${p.tasks.length})`]];
  c.append(h('div', { class: 'tabs', role: 'tablist' }, tabs.map(([k, l]) => h('button', { class: 'tab', role: 'tab', 'aria-selected': tab === k, onclick: () => go('projects', id, k) }, l))));
  if (tab === 'overview') {
    const total = p.languages.reduce((a, l) => a + l.files, 0) || 1;
    c.append(h('div', { class: 'grid g2' },
      card('Health', h('div', { class: 'card-b col' }, h('div', { class: 'row' }, h('span', { class: 'value', style: { fontSize: '28px', fontWeight: 650, color: healthColor(p.health) } }, p.health), h('span', { class: 'muted' }, '/ 100')),
        p.health_notes.length ? h('ul', { style: { margin: 0, paddingLeft: '18px' } }, p.health_notes.map(n => h('li', { class: 'dim' }, n))) : h('div', { class: 'dim' }, 'No issues found.'))),
      card('Stack', h('div', { class: 'card-b col' },
        h('div', { class: 'langbar', role: 'img', 'aria-label': 'Language breakdown' }, p.languages.map(l => h('i', { style: { width: (l.files * 100 / total) + '%', background: LANG_COLORS[l.name] || 'var(--text-3)' }, title: `${l.name}: ${l.files} files` }))),
        h('div', { class: 'row wrap' }, p.languages.map(l => h('span', { class: 'chip' }, h('span', { class: 'dot', style: { background: LANG_COLORS[l.name] || 'var(--text-3)' } }), `${l.name} ${l.files}`))),
        h('div', { class: 'row wrap' }, h('span', { class: 'muted' }, 'Frameworks:'), p.frameworks.length ? p.frameworks.map(f => h('span', { class: 'chip' }, f)) : h('span', { class: 'dim' }, 'none detected')),
        h('div', { class: 'row wrap' }, h('span', { class: 'muted' }, 'Markers:'), p.markers.map(m => h('span', { class: 'chip mono' }, m)))))));
    if (p.git?.last_commit) c.append(card('Last commit', h('div', { class: 'card-b row' }, h('span', { class: 'mono muted' }, p.git.last_commit.hash.slice(0, 8)), h('span', { class: 'grow ellipsis' }, p.git.last_commit.subject), h('span', { class: 'muted' }, p.git.last_commit.author + ' · ' + ago(p.git.last_commit.ts)))));
  } else if (tab === 'git') {
    if (!p.is_git) { c.append(empty('Not a git repository')); return; }
    const box = h('div', { class: 'col' }, h('div', { class: 'muted' }, 'Loading git details…'));
    c.append(box);
    api(`/projects/${id}/git`).then(d => {
      clear(box);
      const s = d.status;
      box.append(h('div', { class: 'grid g4' }, statCard('Branch', s.branch || '?', s.upstream ? '↔ ' + s.upstream : 'no upstream'), statCard('Ahead / behind', `${s.ahead} / ${s.behind}`, 'vs upstream'),
        statCard('Changes', s.staged + s.modified + s.untracked, `${s.staged} staged · ${s.modified} modified · ${s.untracked} untracked`), statCard('Conflicts', s.conflicts, s.conflicts ? 'resolve before committing' : 'none')));
      const code = (ch) => ({ M: ['M', 'b-warn'], A: ['A', 'b-ok'], D: ['D', 'b-err'], R: ['R', 'b-info'], '?': ['?', 'b-mute'], U: ['U', 'b-err'] }[ch] || [ch, 'b-mute']);
      box.append(h('div', { class: 'grid g2' },
        card(`Working tree (${d.files.length})`, d.files.length ? h('div', { class: 'list' }, d.files.slice(0, 200).map(f => h('div', { class: 'li', style: { cursor: 'default' } },
          f.index !== '.' && f.index !== '?' ? h('span', { class: 'badge ' + code(f.index)[1], title: 'staged' }, code(f.index)[0]) : null,
          f.worktree !== '.' ? h('span', { class: 'badge ' + code(f.worktree)[1], title: 'worktree' }, code(f.worktree)[0]) : null, h('span', { class: 'mono ellipsis' }, f.path)))) : empty('Working tree clean')),
        card('Recent commits', h('div', { class: 'list' }, d.commits.map(cm => h('div', { class: 'li', style: { cursor: 'default' } }, h('span', { class: 'mono muted' }, cm.hash.slice(0, 7)), h('span', { class: 'grow ellipsis' }, cm.subject), h('span', { class: 'meta' }, ago(cm.ts))))))));
      box.append(card(`Branches (${d.branches.length})`, h('div', { class: 'card-b row wrap' }, d.branches.map(b => h('span', { class: 'chip mono', style: b === s.branch ? { borderColor: 'var(--accent)', color: 'var(--accent)' } : null }, b)))));
    }).catch(e => { clear(box).append(h('div', { class: 'banner err' }, e.message)); });
  } else {
    const runs = S.tasks.filter(t => t.project_id === id).slice(0, 10);
    c.append(card('Discovered tasks', p.tasks.length ? h('div', { class: 'list' }, p.tasks.map(t => h('div', { class: 'li', style: { cursor: 'default' } },
      h('span', { class: 'chip mono' }, t.source), h('span', { class: 'mono grow' }, t.label),
      h('button', { class: 'btn sm primary', onclick: () => runTask(id, t.id) }, '▶ Run')))) : empty('No tasks detected', 'FORGE reads package.json scripts, Cargo, Makefile targets, go.mod and pytest.')));
    const prog = h('input', { class: 'input', placeholder: 'program (e.g. git)', style: { width: '160px' }, 'aria-label': 'Program' });
    const args = h('input', { class: 'input grow', placeholder: 'arguments, space separated (no shell: | ; $() are literal)', 'aria-label': 'Arguments' });
    c.append(card('Run a command', h('div', { class: 'card-b col' }, h('div', { class: 'row' }, prog, args,
      h('button', { class: 'btn', onclick: () => { if (!prog.value.trim()) return; act('Run', () => api(`/projects/${id}/run`, { method: 'POST', body: { program: prog.value.trim(), args: args.value.trim() ? args.value.trim().split(/\s+/) : [] } })).then(r => { toast('Started', prog.value); go('activity', r.run_id); }); } }, 'Run')),
      h('div', { class: 'muted' }, 'Runs in this project directory without a shell. Only programs in Settings → Command allowlist are permitted.'))));
    c.append(card('Recent runs', runs.length ? h('div', { class: 'list' }, runs.map(taskRow)) : empty('No runs yet')));
  }
}
async function runTask(pid, taskId) {
  const r = await act('Run task', () => api(`/projects/${pid}/run`, { method: 'POST', body: { task_id: taskId } }));
  refresh('tasks'); go('activity', r.run_id);
}
async function scanNow() { try { toast('Scanning workspace…'); await api('/scan', { method: 'POST' }); refresh('projects'); } catch (e) { toast('Scan', e.message, e.status === 409 ? 'warn' : 'err'); } }
function newCategoryDialog() {
  const name = h('input', { class: 'input', id: 'cat-name', placeholder: 'e.g. Client work' });
  const color = h('input', { class: 'input', type: 'color', value: '#7c8aff', 'aria-label': 'Color' });
  modal('New category', h('div', { class: 'col' }, h('div', { class: 'field' }, h('label', { for: 'cat-name' }, 'Name'), name), h('div', { class: 'field' }, h('label', null, 'Color'), color),
    S.categories.length ? h('div', { class: 'col' }, h('div', { class: 'muted' }, 'Existing'), S.categories.map(x => h('div', { class: 'row' }, h('span', { class: 'chip', style: { color: x.color, borderColor: x.color } }, x.name), h('span', { class: 'muted' }, x.count + ' projects'),
      h('button', { class: 'btn sm ghost danger right', onclick: () => act('Delete', () => api('/categories/' + x.id, { method: 'DELETE' })).then(() => { closeModal(); refresh('projects'); }) }, 'Delete')))) : null),
    [['Create', async () => { await act('Create category', () => api('/categories', { method: 'POST', body: { name: name.value, color: color.value } }), 'Category created'); refresh('projects'); return true; }, 'primary']]);
  setTimeout(() => name.focus(), 0);
}

// ------------------------------------------------------------------ search
let lastSearch = null;
function viewSearch(c) {
  topbar(['Search across projects']);
  const q = h('input', { class: 'input grow', id: 'search-q', placeholder: 'Search file names and contents in all projects…', value: lastSearch?.q || '', autofocus: true, 'aria-label': 'Search query' });
  const opts = lastSearch?.opts || { regex: false, case_sensitive: false, content: true };
  const toggle = (k, label) => h('label', { class: 'row', style: { gap: '5px' } }, h('input', { type: 'checkbox', checked: opts[k], onchange: (e) => { opts[k] = e.target.checked; } }), label);
  const results = h('div', { id: 'search-results' });
  const run = async () => {
    if (!q.value.trim()) return;
    clear(results).append(h('div', { class: 'muted' }, 'Searching…'));
    try {
      const r = await api('/search', { method: 'POST', body: { q: q.value, ...opts } });
      lastSearch = { q: q.value, opts, r }; drawResults(results, r);
    } catch (e) { clear(results).append(h('div', { class: 'banner err' }, e.message)); }
  };
  q.addEventListener('keydown', (e) => { if (e.key === 'Enter') run(); });
  c.append(h('div', { class: 'row wrap' }, q, toggle('content', 'Contents'), toggle('regex', 'Regex'), toggle('case_sensitive', 'Case'), h('button', { class: 'btn primary', onclick: run }, 'Search')), results);
  if (lastSearch?.r) drawResults(results, lastSearch.r); else results.append(empty('Search everything', 'Respects .gitignore, skips binaries and files > 1 MB, stops after 5 s.'));
  setTimeout(() => q.focus(), 0);
}
function drawResults(el, r) {
  clear(el);
  el.append(h('div', { class: 'muted', style: { marginBottom: '8px' } }, `${r.hits.length} results · ${r.files_scanned} files scanned · ${dur(r.duration_ms)}`, r.truncated ? ' · truncated' : '', r.timed_out ? ' · stopped at time limit' : ''));
  if (!r.hits.length) { el.append(empty('No matches')); return; }
  const groups = {};
  for (const hit of r.hits) (groups[hit.project || hit.name] ||= []).push(hit);
  for (const [proj, hits] of Object.entries(groups)) {
    el.append(card(proj, h('div', { class: 'list' }, hits.map(x => h('div', { class: 'li', onclick: () => go('projects', x.project_id) },
      x.kind === 'project' ? [h('span', { class: 'badge b-info' }, 'project'), h('span', { class: 'mono ellipsis' }, x.path)] :
      x.kind === 'file' ? [h('span', { class: 'badge b-mute' }, 'file'), h('span', { class: 'mono ellipsis' }, x.path)] :
      [h('span', { class: 'mono muted', style: { flex: 'none' } }, `${x.path}:${x.line}`), h('span', { class: 'mono ellipsis grow' }, x.text)])))));
  }
}

// ------------------------------------------------------------------ automations
const WF_TEMPLATES = {
  'Notify when a project is discovered': { name: 'Announce new projects', trigger: { type: 'event', pattern: 'project.discovered' }, steps: [{ name: 'notify', action: { type: 'notify', title: 'New project: {{event.payload.name}}', message: '{{event.payload.path}}' }, idempotent: true }] },
  'Periodic workspace scan': { name: 'Hourly workspace scan', trigger: { type: 'cron', expr: '0 * * * *' }, steps: [{ name: 'scan', action: { type: 'scan' }, idempotent: true }] },
  'React to CPU anomalies': { name: 'CPU anomaly alert', trigger: { type: 'event', pattern: 'system.anomaly' }, conditions: [{ path: 'event.payload.kind', op: 'eq', value: 'cpu.high' }], steps: [{ name: 'alert', action: { type: 'notify', title: 'High CPU', message: '{{event.payload.message}}', level: 'warning' } }] },
  'Chained command with retries': { name: 'Git fetch + status', trigger: { type: 'manual' }, steps: [
    { name: 'fetch', action: { type: 'exec', program: 'git', args: ['fetch', '--all', '--prune'], cwd: '/path/to/project' }, retry: { max_attempts: 3, backoff_ms: 1000 }, timeout_secs: 60, idempotent: true },
    { name: 'status', action: { type: 'exec', program: 'git', args: ['status', '--short', '--branch'], cwd: '/path/to/project' } },
    { name: 'report', action: { type: 'notify', title: 'Fetched', message: '{{steps.status.output}}' } }], on_interrupt: 'resume' },
};
function triggerText(t) { return t.type === 'manual' ? 'Manual' : t.type === 'interval' ? `Every ${t.every_secs}s` : t.type === 'cron' ? `Cron ${t.expr}` : `On ${t.pattern}`; }
function viewAutomations(c) {
  const [a, b] = S.route.parts;
  if (a === 'run' && b) return viewRun(c, b);
  if (a === 'new') return viewWorkflowEditor(c, null);
  if (a && b === 'edit') return viewWorkflowEditor(c, a);
  if (a) return viewWorkflow(c, a);
  topbar(['Automations'], h('button', { class: 'btn primary', onclick: () => go('automations', 'new') }, '+ New workflow'));
  const g = S.status?.guards;
  if (g && (g.cycles_blocked + g.depth_blocked + g.rate_limited)) c.append(h('div', { class: 'banner warn' }, `Loop guards have intervened: ${g.cycles_blocked} cycles blocked · ${g.depth_blocked} depth limits · ${g.rate_limited} rate-limited triggers.`));
  S.listLen = S.workflows.length; S.listOpen = (i) => S.workflows[i] && go('automations', S.workflows[i].id);
  c.append(card('Workflows', S.workflows.length ? h('div', { class: 'list' }, S.workflows.map((w, i) => h('div', { class: 'li' + (i === S.selected ? ' sel' : ''), onclick: () => go('automations', w.id) },
    h('button', { class: 'switch', role: 'switch', 'aria-checked': String(w.enabled), 'aria-label': 'Enabled', onclick: (e) => { e.stopPropagation(); act('Toggle', () => api(`/workflows/${w.id}/enabled`, { method: 'POST', body: { enabled: !w.enabled } })).then(() => refresh('workflows')); } }),
    h('div', { class: 'grow' }, h('div', { class: 'title' }, w.name), h('div', { class: 'meta' }, `${triggerText(w.definition.trigger)} · ${w.definition.steps.length} step(s) · v${w.version}`)),
    w.last_run ? h('span', { class: 'row' }, statusBadge(w.last_run.status), h('span', { class: 'meta' }, ago(w.last_run.created_at))) : h('span', { class: 'meta' }, 'never run'),
    h('button', { class: 'btn sm', onclick: (e) => { e.stopPropagation(); runWorkflow(w.id); } }, '▶ Run')))) :
    empty('No workflows yet', 'Workflows react to events, run on schedules, chain steps, retry on failure and survive restarts.', h('button', { class: 'btn primary', onclick: () => go('automations', 'new') }, 'Create from a template'))));
  const recent = h('div', null, h('div', { class: 'muted card-b' }, 'Loading…'));
  c.append(card('Recent runs', recent));
  api('/runs?limit=15').then(runs => { clear(recent).append(runs.length ? h('div', { class: 'list' }, runs.map(runRow)) : empty('No runs yet')); }).catch(() => {});
}
function runRow(r) {
  return h('div', { class: 'li', onclick: () => go('automations', 'run', r.id) }, statusBadge(r.status), h('div', { class: 'grow' }, h('div', { class: 'title ellipsis' }, r.workflow_name),
    h('div', { class: 'meta ellipsis' }, `${r.trigger.type}${r.trigger.kind ? ' · ' + r.trigger.kind : ''} · step ${Math.min(r.current_step, r.total_steps)}/${r.total_steps}`, r.resumed_from ? ' · resumed' : '', r.error ? ' · ' + r.error : '')),
    h('span', { class: 'meta num' }, r.finished_at && r.started_at ? dur(r.finished_at - r.started_at) : ''), h('span', { class: 'meta' }, ago(r.created_at)));
}
async function runWorkflow(id) { const r = await act('Run workflow', () => api(`/workflows/${id}/run`, { method: 'POST', body: {} })); go('automations', 'run', r.run_id); }
function viewWorkflow(c, id) {
  const w = S.workflows.find(x => x.id === id);
  if (!w) { topbar([{ label: 'Automations', go: () => go('automations') }, '…']); c.append(empty('Workflow not found')); return; }
  topbar([{ label: 'Automations', go: () => go('automations') }, w.name],
    h('button', { class: 'btn', onclick: () => go('automations', id, 'edit') }, 'Edit'),
    h('button', { class: 'btn danger', onclick: () => confirmDialog(`Delete workflow “${w.name}”?`, 'Its run history is deleted too.', async () => { await act('Delete', () => api('/workflows/' + id, { method: 'DELETE' })); refresh('workflows'); go('automations'); }) }, 'Delete'),
    h('button', { class: 'btn primary', onclick: () => runWorkflow(id) }, '▶ Run now'));
  const d = w.definition;
  c.append(h('div', { class: 'grid g4' }, statCard('Trigger', triggerText(d.trigger), d.conditions?.length ? `${d.conditions.length} condition(s)` : 'no conditions'),
    statCard('Steps', d.steps.length, d.steps.map(s => s.name).join(' → ')), statCard('Concurrency', `${d.concurrency?.max ?? 1}`, `when busy: ${d.concurrency?.on_busy ?? 'skip'}`),
    statCard('On interrupt', d.on_interrupt || 'fail', 'after crash/shutdown')));
  const runsBox = h('div', null, h('div', { class: 'card-b muted' }, 'Loading…'));
  c.append(card('Run history', runsBox));
  api(`/runs?workflow_id=${encodeURIComponent(id)}&limit=50`).then(runs => clear(runsBox).append(runs.length ? h('div', { class: 'list' }, runs.map(runRow)) : empty('Never run'))).catch(() => {});
  c.append(card('Definition', h('div', { class: 'card-b' }, h('pre', { class: 'out' }, JSON.stringify(d, null, 2)))));
}
function viewWorkflowEditor(c, id) {
  const w = id ? S.workflows.find(x => x.id === id) : null;
  topbar([{ label: 'Automations', go: () => go('automations') }, w ? `Edit ${w.name}` : 'New workflow']);
  const ta = h('textarea', { class: 'input', id: 'wf-json', rows: 24, spellcheck: 'false', 'aria-label': 'Workflow definition JSON' });
  ta.value = JSON.stringify(w ? w.definition : WF_TEMPLATES['Notify when a project is discovered'], null, 2);
  const err = h('div');
  const save = async () => {
    clear(err);
    let def; try { def = JSON.parse(ta.value); } catch (e) { err.append(h('div', { class: 'banner err' }, 'Invalid JSON: ' + e.message)); return; }
    try {
      const r = w ? await api('/workflows/' + id, { method: 'PUT', body: def }) : await api('/workflows', { method: 'POST', body: def });
      toast('Workflow saved', r.name, 'ok'); await refresh('workflows'); go('automations', r.id);
    } catch (e) { err.append(h('div', { class: 'banner err' }, e.message)); }
  };
  c.append(h('div', { class: 'grid', style: { gridTemplateColumns: 'minmax(0,2fr) minmax(260px,1fr)' } },
    h('div', { class: 'col' }, err, ta, h('div', { class: 'row' }, h('button', { class: 'btn primary', onclick: save }, 'Save'), h('button', { class: 'btn', onclick: () => history.back() }, 'Cancel'), h('span', { class: 'muted' }, 'Validated by the engine on save.'))),
    h('div', { class: 'col' },
      !w ? card('Templates', h('div', { class: 'list' }, Object.keys(WF_TEMPLATES).map(k => h('div', { class: 'li', onclick: () => { ta.value = JSON.stringify(WF_TEMPLATES[k], null, 2); } }, k)))) : null,
      card('Reference', h('div', { class: 'card-b col dim', style: { fontSize: '12px' } },
        h('div', null, h('b', null, 'Triggers: '), 'manual · interval {every_secs} · cron {expr} · event {pattern} (e.g. project.*, task.finished, system.anomaly, plugin.<name>.*)'),
        h('div', null, h('b', null, 'Actions: '), 'exec {program,args,cwd,env} · project_task {project_id,task_id} · notify · emit {kind,payload} · delay {ms} · plugin {plugin,command,params} · scan · fail'),
        h('div', null, h('b', null, 'Step options: '), 'retry {max_attempts,backoff_ms,multiplier} · timeout_secs · continue_on_error · idempotent · when {path,op,value}'),
        h('div', null, h('b', null, 'Templates: '), h('code', null, '{{event.payload.x}}'), ', ', h('code', null, '{{steps.NAME.output}}'), ' — inserted into single arguments, never through a shell. The program itself cannot be templated.'),
        h('div', null, h('b', null, 'Loop safety: '), 'a workflow never re-triggers from events it caused; chains stop at the configured depth and per-minute rate.'))))));
}
function viewRun(c, id) {
  const box = h('div', { class: 'col' }, h('div', { class: 'muted' }, 'Loading…'));
  topbar([{ label: 'Automations', go: () => go('automations') }, 'Run ' + id.slice(0, 8)]);
  c.append(box);
  api('/runs/' + id).then(r => {
    topbar([{ label: 'Automations', go: () => go('automations') }, { label: r.workflow_name, go: () => go('automations', r.workflow_id) }, 'Run ' + id.slice(0, 8)],
      ['running', 'queued'].includes(r.status) ? h('button', { class: 'btn danger', onclick: () => act('Cancel', () => api(`/runs/${id}/cancel`, { method: 'POST' }), 'Cancellation requested') }, '■ Cancel') : null,
      ['interrupted', 'failed'].includes(r.status) ? h('button', { class: 'btn primary', onclick: () => act('Resume', () => api(`/runs/${id}/resume`, { method: 'POST' })).then(x => go('automations', 'run', x.run_id)), title: 'Start a new run from the last checkpoint' }, `⟲ Resume from step ${r.current_step + 1}`) : null);
    clear(box);
    box.append(h('div', { class: 'grid g4' }, h('div', { class: 'card stat' }, h('div', { class: 'label' }, 'Status'), h('div', { class: 'value', style: { fontSize: '16px' } }, statusBadge(r.status))),
      statCard('Trigger', r.trigger.type, r.trigger.kind || ''), statCard('Progress', `${Math.min(r.current_step, r.total_steps)} / ${r.total_steps}`, 'checkpointed steps'),
      statCard('Duration', r.started_at ? dur((r.finished_at || Date.now()) - r.started_at) : '–', 'started ' + ago(r.created_at))));
    if (r.error) box.append(h('div', { class: 'banner ' + (r.status === 'interrupted' ? 'warn' : 'err') }, r.error));
    if (r.resumed_from) box.append(h('div', { class: 'banner info' }, 'Resumed from run ', h('a', { href: '#/automations/run/' + r.resumed_from }, r.resumed_from.slice(0, 8))));
    box.append(card('Steps', h('div', { class: 'card-b steps' }, r.steps.length ? r.steps.map((s, i) => h('div', { class: 'step' },
      h('div', { class: 'rail' }, h('span', { class: 'dot ' + ({ succeeded: 'ok', failed: 'err', running: 'run', interrupted: 'warn' }[s.status] || '') }), i < r.steps.length - 1 ? h('span', { class: 'line' }) : null),
      h('div', { class: 'col', style: { gap: '4px' } }, h('div', { class: 'row' }, h('b', null, s.name), s.attempt > 1 ? h('span', { class: 'chip' }, 'attempt ' + s.attempt) : null, statusBadge(s.status), h('span', { class: 'muted right' }, s.finished_at ? dur(s.finished_at - s.started_at) : time(s.started_at))),
        s.error ? h('div', { style: { color: 'var(--err)' } }, s.error) : null,
        s.output ? h('pre', { class: 'out' }, prettyOut(s.output)) : null))) : h('div', { class: 'muted' }, 'No steps executed yet.'))));
    const live = S.runOutputs[id];
    if (r.status === 'running') box.append(card('Live output', h('div', { class: 'card-b' }, h('pre', { class: 'out', 'data-run': id }, (live || []).join('\n')))));
  }).catch(e => clear(box).append(h('div', { class: 'banner err' }, e.message)));
}
function prettyOut(o) { try { const v = JSON.parse(o); if (v && typeof v === 'object' && 'output' in v) return `exit ${v.exit_code} · ${dur(v.duration_ms)}\n${v.output}`; return JSON.stringify(v, null, 2); } catch { return o; } }

// ------------------------------------------------------------------ activity / tasks
function taskRow(t) {
  return h('div', { class: 'li', onclick: () => go('activity', t.id) }, statusBadge(t.status), h('div', { class: 'grow' }, h('div', { class: 'title ellipsis' }, t.label), h('div', { class: 'meta mono ellipsis' }, t.command.join(' '))),
    h('span', { class: 'meta num' }, t.finished_at ? dur(t.finished_at - t.started_at) : ''), h('span', { class: 'meta' }, ago(t.started_at)));
}
function viewActivity(c) {
  const id = S.route.parts[0];
  if (id) {
    const t = S.tasks.find(x => x.id === id);
    topbar([{ label: 'Tasks & Activity', go: () => go('activity') }, t ? t.label : id.slice(0, 8)],
      t?.status === 'running' ? h('button', { class: 'btn danger', onclick: () => act('Cancel', () => api(`/tasks/${id}/cancel`, { method: 'POST' }), 'Cancelling…') }, '■ Cancel') : null);
    if (!t) { c.append(h('div', { class: 'muted' }, 'Starting…')); refresh('tasks'); return; }
    c.append(h('div', { class: 'grid g4' }, h('div', { class: 'card stat' }, h('div', { class: 'label' }, 'Status'), h('div', { class: 'value', style: { fontSize: '16px' } }, statusBadge(t.status))),
      statCard('Exit code', t.exit_code ?? '–', ''), statCard('Duration', dur((t.finished_at || Date.now()) - t.started_at), 'started ' + ago(t.started_at)), statCard('Directory', '', t.cwd)));
    c.append(h('div', { class: 'mono dim' }, '$ ', t.command.join(' ')));
    const out = t.status === 'running' ? (S.runOutputs[id] || []).join('\n') : t.output;
    c.append(h('pre', { class: 'out', 'data-run': id, style: { maxHeight: '60vh' } }, out || (t.status === 'running' ? '' : '(no output)')));
    return;
  }
  topbar(['Tasks & Activity']);
  c.append(h('div', { class: 'grid g2' },
    card('Task runs', S.tasks.length ? h('div', { class: 'list' }, S.tasks.slice(0, 50).map(taskRow)) : empty('No tasks run yet', 'Run tasks from a project’s Tasks tab or via automations.')),
    card('Event stream', S.events.length ? h('div', { class: 'list' }, S.events.slice(0, 60).map(eventRow)) : empty('No events this session'))));
  const audit = h('div', null);
  c.append(card('Security audit log', audit));
  api('/audit?limit=40').then(rows => clear(audit).append(rows.length ? h('table', { class: 'tbl' }, h('thead', null, h('tr', null, ['Time', 'Actor', 'Action', 'Outcome', 'Detail'].map(x => h('th', null, x)))),
    h('tbody', null, rows.map(r => h('tr', null, h('td', { class: 'muted' }, time(r.ts)), h('td', { class: 'mono' }, r.actor), h('td', { class: 'mono' }, r.action),
      h('td', null, h('span', { class: 'badge ' + (r.outcome === 'denied' ? 'b-err' : 'b-ok') }, r.outcome)), h('td', { class: 'mono muted ellipsis', style: { maxWidth: '420px' } }, JSON.stringify(r.detail)))))) : empty('Audit log is empty'))).catch(() => {});
}

// ------------------------------------------------------------------ system
let histRange = '1h';
function viewSystem(c) {
  topbar(['System'], h('select', { class: 'input', 'aria-label': 'History range', onchange: (e) => { histRange = e.target.value; renderView(); } }, ['15m', '1h', '6h', '24h', '7d'].map(r => h('option', { value: r, selected: r === histRange }, 'History: ' + r))));
  const s = S.sample;
  if (!s) { c.append(empty('Collecting first samples…', 'Live metrics stream in every couple of seconds while this view is open.')); }
  c.append(h('div', { class: 'grid g4', id: 'sys-stats' }));
  c.append(h('div', { class: 'grid g2' },
    card('CPU (live)', h('div', { class: 'card-b col' }, h('canvas', { class: 'chart', id: 'ch-cpu' }), h('div', { class: 'cores', id: 'cores' }))),
    card('Memory & network (live)', h('div', { class: 'card-b col' }, h('canvas', { class: 'chart', id: 'ch-mem' }), h('div', { class: 'legend' }, h('span', null, h('i', { style: { background: 'var(--accent)' } }), 'memory %'), h('span', null, h('i', { style: { background: 'var(--ok)' } }), 'rx'), h('span', null, h('i', { style: { background: 'var(--warn)' } }), 'tx'))))));
  const hist = h('div', { class: 'card-b' }, h('canvas', { class: 'chart', id: 'ch-hist', style: { height: '160px' } }), h('div', { class: 'legend' }, h('span', null, h('i', { style: { background: 'var(--accent)' } }), 'CPU avg'), h('span', null, h('i', { style: { background: 'var(--err)' } }), 'CPU max'), h('span', null, h('i', { style: { background: 'var(--ok)' } }), 'memory')));
  c.append(card('History (' + histRange + ')', hist));
  api('/system/history?range=' + histRange).then(pts => {
    const cv = $('#ch-hist'); if (!cv) return;
    if (!pts.length) { hist.prepend(h('div', { class: 'muted' }, 'No persisted history for this range yet (samples are stored every 10 s).')); return; }
    const memTotal = S.sample?.mem_total || 1;
    drawChart(cv, [{ data: pts.map(p => p.cpu), color: 'accent' }, { data: pts.map(p => p.cpu_max), color: 'err' }, { data: pts.map(p => pct(p.mem_used, memTotal)), color: 'ok' }], 100, pts.map(p => p.ts));
  }).catch(() => {});
  const procs = h('div', { id: 'procs' }); const diag = h('div', { id: 'diag' }); const anom = h('div');
  c.append(h('div', { class: 'grid g2' }, card('Diagnostics', diag), card('Top processes', procs)));
  c.append(card('Anomalies', anom));
  api('/system/diagnostics').then(ds => { clear(diag).append(h('div', { class: 'list' }, ds.map(d => h('div', { class: 'li', style: { cursor: 'default', alignItems: 'flex-start' } },
    h('span', { class: 'badge ' + ({ ok: 'b-ok', info: 'b-info', warning: 'b-warn', critical: 'b-err' }[d.severity] || 'b-mute') }, d.severity),
    h('div', { class: 'grow' }, h('div', { class: 'title' }, d.title), h('div', { class: 'meta' }, d.detail), d.action ? h('div', { class: 'meta', style: { color: 'var(--accent)' } }, '→ ' + d.action) : null))))); }).catch(() => {});
  api('/system/anomalies').then(as => clear(anom).append(as.length ? h('div', { class: 'list' }, as.slice(0, 30).map(a => h('div', { class: 'li', style: { cursor: 'default' } },
    h('span', { class: 'badge ' + (a.severity === 'critical' ? 'b-err' : 'b-warn') }, a.severity), h('span', { class: 'chip mono' }, a.kind), h('span', { class: 'grow ellipsis' }, a.message),
    a.resolved_at ? h('span', { class: 'badge b-ok' }, 'resolved ' + ago(a.resolved_at)) : h('span', { class: 'badge b-warn' }, 'active'), h('span', { class: 'meta' }, ago(a.ts))))) : empty('No anomalies recorded', 'Sustained CPU, memory, disk or per-process spikes appear here.'))).catch(() => {});
  api('/system/current').then(d => { if (d.live?.length && S.live.length < d.live.length) S.live = d.live; if (d.sample) S.sample = d.sample; S.processes = d.processes; updateLiveWidgets(); }).catch(() => {});
  updateLiveWidgets();
}
function updateLiveWidgets() {
  const s = S.sample; if (!s) return;
  const spark = $('#dash-spark'); if (spark) { drawChart(spark, [{ data: S.live.slice(-60).map(x => x.cpu), color: 'accent' }], 100, null, true); const v = $('#dash-cpu .value'); if (v) v.textContent = `${s.cpu.toFixed(0)}% · ${pct(s.mem_used, s.mem_total).toFixed(0)}%`; }
  const st = $('#sys-stats');
  if (st) {
    clear(st).append(statCard('CPU', s.cpu.toFixed(1) + '%', `load ${s.load1.toFixed(2)} · ${s.per_core.length} cores`),
      statCard('Memory', pct(s.mem_used, s.mem_total).toFixed(0) + '%', `${fmtBytes(s.mem_used)} of ${fmtBytes(s.mem_total)}` + (s.swap_total ? ` · swap ${fmtBytes(s.swap_used)}` : '')),
      statCard('Disk (all volumes)', pct(s.disk_used, s.disk_total).toFixed(0) + '%', s.disks.map(d => `${d.mount} ${pct(d.used, d.total).toFixed(0)}%`).join(' · ')),
      statCard('Network', '↓ ' + fmtRate(s.net_rx), '↑ ' + fmtRate(s.net_tx)),
      statCard('FORGE overhead', s.self_cpu.toFixed(2) + '% CPU', `${fmtBytes(s.self_mem)} RSS · sample cost ${(s.sample_cost_us / 1000).toFixed(1)} ms`));
  }
  const cpu = $('#ch-cpu'); if (cpu) drawChart(cpu, [{ data: S.live.map(x => x.cpu), color: 'accent' }], 100, S.live.map(x => x.ts));
  const mem = $('#ch-mem');
  if (mem) {
    const maxNet = Math.max(1, ...S.live.map(x => Math.max(x.net_rx, x.net_tx)));
    drawChart(mem, [{ data: S.live.map(x => pct(x.mem_used, x.mem_total)), color: 'accent' }, { data: S.live.map(x => x.net_rx * 100 / maxNet), color: 'ok' }, { data: S.live.map(x => x.net_tx * 100 / maxNet), color: 'warn' }], 100, S.live.map(x => x.ts));
  }
  const cores = $('#cores'); if (cores) { clear(cores).append(...s.per_core.map((v, i) => h('div', { class: 'core', title: `core ${i}: ${v.toFixed(0)}%` }, h('i', { style: { height: v + '%' } })))); }
  const procs = $('#procs');
  if (procs && S.processes.length) clear(procs).append(h('table', { class: 'tbl' }, h('thead', null, h('tr', null, ['Process', 'PID', 'CPU', 'Memory', 'Uptime'].map(x => h('th', null, x)))),
    h('tbody', null, S.processes.slice(0, 12).map(p => h('tr', null, h('td', { class: 'mono ellipsis', style: { maxWidth: '200px' } }, p.name), h('td', { class: 'muted' }, p.pid),
      h('td', { style: { color: p.cpu > 50 ? 'var(--warn)' : null } }, p.cpu.toFixed(1) + '%'), h('td', null, fmtBytes(p.mem)), h('td', { class: 'muted' }, dur(p.run_time * 1000)))))));
}
function cssVar(n) { return getComputedStyle(document.documentElement).getPropertyValue('--' + n).trim(); }
function drawChart(cv, series, max, ts, spark) {
  const dpr = window.devicePixelRatio || 1; const w = cv.clientWidth, hgt = cv.clientHeight; if (!w || !hgt) return;
  cv.width = w * dpr; cv.height = hgt * dpr; const g = cv.getContext('2d'); g.scale(dpr, dpr); g.clearRect(0, 0, w, hgt);
  const padL = spark ? 0 : 30, padB = spark ? 0 : 16, pw = w - padL, ph = hgt - padB;
  if (!spark) {
    g.strokeStyle = cssVar('border'); g.fillStyle = cssVar('text-3'); g.font = '10px ' + cssVar('mono'); g.lineWidth = 1;
    for (const f of [0, .5, 1]) { const y = Math.round(ph - f * ph) + .5; g.beginPath(); g.moveTo(padL, y); g.lineTo(w, y); g.stroke(); g.fillText(Math.round(f * max) + (max === 100 ? '%' : ''), 0, Math.max(9, y + 3)); }
    if (ts?.length > 1) { g.fillText(new Date(ts[0]).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }), padL, hgt - 3); const l = new Date(ts[ts.length - 1]).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }); g.fillText(l, w - g.measureText(l).width, hgt - 3); }
  }
  for (const s of series) {
    const d = s.data; if (d.length < 2) continue;
    g.strokeStyle = cssVar(s.color); g.lineWidth = 1.5; g.beginPath();
    d.forEach((v, i) => { const x = padL + (i / (d.length - 1)) * pw; const y = ph - Math.min(1, Math.max(0, v / max)) * ph; i ? g.lineTo(x, y) : g.moveTo(x, y); });
    g.stroke();
    if (series.length === 1) { g.lineTo(padL + pw, ph); g.lineTo(padL, ph); g.closePath(); g.globalAlpha = .12; g.fillStyle = cssVar(s.color); g.fill(); g.globalAlpha = 1; }
  }
}

// ------------------------------------------------------------------ plugins
let permDefs = [];
function viewPlugins(c) {
  const name = S.route.parts[0];
  if (name) return viewPlugin(c, name);
  topbar(['Plugins'], h('button', { class: 'btn primary', onclick: installDialog }, '+ Install from folder'));
  const st = S.status?.sandbox;
  if (st) c.append(h('div', { class: 'banner ' + (st.bubblewrap ? 'info' : 'warn') }, st.bubblewrap
    ? `Plugins run as separate processes inside a bubblewrap sandbox: no access to your home directory or network unless you grant it. Plugin API v${S.status.plugin_api}.`
    : 'Bubblewrap is unavailable — ' + (st.required ? 'plugins are blocked until it is installed.' : 'plugins run without an OS sandbox (only rlimits and permission checks).')));
  c.append(card('Installed plugins', S.plugins.length ? h('div', { class: 'list' }, S.plugins.map(p => h('div', { class: 'li', onclick: () => go('plugins', p.name) },
    h('span', { class: 'dot ' + (p.running ? 'ok' : p.status === 'quarantined' || p.status === 'error' ? 'err' : '') }),
    h('div', { class: 'grow' }, h('div', { class: 'row' }, h('span', { class: 'title' }, p.name), h('span', { class: 'muted' }, 'v' + p.version)), h('div', { class: 'meta ellipsis' }, p.manifest.description || '—')),
    p.compatible ? null : h('span', { class: 'badge b-warn', title: p.compat_error }, 'incompatible'), statusBadge(p.running ? 'running' : p.status), p.crash_count ? h('span', { class: 'chip', style: { color: 'var(--err)' } }, p.crash_count + ' crashes') : null))) :
    empty('No plugins installed', 'Install a plugin folder containing forge-plugin.toml. Example plugins ship in the repository’s plugins/ directory.', h('button', { class: 'btn primary', onclick: installDialog }, 'Install plugin'))));
}
function installDialog() {
  const path = h('input', { class: 'input', id: 'plugin-path', placeholder: '/absolute/path/to/plugin-folder' });
  modal('Install plugin', h('div', { class: 'col' }, h('div', { class: 'field' }, h('label', { for: 'plugin-path' }, 'Plugin folder'), path, h('div', { class: 'hint' }, 'The folder is validated (manifest, no symlinks, size limits), hashed and copied. It starts disabled; you review permissions before enabling.'))),
    [['Install', async () => { const p = await act('Install', () => api('/plugins/install', { method: 'POST', body: { path: path.value.trim() } }), 'Plugin installed'); await refresh('plugins'); go('plugins', p.name); return true; }, 'primary']]);
  setTimeout(() => path.focus(), 0);
}
function viewPlugin(c, name) {
  const p = S.plugins.find(x => x.name === name);
  if (!p) { topbar([{ label: 'Plugins', go: () => go('plugins') }, name]); c.append(empty('Plugin not found')); return; }
  topbar([{ label: 'Plugins', go: () => go('plugins') }, p.name],
    p.enabled ? h('button', { class: 'btn', onclick: () => act('Restart', () => api(`/plugins/${name}/restart`, { method: 'POST' }), 'Restarted').then(() => refresh('plugins')) }, '↻ Restart') : null,
    p.enabled ? h('button', { class: 'btn', onclick: () => act('Disable', () => api(`/plugins/${name}/disable`, { method: 'POST' }), 'Disabled').then(() => refresh('plugins')) }, 'Disable')
      : h('button', { class: 'btn primary', disabled: !p.compatible, onclick: () => enableDialog(p) }, 'Review & enable'),
    h('button', { class: 'btn danger', onclick: () => confirmDialog(`Uninstall ${name}?`, 'Its files and stored data are removed.', async () => { await act('Uninstall', () => api('/plugins/' + name, { method: 'DELETE' })); refresh('plugins'); go('plugins'); }) }, 'Uninstall'));
  if (!p.compatible) c.append(h('div', { class: 'banner warn' }, p.compat_error));
  if (p.last_error && !p.running) c.append(h('div', { class: 'banner err' }, h('pre', { style: { margin: 0, whiteSpace: 'pre-wrap' } }, p.last_error)));
  c.append(h('div', { class: 'grid g4' }, h('div', { class: 'card stat' }, h('div', { class: 'label' }, 'Status'), h('div', { class: 'value', style: { fontSize: '16px' } }, statusBadge(p.running ? 'running' : p.status))),
    statCard('Sandbox', p.sandbox || '–', p.pid ? 'pid ' + p.pid : 'not running'), statCard('Crashes', p.crash_count, 'auto-restart with backoff; quarantined after repeated crashes'), statCard('API', p.manifest.forge_api, 'host provides ' + (S.status?.plugin_api || '?'))));
  c.append(h('div', { class: 'grid g2' },
    card('Permissions', h('div', { class: 'list' }, p.manifest.permissions.length ? p.manifest.permissions.map(perm => h('div', { class: 'li', style: { cursor: 'default' } },
      h('span', { class: 'badge ' + (p.granted.includes(perm) ? 'b-ok' : 'b-mute') }, p.granted.includes(perm) ? 'granted' : 'not granted'), h('span', { class: 'mono' }, perm),
      h('span', { class: 'meta grow' }, permDefs.find(d => d.id === perm)?.description || ''))) : h('div', { class: 'card-b muted' }, 'Requests no permissions.'))),
    card('Commands', p.manifest.commands.length ? h('div', { class: 'list' }, p.manifest.commands.map(cmd => h('div', { class: 'li', style: { cursor: 'default' } },
      h('div', { class: 'grow' }, h('div', { class: 'title' }, cmd.title), h('div', { class: 'meta' }, cmd.description || cmd.id)),
      h('button', { class: 'btn sm', disabled: !p.running, onclick: () => invokePlugin(name, cmd) }, '▶ Run')))) : empty('No commands'))));
  const out = h('pre', { class: 'out', id: 'plugin-out' }, p.running ? 'Run one of the commands above to see its result here.' : 'Enable the plugin to run its commands.');
  c.append(card('Last command result', h('div', { class: 'card-b' }, out)));
  const logs = h('pre', { class: 'out' }, 'Loading…');
  c.append(card('Logs', h('div', { class: 'card-b' }, logs)));
  api(`/plugins/${name}/logs`).then(l => { logs.textContent = l.join('\n') || '(empty)'; logs.scrollTop = logs.scrollHeight; }).catch(() => {});
}
async function invokePlugin(name, cmd) {
  const out = $('#plugin-out'); if (out) out.textContent = 'Running ' + cmd.id + '…';
  try { const r = await api(`/plugins/${name}/invoke`, { method: 'POST', body: { command: cmd.id, params: {} } }); if ($('#plugin-out')) $('#plugin-out').textContent = JSON.stringify(r, null, 2); }
  catch (e) { if ($('#plugin-out')) $('#plugin-out').textContent = 'Error: ' + e.message; toast('Plugin command failed', e.message, 'err'); }
}
function enableDialog(p) {
  const boxes = p.manifest.permissions.map(perm => ({ perm, el: h('input', { type: 'checkbox', checked: true, id: 'perm-' + perm }) }));
  modal(`Enable ${p.name}`, h('div', { class: 'col' },
    h('div', { class: 'dim' }, `${p.name} v${p.version}${p.manifest.author ? ' by ' + p.manifest.author : ''} requests:`),
    boxes.length ? boxes.map(b => h('label', { class: 'row', for: 'perm-' + b.perm, style: { alignItems: 'flex-start' } }, b.el, h('div', null, h('div', { class: 'mono' }, b.perm), h('div', { class: 'muted' }, permDefs.find(d => d.id === b.perm)?.description || '')))) : h('div', { class: 'muted' }, 'No permissions.'),
    h('div', { class: 'muted' }, 'You can grant a subset. Calls needing a permission you did not grant are denied and logged.')),
    [['Enable', async () => { await act('Enable', () => api(`/plugins/${p.name}/enable`, { method: 'POST', body: { permissions: boxes.filter(b => b.el.checked).map(b => b.perm) } }), 'Plugin enabled'); refresh('plugins'); return true; }, 'primary']]);
}

// ------------------------------------------------------------------ settings
function viewSettings(c) {
  topbar(['Settings']);
  if (!S.config) { c.append(h('div', { class: 'muted' }, 'Loading…')); api('/config').then(x => { S.config = x; renderView(); }); return; }
  const cfg = structuredClone(S.config.config); const rep = S.config.report;
  if (rep.quarantined) c.append(h('div', { class: 'banner warn' }, `The configuration file was corrupt and has been quarantined to ${rep.quarantined}. Loaded from: ${rep.source}.`));
  if (rep.read_only) c.append(h('div', { class: 'banner warn' }, 'Configuration was written by a newer FORGE version and is read-only.'));
  const save = async (okMsg = 'Settings saved') => { try { const r = await api('/config', { method: 'PUT', body: cfg }); S.config.config = r; toast(okMsg, '', 'ok'); applyTheme(r.ui.theme); S.shortcuts = r.ui.shortcuts; renderView(); } catch (e) { toast('Not saved', e.message, 'err'); } };
  const num = (obj, key, label, hint) => h('div', { class: 'field' }, h('label', null, label), h('input', { class: 'input', type: 'number', value: obj[key], onchange: (e) => { obj[key] = Number(e.target.value); } }), hint ? h('div', { class: 'hint' }, hint) : null);
  const bool = (obj, key, label) => h('label', { class: 'row' }, h('button', { class: 'switch', role: 'switch', 'aria-checked': String(!!obj[key]), onclick: (e) => { obj[key] = !obj[key]; e.currentTarget.setAttribute('aria-checked', String(obj[key])); } }), label);

  const rootIn = h('input', { class: 'input grow', placeholder: '/home/you/projects', id: 'root-in' });
  c.append(card('Workspace', h('div', { class: 'card-b col' },
    h('div', { class: 'col' }, cfg.workspace.roots.length ? cfg.workspace.roots.map((r, i) => h('div', { class: 'row' }, h('span', { class: 'mono grow' }, r), h('button', { class: 'btn sm ghost danger', onclick: () => { cfg.workspace.roots.splice(i, 1); save('Root removed'); } }, 'Remove'))) : h('div', { class: 'muted' }, 'No workspace roots configured.')),
    h('div', { class: 'row' }, rootIn, h('button', { class: 'btn', onclick: () => { const v = rootIn.value.trim(); if (v) { cfg.workspace.roots.push(v); save('Root added — rescan to discover projects'); } } }, 'Add root')),
    h('div', { class: 'form-grid' }, num(cfg.workspace, 'scan_depth', 'Scan depth', 'Directory levels below each root'), num(cfg.workspace, 'auto_scan_interval_secs', 'Auto-scan interval (s)')),
    h('div', null, h('button', { class: 'btn primary', onclick: () => save() }, 'Save')))));

  c.append(card('Appearance', h('div', { class: 'card-b row wrap' }, ['system', 'dark', 'light'].map(t => h('button', { class: 'btn' + (cfg.ui.theme === t ? ' primary' : ''), onclick: () => { cfg.ui.theme = t; save('Theme updated'); } }, t)))));

  const scRows = Object.entries(cfg.ui.shortcuts).sort();
  c.append(card('Keyboard shortcuts', h('div', { class: 'card-b col' },
    h('div', { class: 'muted' }, 'Use "mod" for Ctrl/⌘, "+" for chords, and a space for sequences (e.g. "g p").'),
    h('table', { class: 'tbl' }, h('tbody', null, scRows.map(([k, v]) => h('tr', null, h('td', { class: 'mono' }, k), h('td', null, h('input', { class: 'input mono', value: v, onchange: (e) => { cfg.ui.shortcuts[k] = e.target.value.trim(); } })))))),
    h('div', null, h('button', { class: 'btn primary', onclick: () => save('Shortcuts saved') }, 'Save shortcuts')))));

  const allow = h('textarea', { class: 'input', rows: 3 }); allow.value = cfg.exec.allowed_programs.join(' ');
  c.append(card('Command execution', h('div', { class: 'card-b col' },
    h('div', { class: 'field' }, h('label', null, 'Allowed programs (space-separated)'), allow, h('div', { class: 'hint' }, 'Commands never run through a shell. Adding a shell (bash, sh) here lets automations run arbitrary scripts — changes are audited.')),
    h('div', { class: 'form-grid' }, num(cfg.exec, 'default_timeout_secs', 'Default timeout (s)'), num(cfg.exec, 'max_output_bytes', 'Max captured output (bytes)'), num(cfg.exec, 'max_concurrent', 'Max concurrent commands')),
    h('div', null, h('button', { class: 'btn primary', onclick: () => { cfg.exec.allowed_programs = allow.value.split(/\s+/).filter(Boolean); save(); } }, 'Save')))));

  c.append(card('Automation & monitoring', h('div', { class: 'card-b col' },
    h('div', { class: 'form-grid' }, num(cfg.automation, 'max_parallel_runs', 'Max parallel runs'), num(cfg.automation, 'max_chain_depth', 'Max event chain depth', 'Stops runaway trigger chains'),
      num(cfg.automation, 'max_runs_per_minute', 'Max runs / workflow / minute'), num(cfg.monitor, 'sample_interval_ms', 'Sample interval while watching (ms)'),
      num(cfg.monitor, 'idle_sample_interval_ms', 'Sample interval when idle (ms)'), num(cfg.monitor, 'process_interval_ms', 'Process scan interval (ms)'),
      num(cfg.monitor, 'cpu_alert_percent', 'CPU alert %'), num(cfg.monitor, 'mem_alert_percent', 'Memory alert %'), num(cfg.monitor, 'retention_hours', 'Raw metric retention (h)')),
    h('div', { class: 'row wrap' }, bool(cfg.automation, 'enabled', 'Automation enabled'), bool(cfg.monitor, 'enabled', 'Monitoring enabled')),
    h('div', null, h('button', { class: 'btn primary', onclick: () => save() }, 'Save')))));

  c.append(card('Plugins', h('div', { class: 'card-b col' },
    h('div', { class: 'row wrap' }, bool(cfg.plugins, 'enabled', 'Plugins enabled'), bool(cfg.plugins, 'require_sandbox', 'Require OS sandbox (recommended)')),
    h('div', { class: 'form-grid' }, num(cfg.plugins, 'request_timeout_ms', 'Request timeout (ms)'), num(cfg.plugins, 'max_restarts', 'Max restarts / 5 min'), num(cfg.plugins, 'memory_limit_mb', 'Memory limit (MB)')),
    h('div', null, h('button', { class: 'btn primary', onclick: () => save() }, 'Save')))));

  const backups = h('div', { class: 'card-b col' }, h('div', { class: 'muted' }, 'Loading…'));
  c.append(card('Configuration file', backups));
  api('/config/backups').then(bs => {
    clear(backups).append(h('div', { class: 'row wrap' }, h('span', { class: 'muted' }, 'File:'), h('span', { class: 'mono' }, S.config.path), h('span', { class: 'chip' }, 'schema v' + cfg.schema_version), h('span', { class: 'chip' }, 'loaded from ' + rep.source)),
      h('div', { class: 'muted' }, 'Every save is atomic and keeps a rotating backup. A corrupt file is quarantined and the newest valid backup is restored automatically.'),
      bs.length ? h('div', { class: 'list' }, bs.map(b => h('div', { class: 'row' }, h('span', { class: 'mono grow' }, b), h('button', { class: 'btn sm', onclick: () => confirmDialog('Restore ' + b + '?', 'The current configuration is backed up first.', async () => { S.config.config = await act('Restore', () => api('/config/restore', { method: 'POST', body: { name: b } }), 'Restored'); renderView(); }) }, 'Restore')))) : h('div', { class: 'muted' }, 'No backups yet.'));
    if (S.status) backups.append(h('div', { class: 'muted' }, `Data: ${S.status.data_dir} · DB schema v${S.status.schema_version}`));
  }).catch(() => {});
}

// ------------------------------------------------------------------ modal / confirm
function modal(title, body, actions) {
  closeModal();
  const ov = h('div', { class: 'overlay', id: 'modal', onclick: (e) => { if (e.target === ov) closeModal(); } });
  const err = h('div');
  const m = h('div', { class: 'modal', role: 'dialog', 'aria-modal': 'true', 'aria-label': title }, h('div', { class: 'modal-h' }, title), h('div', { class: 'modal-b' }, err, body),
    h('div', { class: 'modal-f' }, h('button', { class: 'btn', onclick: closeModal }, 'Cancel'), actions.map(([label, fn, kind]) => h('button', { class: 'btn ' + (kind || ''), onclick: async () => { try { if (await fn()) closeModal(); } catch (e) { clear(err).append(h('div', { class: 'banner err' }, e.message)); } } }, label))));
  ov.appendChild(m); document.body.appendChild(ov);
}
function closeModal() { $('#modal')?.remove(); }
function confirmDialog(title, msg, fn) { modal(title, h('div', { class: 'dim' }, msg), [['Confirm', async () => { await fn(); return true; }, 'danger']]); }

// ------------------------------------------------------------------ command palette
let palSel = 0;
function paletteCommands() {
  const cmds = [];
  VIEWS.forEach(v => cmds.push({ label: 'Go to ' + v.label, group: 'Navigate', hint: scLabel(v.sc), run: () => go(v.id) }));
  cmds.push({ label: 'Scan workspace', group: 'Action', hint: scLabel('workspace.scan'), run: scanNow });
  cmds.push({ label: 'Toggle theme', group: 'Action', hint: scLabel('toggle.theme'), run: toggleTheme });
  cmds.push({ label: 'New workflow', group: 'Action', run: () => go('automations', 'new') });
  cmds.push({ label: 'Install plugin', group: 'Action', run: installDialog });
  cmds.push({ label: 'Keyboard shortcuts', group: 'Help', hint: '?', run: shortcutsHelp });
  S.projects.filter(p => !p.missing).forEach(p => {
    cmds.push({ label: p.name, sub: p.path, group: 'Project', run: () => go('projects', p.id) });
    p.tasks.forEach(t => cmds.push({ label: `${p.name}: ${t.label}`, group: 'Run task', run: () => runTask(p.id, t.id) }));
  });
  S.workflows.forEach(w => cmds.push({ label: 'Run workflow: ' + w.name, group: 'Automation', run: () => runWorkflow(w.id) }));
  S.plugins.filter(p => p.running).forEach(p => p.manifest.commands.forEach(cm => cmds.push({ label: `${p.name}: ${cm.title}`, group: 'Plugin', run: () => { go('plugins', p.name); setTimeout(() => invokePlugin(p.name, cm), 50); } })));
  return cmds;
}
function fuzzy(q, s) {
  q = q.toLowerCase(); s = s.toLowerCase(); if (!q) return 1;
  if (s.includes(q)) return 100 - s.indexOf(q);
  let i = 0, score = 0; for (const ch of s) { if (ch === q[i]) { i++; score++; } if (i === q.length) return score; }
  return 0;
}
function openPalette() {
  if ($('#palette')) return;
  const all = paletteCommands();
  const input = h('input', { placeholder: 'Type a command, project, task or workflow…', 'aria-label': 'Command', role: 'combobox', 'aria-expanded': 'true', 'aria-controls': 'pal-results' });
  const res = h('div', { class: 'results', id: 'pal-results', role: 'listbox' });
  let items = [];
  const draw = () => {
    items = all.map(c => ({ c, s: fuzzy(input.value, c.label + ' ' + (c.sub || '')) })).filter(x => x.s > 0).sort((a, b) => b.s - a.s).slice(0, 50).map(x => x.c);
    palSel = Math.min(palSel, Math.max(0, items.length - 1));
    clear(res).append(items.length ? items.map((c, i) => h('div', { class: 'pal-item' + (i === palSel ? ' sel' : ''), role: 'option', 'aria-selected': i === palSel, onclick: () => { close(); c.run(); }, onmousemove: () => { if (palSel !== i) { palSel = i; draw(); } } },
      h('span', { class: 'ellipsis' }, c.label), c.sub ? h('span', { class: 'muted ellipsis mono', style: { fontSize: '11px' } }, c.sub) : null, c.hint ? h('span', { class: 'kbd' }, c.hint) : null, h('span', { class: 'group' }, c.group))) : h('div', { class: 'empty' }, 'No matches'));
    res.querySelector('.sel')?.scrollIntoView({ block: 'nearest' });
  };
  const ov = h('div', { class: 'overlay', id: 'palette', onclick: (e) => { if (e.target === ov) close(); } },
    h('div', { class: 'palette', role: 'dialog', 'aria-label': 'Command palette' }, input, res, h('div', { class: 'pal-foot' }, h('span', null, h('span', { class: 'kbd' }, '↑↓'), ' navigate'), h('span', null, h('span', { class: 'kbd' }, '↵'), ' run'), h('span', null, h('span', { class: 'kbd' }, 'esc'), ' close'))));
  const close = () => ov.remove();
  input.addEventListener('input', () => { palSel = 0; draw(); });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown') { palSel = Math.min(items.length - 1, palSel + 1); draw(); e.preventDefault(); }
    else if (e.key === 'ArrowUp') { palSel = Math.max(0, palSel - 1); draw(); e.preventDefault(); }
    else if (e.key === 'Enter') { const c = items[palSel]; close(); c?.run(); e.preventDefault(); }
    else if (e.key === 'Escape') { close(); e.preventDefault(); }
  });
  document.body.appendChild(ov); palSel = 0; draw(); input.focus();
}
function shortcutsHelp() {
  const rows = Object.entries(S.shortcuts).sort().map(([k, v]) => h('tr', null, h('td', null, k), h('td', null, v.split(' ').map(x => h('span', { class: 'kbd', style: { marginRight: '4px' } }, x.replace('mod', isMac ? '⌘' : 'Ctrl'))))));
  rows.push(h('tr', null, h('td', null, 'list navigation'), h('td', null, h('span', { class: 'kbd' }, 'j'), ' ', h('span', { class: 'kbd' }, 'k'), ' ', h('span', { class: 'kbd' }, '↵'))));
  rows.push(h('tr', null, h('td', null, 'back / close'), h('td', null, h('span', { class: 'kbd' }, 'esc'))));
  modal('Keyboard shortcuts', h('table', { class: 'tbl' }, h('tbody', null, rows)), []);
}

// ------------------------------------------------------------------ keyboard
const isMac = /Mac|iPhone|iPad/.test(navigator.platform);
function scLabel(action) { const s = S.shortcuts[action]; return s ? s.replace('mod', isMac ? '⌘' : 'Ctrl').replace(/\+/g, isMac ? '' : '+') : ''; }
function matchChord(e, chord) {
  const parts = chord.toLowerCase().split('+'); const key = parts.pop();
  const mod = parts.includes('mod'), shift = parts.includes('shift'), alt = parts.includes('alt');
  return (e.key.toLowerCase() === key || (key === ',' && e.key === ',')) && mod === (isMac ? e.metaKey : e.ctrlKey) && shift === e.shiftKey && alt === e.altKey;
}
const ACTIONS = {
  palette: openPalette, 'toggle.theme': toggleTheme, 'workspace.scan': scanNow,
  'goto.dashboard': () => go('dashboard'), 'goto.projects': () => go('projects'), 'goto.search': () => go('search'), 'goto.automations': () => go('automations'),
  'goto.system': () => go('system'), 'goto.plugins': () => go('plugins'), 'goto.activity': () => go('activity'), 'goto.settings': () => go('settings'),
};
let seq = [], seqTimer = null;
document.addEventListener('keydown', (e) => {
  const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName) || e.target.isContentEditable;
  // chords with modifiers work everywhere
  for (const [action, sc] of Object.entries(S.shortcuts)) {
    if (sc.includes('+') && !sc.includes(' ') && matchChord(e, sc)) { e.preventDefault(); ACTIONS[action]?.(); return; }
  }
  if (e.key === 'Escape') {
    if ($('#modal')) { closeModal(); return; }
    if (typing) { e.target.blur(); return; }
    if (S.route.parts.length) { history.back(); return; }
  }
  if (typing || e.ctrlKey || e.metaKey || e.altKey || $('#palette') || $('#modal')) return;
  if (e.key === '?') { shortcutsHelp(); return; }
  if (S.listLen && (e.key === 'j' || e.key === 'k' || e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
    S.selected = Math.max(0, Math.min(S.listLen - 1, S.selected + (e.key === 'j' || e.key === 'ArrowDown' ? 1 : -1)));
    document.querySelectorAll('#content .li.sel').forEach(x => x.classList.remove('sel'));
    const list = document.querySelector('#content .card .list'); const el = list?.children[S.selected];
    if (el) { el.classList.add('sel'); el.scrollIntoView({ block: 'nearest' }); }
    e.preventDefault(); return;
  }
  if (e.key === 'Enter' && S.listLen && S.listOpen) { S.listOpen(S.selected); return; }
  seq.push(e.key); clearTimeout(seqTimer); seqTimer = setTimeout(() => { seq = []; }, 900);
  const typed = seq.join(' ');
  for (const [action, sc] of Object.entries(S.shortcuts)) {
    if (!sc.includes('+') && sc === typed) { seq = []; e.preventDefault(); ACTIONS[action]?.(); return; }
  }
  if (!Object.values(S.shortcuts).some(sc => sc.startsWith(typed))) seq = [];
});

// ------------------------------------------------------------------ boot
async function boot() {
  try { applyTheme(localStorage.getItem('forge.theme') || 'system'); } catch { applyTheme('system'); }
  parseRoute();
  try {
    S.config = await api('/config');
    S.shortcuts = S.config.config.ui.shortcuts; applyTheme(S.config.config.ui.theme);
    [S.status, S.projects, S.categories, S.workflows, S.plugins, S.tasks, permDefs] = await Promise.all([api('/status'), api('/projects'), api('/categories'), api('/workflows'), api('/plugins'), api('/tasks?limit=100'), api('/plugins/permissions')]);
    S.events = await api('/events?limit=40');
    const cur = await api('/system/current'); S.sample = cur.sample; S.live = cur.live || []; S.processes = cur.processes || [];
  } catch (e) { if (!S.authFailed) toast('Failed to load', e.message, 'err'); }
  renderShell();
  if (!S.authFailed) { connectWs(); setInterval(() => refresh('status'), 5000); }
}
boot();
