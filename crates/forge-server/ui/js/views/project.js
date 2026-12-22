// @ts-check
/** Project detail — objective: understand one project's state and act on it (run, inspect git, organize). */
import { h, replace } from '../core/dom.js';
import { icon } from '../core/icons.js';
import { navigate } from '../core/router.js';
import { api, put, post } from '../core/api.js';
import { ago, shortPath, dateTime, duration, healthTone, plural } from '../core/format.js';
import { Button, Tabs, Panel, EmptyState, ErrorState, Skeleton, HealthRing, Badge, Chip, KeyValue, MetricCard, StatusBadge, Switch, Banner } from '../ui/components.js';
import { Select, menu, act, toast, confirm } from '../ui/overlay.js';
import * as live from '../core/live.js';
import { Table } from '../ui/table.js';
import { R, res, refresh } from '../state.js';
import { go, runTask } from '../actions.js';
import { region, langColor } from './_util.js';
import { projectMenu } from './projects.js';

const GIT_CODES = { M: ['Modified', 'warn'], A: ['Added', 'ok'], D: ['Deleted', 'err'], R: ['Renamed', 'info'], C: ['Copied', 'info'], U: ['Conflict', 'err'], '?': ['Untracked', 'neutral'] };

/** @param {HTMLElement} root @param {any} ctx */
export default function project(root, ctx) {
  const id = Number(ctx.route.segments[1]);
  const tab = ctx.route.segments[2] || 'overview';
  R.projects().catch(() => {}); R.categories().catch(() => {}); R.tasks().catch(() => {});
  const view = region(ctx, ['projects', 'categories', 'tasks'], () => {
    const all = res('projects');
    if (!all.data) return all.status === 'error' ? ErrorState(all.error, () => R.projects()) : Skeleton({ lines: 6 });
    const p = all.data.find((/** @type {any} */ x) => x.id === id);
    if (!p) { ctx.setHeader({ crumbs: [{ label: 'Projects', href: '#/projects' }, { label: 'Not found' }] }); return EmptyState({ icon: 'folder', title: 'Project not found', message: 'It may have been removed. Rescan to refresh the project list.', actions: [Button({ label: 'All projects', onClick: () => go('projects') })] }); }
    ctx.setHeader({ crumbs: [{ label: 'Projects', href: '#/projects' }, { label: p.name }], actions: [
      Button({ label: 'Command Center', icon: 'terminal', size: 'sm', onClick: () => navigate('commands', { query: { project: String(p.id) } }) }),
      Button({ label: 'Refresh', icon: 'refresh', size: 'sm', variant: 'ghost', onClick: () => act('Refresh', () => post(`/projects/${p.id}/refresh`), 'Project refreshed').then(() => refresh('projects')) }),
      Button({ icon: 'more', label: '', size: 'sm', variant: 'ghost', attrs: { 'aria-label': 'More project actions' }, onClick: (e) => menu(/** @type {HTMLElement} */ (e.currentTarget).getBoundingClientRect(), projectMenu(p), { label: 'Project actions' }) }),
    ] });
    const tc = tasksFor(p).length;
    return h('div', { class: 'col gap-4' },
      header(p),
      p.missing ? Banner({ tone: 'warn', title: 'Directory missing', body: 'This project was not found in the last scan. Its history is kept.' }) : null,
      Tabs({ label: 'Project sections', value: tab, onChange: (t) => go(`projects/${p.id}/${t}`),
        tabs: [{ id: 'overview', label: 'Overview' }, { id: 'git', label: 'Git', count: p.git ? (p.git.modified + p.git.staged + p.git.untracked) || null : null }, { id: 'tasks', label: 'Tasks', count: p.tasks.length }, { id: 'runs', label: 'Run history', count: tc || null }, { id: 'settings', label: 'Settings' }] }),
      tab === 'git' ? gitTab(p) : tab === 'tasks' ? tasksTab(p) : tab === 'runs' ? runsTab(p) : tab === 'settings' ? settingsTab(p) : overviewTab(p));
  });
  root.append(view);
}

/** @param {any} p */
const tasksFor = (p) => (res('tasks').data || []).filter((/** @type {any} */ t) => t.project_id === p.id);

/** @param {any} p */
function header(p) {
  const cat = (res('categories').data || []).find((/** @type {any} */ c) => c.id === p.category_id);
  return h('div', { class: 'row gap-4', style: { alignItems: 'center' } }, h('div', { style: { transform: 'scale(1.35)', transformOrigin: 'left center', marginRight: '10px' } }, HealthRing(p.health)),
    h('div', { class: 'grow col', style: { gap: '4px' } },
      h('div', { class: 'row' }, h('h1', { class: 'title', style: { fontSize: 'var(--text-xl)' } }, p.name), p.pinned ? Badge('Pinned', 'accent', 'star') : null, cat ? h('span', { class: 'chip', style: { color: cat.color } }, cat.name) : null),
      h('div', { class: 'row wrap subtle xs' }, h('span', { class: 'mono' }, shortPath(p.path)), h('span', null, '·'), h('span', null, `active ${ago(p.last_activity)}`), h('span', null, '·'), h('span', null, `scanned ${ago(p.updated_at)}`))));
}

/** @param {any} p */
function overviewTab(p) {
  const total = p.languages.reduce((/** @type {number} */ a, /** @type {any} */ l) => a + l.files, 0) || 1;
  const g = p.git;
  return h('div', { class: 'col gap-4' },
    h('div', { class: 'grid g-metrics' },
      MetricCard({ label: 'Health', icon: 'stethoscope', value: p.health, unit: '/ 100', tone: healthTone(p.health) === 'ok' ? null : healthTone(p.health), sub: p.health_notes.length ? plural(p.health_notes.length, 'issue') : 'No issues' }),
      MetricCard({ label: 'Branch', icon: 'branch', value: g?.branch || '—', sub: g ? (g.upstream ? `↑${g.ahead} ↓${g.behind} vs ${g.upstream}` : 'No upstream') : 'Not a git repository', onClick: g ? () => go(`projects/${p.id}/git`) : undefined }),
      MetricCard({ label: 'Working tree', icon: 'file', value: g ? g.modified + g.staged + g.untracked : '—', unit: g ? 'changes' : '', tone: g?.conflicts ? 'err' : null, sub: g ? `${g.staged} staged · ${g.modified} modified · ${g.untracked} untracked` : '', onClick: g ? () => go(`projects/${p.id}/git`) : undefined }),
      MetricCard({ label: 'Tasks', icon: 'play', value: p.tasks.length, sub: [...new Set(p.tasks.map((/** @type {any} */ t) => t.source))].join(', ') || 'None detected', onClick: () => go(`projects/${p.id}/tasks`) })),
    h('div', { class: 'grid g-2' },
      Panel({ title: 'Health factors', sub: 'How the score is computed', body: p.health_notes.length
        ? h('ul', { class: 'list', style: { margin: 0, padding: 0, listStyle: 'none' } }, p.health_notes.map((/** @type {string} */ n) => h('li', { class: 'list-row', style: { borderBottom: '1px solid var(--line-subtle)', paddingLeft: 0 } }, h('span', { class: 'warn-fg' }, icon('alert', { label: 'issue' })), n)))
        : h('div', { class: 'row ok-fg' }, icon('checkCircle'), h('span', { style: { color: 'var(--fg)' } }, 'No issues detected')) }),
      Panel({ title: 'Stack', sub: `${plural(total, 'source file')} analysed`, body: h('div', { class: 'col gap-3' },
        h('div', { class: 'lang-bar', style: { height: '8px' }, role: 'img', 'aria-label': 'Language breakdown' }, p.languages.map((/** @type {any} */ l, /** @type {number} */ i) => h('i', { style: { width: `${(l.files / total) * 100}%`, background: langColor(l.name, i) }, title: `${l.name}: ${l.files} files` }))),
        h('div', { class: 'row wrap' }, p.languages.map((/** @type {any} */ l, /** @type {number} */ i) => Chip(`${l.name} · ${Math.round((l.files / total) * 100)}%`, langColor(l.name, i)))),
        KeyValue([['Frameworks', p.frameworks.length ? p.frameworks.join(', ') : 'None detected'], ['Markers', h('span', { class: 'mono xs' }, p.markers.join('  ') || '—')],
          ['Last commit', g?.last_commit ? h('span', null, h('span', { class: 'mono subtle' }, g.last_commit.hash.slice(0, 8)), ' ', g.last_commit.subject, h('span', { class: 'subtle' }, ` — ${g.last_commit.author}, ${ago(g.last_commit.ts)}`)) : '—'],
          ['Discovered', dateTime(p.discovered_at)]])) })));
}

/** @param {any} p */
function gitTab(p) {
  if (!p.is_git) return Panel({ title: 'Git', body: EmptyState({ icon: 'git', title: 'Not a git repository', message: 'Initialize a repository to track changes. FORGE runs `git init` in this folder and shows the output in the Command Center.', actions: [Button({ label: 'Initialize repository', icon: 'git', variant: 'primary', onClick: () => gitOp(p, 'git init', ['init']) }), Button({ label: 'Open Command Center', icon: 'terminal', onClick: () => navigate('commands', { query: { project: String(p.id), cmd: 'git init' } }) })] }) });
  const box = h('div', { class: 'col gap-4' }, Skeleton({ lines: 6 }));
  api(`/projects/${p.id}/git`).then((/** @type {any} */ d) => {
    const s = d.status;
    const legend = h('div', { class: 'row wrap subtle xs' }, Object.entries(GIT_CODES).map(([k, [l]]) => h('span', null, h('b', { class: 'mono' }, k), ' ', l)));
    replace(box,
      h('div', { class: 'toolbar' }, h('span', { class: 'subtle xs grow' }, s.upstream ? `Remote operations run in the Command Center against ${s.upstream}.` : 'No upstream branch is configured, so fetch, pull and push are unavailable.'), ...gitActions(p, s)),
      h('div', { class: 'grid g-metrics' },
        MetricCard({ label: 'Branch', icon: 'branch', value: s.branch || '—', sub: s.upstream ? `tracking ${s.upstream}` : 'No upstream configured' }),
        MetricCard({ label: 'Ahead / behind', icon: 'arrowUp', value: `${s.ahead} / ${s.behind}`, sub: s.ahead ? `${plural(s.ahead, 'commit')} to push` : 'Up to date with upstream', tone: s.behind ? 'warn' : null }),
        MetricCard({ label: 'Changes', icon: 'file', value: s.staged + s.modified + s.untracked, sub: `${s.staged} staged · ${s.modified} modified · ${s.untracked} untracked` }),
        MetricCard({ label: 'Conflicts', icon: 'alert', value: s.conflicts, tone: s.conflicts ? 'err' : null, sub: s.conflicts ? 'Resolve before committing' : 'None' })),
      h('div', { class: 'grid g-2' },
        Panel({ title: 'Working tree', sub: `${plural(d.files.length, 'changed file')}`, flush: true, foot: legend, body: d.files.length ? Table({ label: 'Changed files', rowKey: (f) => f.path, rows: d.files, maxHeight: '420px', columns: [
          { key: 'index', label: 'Staged', width: '70px', render: (f) => code(f.index) }, { key: 'worktree', label: 'Worktree', width: '80px', render: (f) => code(f.worktree) },
          { key: 'path', label: 'Path', sort: (f) => f.path, render: (f) => h('span', { class: 'mono xs' }, f.path) }] }) : EmptyState({ compact: true, icon: 'checkCircle', title: 'Working tree clean' }) }),
        Panel({ title: 'Recent commits', sub: `Last ${d.commits.length}`, flush: true, body: d.commits.length ? h('div', { class: 'list' }, d.commits.map((/** @type {any} */ c) => h('div', { class: 'list-row' },
          h('span', { class: 'mono subtle xs none' }, c.hash.slice(0, 7)), h('span', { class: 'grow ellipsis', title: c.subject }, c.subject), h('span', { class: 'secondary none' }, `${c.author} · ${ago(c.ts)}`)))) : EmptyState({ compact: true, icon: 'commit', title: 'No commits yet' }) })),
      Panel({ title: 'Branches', sub: plural(d.branches.length, 'local branch', 'local branches'), body: h('div', { class: 'row wrap' }, d.branches.map((/** @type {string} */ b) => h('span', { class: 'chip mono', style: b === s.branch ? { color: 'var(--accent)', boxShadow: 'inset 0 0 0 1px var(--accent-line)' } : null }, b === s.branch ? icon('check', { size: 11 }) : null, b))) }));
  }).catch((e) => replace(box, ErrorState(e, () => go(`projects/${p.id}/git`))));
  return box;
}
/** Same hardening FORGE applies to its own git reads: a hostile repository's config cannot run code. */
const GIT_SAFE = ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null'];

/** Run a git command in the project through the exec layer (no shell, allowlisted, audited),
 * open its live output and re-analyse the project once it finishes.
 * @param {any} p @param {string} label @param {string[]} args */
async function gitOp(p, label, args) {
  const r = /** @type {any} */ (await act(label, () => post(`/projects/${p.id}/run`, { program: 'git', args: [...GIT_SAFE, ...args] })));
  const off = live.on('task.finished', (e) => {
    if (e.payload?.run_id !== r.run_id) return;
    off();
    post(`/projects/${p.id}/refresh`).then(() => refresh('projects')).catch(() => {});
  });
  refresh('tasks');
  go(`commands/${r.run_id}`);
}

/** @param {any} p @param {any} s git status */
function gitActions(p, s) {
  return [
    Button({ label: 'Fetch', icon: 'refresh', size: 'sm', variant: 'ghost', title: 'git fetch --prune: update remote-tracking branches', disabled: !s.upstream, onClick: () => gitOp(p, 'Fetch', ['fetch', '--prune']) }),
    Button({ label: 'Pull', icon: 'arrowDown', size: 'sm', variant: 'ghost', title: 'git pull --ff-only: fast-forward only, never creates a merge commit', disabled: !s.upstream || !!s.conflicts, onClick: () => gitOp(p, 'Pull', ['pull', '--ff-only']) }),
    Button({ label: s.ahead ? `Push ${s.ahead}` : 'Push', icon: 'arrowUp', size: 'sm', title: 'git push to the tracked upstream', disabled: !s.upstream || !s.ahead, onClick: async () => {
      if (await confirm({ title: `Push ${plural(s.ahead, 'commit')} to ${s.upstream}?`, message: 'This publishes your local commits to the remote. FORGE cannot prompt for credentials: the push uses your configured SSH key or credential helper.', confirmLabel: 'Push' }))
        await gitOp(p, 'Push', ['push']);
    } }),
  ];
}

/** @param {string} c */
function code(c) {
  if (c === '.' || !c) return h('span', { class: 'subtle' }, '·');
  const [label, tone] = /** @type {any} */ (GIT_CODES)[c] || [c, 'neutral'];
  return h('span', { class: `badge ${tone} mono`, title: label, 'aria-label': label }, c);
}

/** @param {any} p */
function tasksTab(p) {
  return Panel({ title: 'Discovered tasks', sub: 'From package.json scripts, Cargo, Makefile, go.mod and pytest · runs without a shell', flush: true,
    actions: [Button({ label: 'Custom command', icon: 'terminal', size: 'sm', onClick: () => navigate('commands', { query: { project: String(p.id) } }) })],
    body: p.tasks.length ? Table({ label: 'Tasks', rows: p.tasks, rowKey: (t) => t.id, onRow: (t) => runTask(p.id, t.id), columns: [
      { key: 'label', label: 'Task', sort: (t) => t.label, render: (t) => h('span', { class: 'mono' }, t.label) },
      { key: 'source', label: 'Source', sort: (t) => t.source, render: (t) => Chip(t.source) },
      { key: 'argv', label: 'Command', render: (t) => h('span', { class: 'mono xs subtle' }, [t.program, ...t.args].join(' ')) },
      { key: 'last', label: 'Last run', render: (t) => { const last = tasksFor(p).find((/** @type {any} */ r) => r.label.endsWith(t.label)); return last ? h('span', { class: 'row gap-1' }, StatusBadge(last.status), h('span', { class: 'subtle xs' }, ago(last.started_at))) : h('span', { class: 'subtle' }, '—'); } },
      { key: 'run', label: '', align: 'right', render: (t) => Button({ label: 'Run', icon: 'play', size: 'sm', onClick: () => runTask(p.id, t.id) }) },
    ] }) : EmptyState({ icon: 'play', title: 'No tasks detected', message: 'FORGE reads package.json scripts, Cargo, Makefile targets, go.mod and pytest configuration.', actions: [Button({ label: 'Run a custom command', icon: 'terminal', onClick: () => navigate('commands', { query: { project: String(p.id) } }) })] }) });
}

/** @param {any} p */
function runsTab(p) {
  const runs = tasksFor(p);
  return Panel({ title: 'Run history', sub: 'Commands and tasks executed in this project', flush: true, body: runs.length ? Table({ label: 'Run history', rows: runs, rowKey: (r) => r.id, onRow: (r) => go(`commands/${r.id}`), columns: [
    { key: 'status', label: 'Status', sort: (r) => r.status, render: (r) => StatusBadge(r.status) },
    { key: 'cmd', label: 'Command', render: (r) => h('span', { class: 'mono xs' }, r.command.join(' ')) },
    { key: 'exit', label: 'Exit', align: 'right', render: (r) => r.exit_code ?? '—' },
    { key: 'dur', label: 'Duration', align: 'right', sort: (r) => (r.finished_at || Date.now()) - r.started_at, render: (r) => duration((r.finished_at || Date.now()) - r.started_at) },
    { key: 'when', label: 'Started', align: 'right', sort: (r) => r.started_at, render: (r) => h('span', { class: 'subtle' }, ago(r.started_at)) },
  ] }) : EmptyState({ compact: true, icon: 'clock', title: 'Nothing run yet', message: 'Task and command runs for this project appear here.' }) });
}

/** @param {any} p */
function settingsTab(p) {
  const cats = res('categories').data || [];
  return Panel({ title: 'Project settings', sub: 'Stored by FORGE; never written into the repository', body: h('div', { class: 'col gap-4', style: { maxWidth: '560px' } },
    h('div', { class: 'field' }, h('span', { class: 'field-label' }, 'Category'), Select({ label: 'Category', value: String(p.category_id || ''), width: '260px',
      options: [{ value: '', label: 'No category' }, ...cats.map((/** @type {any} */ c) => ({ value: String(c.id), label: c.name }))],
      onChange: (v) => act('Set category', () => put(`/projects/${p.id}/category`, { category_id: v ? Number(v) : null }), 'Category updated').then(() => refresh('projects')) }),
      h('span', { class: 'hint' }, 'Manage categories from the Projects page.')),
    Switch({ label: 'Pin to top', hint: 'Pinned projects are listed first.', checked: p.pinned, onChange: (v) => act('Pin', () => put(`/projects/${p.id}/pin`, { pinned: v })).then(() => refresh('projects')) }),
    h('div', { class: 'divider' }),
    KeyValue([['Path', h('span', { class: 'mono xs' }, p.path)], ['Project id', String(p.id)], ['Discovered', dateTime(p.discovered_at)], ['Last scanned', dateTime(p.updated_at)]]),
    h('div', { class: 'row' }, Button({ label: 'Copy path', icon: 'copy', size: 'sm', onClick: () => navigator.clipboard?.writeText(p.path).then(() => toast({ title: 'Path copied', kind: 'ok' })) }),
      Button({ label: 'Re-analyse now', icon: 'refresh', size: 'sm', onClick: () => act('Refresh', () => post(`/projects/${p.id}/refresh`), 'Project re-analysed').then(() => refresh('projects')) }))) });
}
