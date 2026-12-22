// @ts-check
/**
 * Projects — objective: find a project fast and see its state (health, git, stack).
 * Filters live in the URL so views are shareable/restorable; workspace selection scopes the list.
 */
import { h, replace } from '../core/dom.js';
import { icon } from '../core/icons.js';
import { href, current, setQuery, navigate } from '../core/router.js';
import { put, post, del } from '../core/api.js';
import { ago, shortPath, plural, healthTone } from '../core/format.js';
import { Button, IconButton, SearchField, Segmented, Tabs, Panel, EmptyState, ErrorState, Skeleton, HealthRing, Badge, Chip, PageHead, Input } from '../ui/components.js';
import { Select, contextMenu, menu, dialog, toast, act, confirm } from '../ui/overlay.js';
import { Table } from '../ui/table.js';
import { CalendarHeatmap } from '../charts/heatmap.js';
import { Donut } from '../charts/donut.js';
import { BarList, ColumnChart } from '../charts/bars.js';
import { R, res, refresh, visibleProjects, workspace } from '../state.js';
import { go, scanWorkspace, runTask } from '../actions.js';
import { region, langColor } from './_util.js';

const HEALTH = [{ value: '', label: 'Any health' }, { value: 'poor', label: 'Poor (< 55)' }, { value: 'fair', label: 'Fair (55–79)' }, { value: 'good', label: 'Good (≥ 80)' }];
const SORTS = [{ value: 'activity', label: 'Recent activity' }, { value: 'health', label: 'Health (worst first)' }, { value: 'name', label: 'Name' }, { value: 'changes', label: 'Uncommitted changes' }];

/** @param {any} p */ const changes = (p) => (p.git ? p.git.modified + p.git.staged + p.git.untracked : 0);

/** Context-menu items for a project (shared by cards and table rows). @param {any} p @returns {import('../ui/overlay.js').MenuItem[]} */
export function projectMenu(p) {
  const cats = res('categories').data || [];
  return [
    { label: 'Open', icon: 'chevronRight', onSelect: () => go(`projects/${p.id}`) },
    { label: 'Open in Command Center', icon: 'terminal', onSelect: () => navigate('commands', { query: { project: String(p.id) } }) },
    ...(p.tasks.length ? [{ group: 'Run task' }, ...p.tasks.slice(0, 8).map((/** @type {any} */ t) => ({ label: t.label, icon: 'play', onSelect: () => runTask(p.id, t.id) }))] : []),
    'sep',
    { label: p.pinned ? 'Unpin' : 'Pin to top', icon: 'star', onSelect: () => act('Pin', () => put(`/projects/${p.id}/pin`, { pinned: !p.pinned })).then(() => refresh('projects')) },
    { group: 'Category' },
    { label: 'No category', checked: !p.category_id, onSelect: () => setCategory(p, null) },
    ...cats.map((/** @type {any} */ c) => ({ label: c.name, checked: p.category_id === c.id, onSelect: () => setCategory(p, c.id) })),
    'sep',
    { label: 'Copy path', icon: 'copy', onSelect: () => navigator.clipboard?.writeText(p.path).then(() => toast({ title: 'Path copied', message: p.path, kind: 'ok' }), () => toast({ title: 'Clipboard unavailable', kind: 'warn' })) },
    { label: 'Refresh metadata', icon: 'refresh', onSelect: () => act('Refresh', () => post(`/projects/${p.id}/refresh`), 'Project refreshed').then(() => refresh('projects')) },
  ];
}
/** @param {any} p @param {number|null} id */
const setCategory = (p, id) => act('Set category', () => put(`/projects/${p.id}/category`, { category_id: id })).then(() => { refresh('projects'); refresh('categories'); });

/** @param {HTMLElement} root @param {any} ctx */
export default function projects(root, ctx) {
  const q = current().query;
  const f = { q: q.get('q') || '', lang: q.get('lang') || '', cat: q.get('cat') || '', health: q.get('health') || '', sort: q.get('sort') || 'activity', view: q.get('view') || 'cards', tab: q.get('tab') || 'list', days: Number(q.get('days') || 180) };
  const persist = () => setQuery({ q: f.q, lang: f.lang, cat: f.cat, health: f.health, sort: f.sort === 'activity' ? null : f.sort, view: f.view === 'cards' ? null : f.view, tab: f.tab === 'list' ? null : f.tab, days: f.days === 180 ? null : String(f.days) });
  ctx.setHeader({ crumbs: [{ label: 'Projects' }], actions: [
    Button({ label: 'New category', icon: 'tag', size: 'sm', variant: 'ghost', onClick: categoryDialog }),
    Button({ label: 'Rescan', icon: 'refresh', size: 'sm', onClick: scanWorkspace, title: 'Discover projects' }),
  ] });
  R.projects().catch(() => {}); R.categories().catch(() => {});

  const ws = workspace.get();
  root.append(PageHead({ title: 'Projects', desc: ws ? `Discovered in ${shortPath(ws)}` : `Discovered across ${plural(workspace.roots().length, 'workspace')}` }));
  const tabsSlot = h('div');
  const body = h('div', { class: 'col gap-4' });
  root.append(tabsSlot, body);
  const drawTabs = () => replace(tabsSlot, Tabs({ label: 'Projects sections', value: f.tab, onChange: (t) => { f.tab = t; persist(); drawTabs(); drawBody(); },
    tabs: [{ id: 'list', label: 'All projects', count: visibleProjects().length }, { id: 'insights', label: 'Insights' }] }));
  const drawBody = () => replace(body, f.tab === 'insights' ? insights(ctx, f, persist) : listing(ctx, f, persist));
  drawTabs(); drawBody();
  ctx.on(['projects', 'workspace'], drawTabs);
}

/** @param {any} ctx @param {any} f @param {() => void} persist */
function listing(ctx, f, persist) {
  const langs = () => [...new Set(visibleProjects().map(p => p.languages[0]?.name).filter(Boolean))].sort();
  const results = region(ctx, ['projects', 'categories', 'workspace'], () => {
    const r = res('projects');
    if (r.status === 'error' && !r.data) return ErrorState(r.error, () => R.projects());
    if (!r.data) return f.view === 'cards' ? h('div', { class: 'project-grid' }, [...Array(6)].map(() => Skeleton({ height: 150 }))) : Skeleton({ lines: 8 });
    const all = visibleProjects();
    if (!all.length) return Panel({ title: 'No projects', body: EmptyState({ icon: 'folder', title: workspace.roots().length ? 'No projects discovered yet' : 'No workspace configured',
      message: workspace.roots().length ? 'FORGE looks for git repositories and build manifests (Cargo.toml, package.json, go.mod, …) in your workspace folders.' : 'Add a folder that contains your projects.',
      actions: [Button({ label: 'Rescan', icon: 'refresh', onClick: scanWorkspace }), Button({ label: 'Add workspace', icon: 'plus', variant: 'primary', onClick: () => import('../actions.js').then(m => m.addWorkspaceDialog()) })] }) });
    const ql = f.q.toLowerCase();
    let ps = all.filter(p => (!ql || `${p.name} ${p.path} ${p.frameworks.join(' ')} ${p.languages.map((/** @type {any} */ l) => l.name).join(' ')} ${p.git?.branch || ''}`.toLowerCase().includes(ql))
      && (!f.lang || p.languages[0]?.name === f.lang) && (!f.cat || String(p.category_id || '') === f.cat)
      && (!f.health || healthTone(p.health) === { poor: 'err', fair: 'warn', good: 'ok' }[/** @type {'poor'} */ (f.health)]));
    /** @type {Record<string, (a: any, b: any) => number>} */
    const sorts = { activity: (a, b) => (b.pinned - a.pinned) || ((b.last_activity || 0) - (a.last_activity || 0)), health: (a, b) => a.health - b.health, name: (a, b) => a.name.localeCompare(b.name), changes: (a, b) => changes(b) - changes(a) };
    ps = ps.sort(sorts[f.sort] || sorts.activity);
    const summary = h('div', { class: 'subtle xs', role: 'status' }, ps.length === all.length ? plural(all.length, 'project') : `${ps.length} of ${plural(all.length, 'project')} match`);
    if (!ps.length) return h('div', { class: 'col' }, summary, Panel({ title: 'No matches', body: EmptyState({ compact: true, icon: 'filter', title: 'No projects match these filters', actions: [Button({ label: 'Clear filters', onClick: () => { Object.assign(f, { q: '', lang: '', cat: '', health: '' }); persist(); toolbar.redraw(); results.redraw(); } })] }) }));
    return h('div', { class: 'col' }, summary, f.view === 'cards' ? cards(ps) : table(ps, f, persist));
  });
  // Redraws only when categories change, so live project updates never steal focus from the filter.
  const toolbar = region(ctx, ['categories'], () => h('div', { class: 'toolbar' },
    SearchField({ placeholder: 'Filter by name, path, language, branch…', value: f.q, width: 'min(340px, 100%)', label: 'Filter projects', id: 'project-filter', onInput: (v) => { f.q = v; persist(); results.redraw(); } }),
    Select({ label: 'Language', value: f.lang, options: [{ value: '', label: 'All languages' }, ...langs().map(l => ({ value: l, label: l }))], onChange: (v) => { f.lang = v; persist(); results.redraw(); } }),
    Select({ label: 'Category', value: f.cat, options: [{ value: '', label: 'All categories' }, ...(res('categories').data || []).map((/** @type {any} */ c) => ({ value: String(c.id), label: c.name, hint: String(c.count) }))], onChange: (v) => { f.cat = v; persist(); results.redraw(); } }),
    Select({ label: 'Health', value: f.health, options: HEALTH, onChange: (v) => { f.health = v; persist(); results.redraw(); } }),
    h('div', { class: 'spacer' }),
    Select({ label: 'Sort by', value: f.sort, prefix: 'Sort:', options: SORTS, onChange: (v) => { f.sort = v; persist(); results.redraw(); } }),
    Segmented({ label: 'Layout', value: f.view, options: [{ value: 'cards', label: 'Cards', icon: 'grid' }, { value: 'table', label: 'Table', icon: 'list' }], onChange: (v) => { f.view = v; persist(); results.redraw(); } })));
  // Keep the filter input mounted while typing: the toolbar only redraws on data changes, not on input.
  return h('div', { class: 'col gap-3' }, toolbar, results);
}

/** @param {any[]} ps */
function cards(ps) {
  const cats = res('categories').data || [];
  return h('div', { class: 'project-grid', role: 'list' }, ps.map(p => {
    const g = p.git; const ch = changes(p); const cat = cats.find((/** @type {any} */ c) => c.id === p.category_id);
    const total = p.languages.reduce((/** @type {number} */ a, /** @type {any} */ l) => a + l.files, 0) || 1;
    const card = h('a', { class: 'project-card', href: href('projects', p.id), role: 'listitem', 'aria-label': `${p.name}, health ${p.health}` },
      h('div', { class: 'row' }, HealthRing(p.health), h('div', { class: 'grow col', style: { gap: '1px' } },
        h('div', { class: 'row gap-1' }, h('span', { class: 'pc-name ellipsis' }, p.name), p.pinned ? h('span', { class: 'accent-fg', title: 'Pinned' }, icon('star', { size: 12, label: 'pinned' })) : null),
        h('span', { class: 'pc-path ellipsis mono' }, shortPath(p.path))),
        IconButton({ icon: 'more', label: `Actions for ${p.name}`, size: 'sm', onClick: (e) => { e.preventDefault(); e.stopPropagation(); menu(/** @type {HTMLElement} */ (e.currentTarget).getBoundingClientRect(), projectMenu(p), { label: `${p.name} actions` }); } })),
      h('div', { class: 'lang-bar', role: 'img', 'aria-label': 'Languages: ' + p.languages.map((/** @type {any} */ l) => `${l.name} ${Math.round((l.files / total) * 100)}%`).join(', ') },
        p.languages.slice(0, 6).map((/** @type {any} */ l, /** @type {number} */ i) => h('i', { style: { width: `${(l.files / total) * 100}%`, background: langColor(l.name, i) } }))),
      h('div', { class: 'row wrap gap-1' },
        p.languages.slice(0, 2).map((/** @type {any} */ l, /** @type {number} */ i) => Chip(l.name, langColor(l.name, i))), p.frameworks.slice(0, 3).map((/** @type {string} */ fw) => Chip(fw)),
        cat ? h('span', { class: 'chip', style: { color: cat.color, boxShadow: `inset 0 0 0 1px ${cat.color}55` } }, cat.name) : null),
      h('div', { class: 'pc-foot' },
        g ? h('span', { class: 'row gap-1 ellipsis', title: g.upstream ? `tracking ${g.upstream}` : 'no upstream' }, icon('branch', { size: 13 }), h('span', { class: 'mono ellipsis' }, g.branch || '—'),
          g.ahead ? h('span', { class: 'subtle', title: `${g.ahead} unpushed` }, `↑${g.ahead}`) : null, g.behind ? h('span', { class: 'subtle', title: `${g.behind} behind` }, `↓${g.behind}`) : null)
          : h('span', { class: 'subtle' }, 'Not a git repository'),
        h('span', { class: 'spacer' }),
        g?.conflicts ? Badge(`${g.conflicts} conflict${g.conflicts > 1 ? 's' : ''}`, 'err', 'alert') : ch ? Badge(`${ch} changed`, 'warn') : g ? Badge('clean', 'ok', 'check') : null,
        h('span', { class: 'subtle num', title: 'Last activity' }, ago(p.last_activity))));
    contextMenu(card, () => projectMenu(p));
    return card;
  }));
}

/** @param {any[]} ps @param {any} f @param {() => void} persist */
function table(ps, f, persist) {
  const cats = res('categories').data || [];
  return Panel({ title: 'Projects', flush: true, body: Table({
    label: 'Projects', rows: ps, rowKey: (p) => p.id, onRow: (p) => go(`projects/${p.id}`), menu: projectMenu,
    sort: { key: { activity: 'activity', health: 'health', name: 'name', changes: 'changes' }[/** @type {'name'} */ (f.sort)] || 'activity', dir: f.sort === 'name' || f.sort === 'health' ? 'asc' : 'desc' },
    onSort: () => { persist(); },
    columns: [
      { key: 'name', label: 'Project', sort: (p) => p.name.toLowerCase(), render: (p) => h('div', { class: 'row' }, p.pinned ? icon('star', { size: 12, class: 'accent-fg', label: 'pinned' }) : null, h('div', { class: 'col', style: { gap: 0 } }, h('span', { style: { fontWeight: 500 } }, p.name), h('span', { class: 'subtle xs mono' }, shortPath(p.path)))) },
      { key: 'lang', label: 'Language', sort: (p) => p.languages[0]?.name || '', render: (p) => p.languages[0] ? Chip(p.languages[0].name, langColor(p.languages[0].name)) : h('span', { class: 'subtle' }, '—') },
      { key: 'fw', label: 'Frameworks', render: (p) => h('span', { class: 'muted' }, p.frameworks.slice(0, 3).join(', ') || '—') },
      { key: 'branch', label: 'Branch', sort: (p) => p.git?.branch || '', render: (p) => p.git ? h('span', { class: 'mono xs' }, p.git.branch || '—', p.git.ahead ? ` ↑${p.git.ahead}` : '', p.git.behind ? ` ↓${p.git.behind}` : '') : h('span', { class: 'subtle' }, 'no git') },
      { key: 'changes', label: 'Changes', align: 'right', sort: changes, render: (p) => changes(p) ? Badge(String(changes(p)), p.git?.conflicts ? 'err' : 'warn') : h('span', { class: 'subtle' }, '0') },
      { key: 'category', label: 'Category', sort: (p) => cats.find((/** @type {any} */ c) => c.id === p.category_id)?.name || '', render: (p) => { const c = cats.find((/** @type {any} */ x) => x.id === p.category_id); return c ? h('span', { style: { color: c.color } }, c.name) : h('span', { class: 'subtle' }, '—'); } },
      { key: 'health', label: 'Health', align: 'right', sort: (p) => p.health, render: (p) => h('span', { class: `${healthTone(p.health)}-fg num`, title: p.health_notes.join('\n') }, p.health) },
      { key: 'activity', label: 'Last activity', align: 'right', sort: (p) => p.last_activity || 0, render: (p) => h('span', { class: 'muted' }, ago(p.last_activity)) },
    ] }) });
}

/** Insights: project analytics computed from git history and scan data. @param {any} ctx @param {any} f @param {() => void} persist */
function insights(ctx, f, persist) {
  const key = 'an-proj-' + f.days;
  R.projectAnalytics(f.days).catch(() => {});
  const range = Segmented({ label: 'Time range', value: String(f.days), options: [{ value: '30', label: '30d' }, { value: '90', label: '90d' }, { value: '180', label: '180d' }, { value: '365', label: '1y' }],
    onChange: (v) => { f.days = Number(v); persist(); go(`projects?tab=insights&days=${v}`); } });
  const gitRegion = region(ctx, [key, 'workspace', 'projects'], () => {
    const r = res(key);
    if (r.status === 'error' && !r.data) return ErrorState(r.error, () => R.projectAnalytics(f.days));
    if (!r.data) return h('div', { class: 'grid g-21' }, Skeleton({ height: 180 }), Skeleton({ height: 180 }));
    const ids = new Set(visibleProjects().map(p => p.id));
    const per = r.data.per_project.filter((/** @type {any} */ x) => ids.has(x.project_id));
    const total = r.data.commits_per_day.reduce((/** @type {number} */ a, /** @type {any} */ d) => a + d[1], 0);
    return h('div', { class: 'grid g-21' },
      Panel({ title: 'Git activity', sub: `Commits per day across all git projects · ${total.toLocaleString()} in ${f.days} days${workspace.get() ? ' · all workspaces' : ''}`, actions: [range],
        body: total ? h('div', { class: 'col gap-4' }, CalendarHeatmap({ days: r.data.commits_per_day, label: 'Commits per day', unit: 'commits' }),
          ColumnChart({ label: 'Commits per week', height: 120, series: [{ key: 'c', name: 'Commits', color: 'var(--c1)' }], buckets: weekly(r.data.commits_per_day) }))
          : EmptyState({ compact: true, icon: 'git', title: 'No commits in this period', message: 'Commit activity from every git project appears here.' }),
        foot: r.data.git_errors.length ? h('span', { class: 'warn-fg' }, `${r.data.git_errors.length} project(s) could not be read: ${r.data.git_errors[0]}`) : undefined }),
      Panel({ title: 'Most active projects', sub: `Commits in the last ${f.days} days`, body: per.filter((/** @type {any} */ x) => x.commits).length
        ? BarList({ label: 'Commits per project', format: (v) => v.toLocaleString(), items: per.filter((/** @type {any} */ x) => x.commits).slice(0, 10).map((/** @type {any} */ x) => ({ label: x.name, value: x.commits, color: 'var(--accent-soft)', onClick: () => go(`projects/${x.project_id}`) })) })
        : EmptyState({ compact: true, icon: 'commit', title: 'No commits', message: 'No project in this workspace has commits in this period.' }) }));
  });
  const dist = region(ctx, ['projects', 'workspace'], () => {
    const ps = visibleProjects();
    if (!ps.length) return EmptyState({ compact: true, icon: 'projects', title: 'No projects in this workspace' });
    /** @type {Record<string, number>} */ const by = {};
    for (const p of ps) { const l = p.languages[0]?.name || 'Unknown'; by[l] = (by[l] || 0) + 1; }
    const langs = Object.entries(by).sort((a, b) => b[1] - a[1]);
    const top = langs.slice(0, 6); const rest = langs.slice(6).reduce((a, x) => a + x[1], 0);
    const items = [...top.map(([l, n], i) => ({ label: l, value: n, color: langColor(l, i) })), ...(rest ? [{ label: 'Other', value: rest, color: 'var(--fg-subtle)' }] : [])];
    const buckets = [0, 0, 0, 0];
    for (const p of ps) buckets[p.health < 40 ? 0 : p.health < 55 ? 1 : p.health < 80 ? 2 : 3]++;
    const notes = /** @type {Record<string, number>} */ ({});
    // Group notes that differ only by a count ("3 uncommitted change(s)" → "Uncommitted change(s)").
    const norm = (/** @type {string} */ n) => { const t = n.replace(/\d+/g, '').replace(/\s+/g, ' ').trim(); return t.charAt(0).toUpperCase() + t.slice(1); };
    for (const p of ps) for (const n of p.health_notes) { const k = norm(n); notes[k] = (notes[k] || 0) + 1; }
    return h('div', { class: 'grid g-3' },
      Panel({ title: 'Language distribution', sub: 'Primary language per project', body: Donut({ label: 'Projects by primary language', items, format: (v) => String(v), center: { value: String(ps.length), label: 'projects' } }) }),
      Panel({ title: 'Health distribution', sub: 'Projects per health band', body: BarList({ label: 'Projects per health band', format: (v) => String(v), max: Math.max(...buckets, 1),
        items: [{ label: 'Good · 80–100', value: buckets[3], color: 'var(--ok-soft)' }, { label: 'Fair · 55–79', value: buckets[2], color: 'var(--warn-soft)' }, { label: 'Poor · 40–54', value: buckets[1], color: 'var(--err-soft)' }, { label: 'Critical · < 40', value: buckets[0], color: 'var(--err-soft)' }] }) }),
      Panel({ title: 'Most common health issues', sub: 'Across projects in this workspace', body: Object.keys(notes).length
        ? BarList({ label: 'Health issues by frequency', format: (v) => plural(v, 'project'), items: Object.entries(notes).sort((a, b) => b[1] - a[1]).slice(0, 6).map(([k, v]) => ({ label: k, value: v, color: 'var(--neutral-soft)', onClick: () => go('projects?sort=health') })) })
        : EmptyState({ compact: true, icon: 'checkCircle', title: 'No issues', message: 'Every project scores 100.' }) }));
  });
  return h('div', { class: 'col gap-4' }, gitRegion, dist);
}

/** Bucket daily counts into ISO-ish weeks. @param {[number, number][]} days */
function weekly(days) {
  /** @type {{ label: string, short: string, values: { c: number } }[]} */ const out = [];
  for (let i = 0; i < days.length; i += 7) {
    const chunk = days.slice(i, i + 7);
    const d0 = new Date(chunk[0][0]);
    const lbl = d0.toLocaleDateString([], { month: 'short', day: 'numeric', timeZone: 'UTC' });
    out.push({ label: `Week of ${lbl}`, short: lbl, values: { c: chunk.reduce((a, d) => a + d[1], 0) } });
  }
  return out;
}

function categoryDialog() {
  const color = h('input', { type: 'color', value: '#ff7a3d', class: 'input', style: { width: '52px', padding: '2px' }, 'aria-label': 'Category color' });
  const list = h('div', { class: 'list', style: { border: '1px solid var(--line)', borderRadius: 'var(--r-md)' } });
  const drawList = () => replace(list, (res('categories').data || []).length ? (res('categories').data || []).map((/** @type {any} */ c) => h('div', { class: 'list-row' },
    h('span', { class: 'dot', style: { background: c.color } }), h('span', { class: 'grow' }, c.name), h('span', { class: 'subtle xs' }, plural(c.count, 'project')),
    IconButton({ icon: 'trash', label: `Delete category ${c.name}`, size: 'sm', onClick: async () => {
      if (!(await confirm({ title: `Delete “${c.name}”?`, message: `${plural(c.count, 'project')} will become uncategorized. Projects are not deleted.`, danger: true, confirmLabel: 'Delete category' }))) return;
      await act('Delete category', () => del(`/categories/${c.id}`)); await refresh('categories'); refresh('projects'); drawList();
    } }))) : h('div', { class: 'list-row subtle' }, 'No categories yet'));
  drawList();
  dialog({ title: 'Project categories', initialFocus: '#cat-name',
    body: h('div', { class: 'col gap-3' }, h('div', { class: 'row', style: { alignItems: 'flex-end' } }, h('div', { class: 'grow' }, Input({ label: 'New category', id: 'cat-name', placeholder: 'e.g. Client work' })), color),
      h('div', { class: 'caps' }, 'Existing'), list),
    actions: [{ label: 'Create', variant: 'primary', icon: 'plus', onClick: async () => {
      const name = /** @type {HTMLInputElement} */ (document.getElementById('cat-name')).value.trim();
      if (!name) throw new Error('Enter a name');
      await post('/categories', { name, color: /** @type {HTMLInputElement} */ (color).value });
      toast({ title: 'Category created', message: name, kind: 'ok' });
      await refresh('categories'); drawList();
      /** @type {HTMLInputElement} */ (document.getElementById('cat-name')).value = '';
      return false;
    } }] });
}
