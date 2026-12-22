// @ts-check
/** Code search across projects — names, paths and file contents (respects .gitignore). */
import { h, replace } from '../core/dom.js';
import { icon } from '../core/icons.js';
import { current, setQuery, href } from '../core/router.js';
import { api } from '../core/api.js';
import { duration, int, plural, shortPath } from '../core/format.js';
import { Button, Panel, EmptyState, ErrorState, Skeleton, Switch, PageHead, Badge, Banner } from '../ui/components.js';
import { visibleProjects, workspace } from '../state.js';

/** @param {HTMLElement} root @param {any} ctx */
export default function search(root, ctx) {
  const q0 = current().query.get('q') || '';
  const opts = { regex: false, case_sensitive: false, content: true };
  ctx.setHeader({ crumbs: [{ label: 'Projects', href: '#/projects' }, { label: 'Search' }] });
  root.append(PageHead({ title: 'Search', desc: `File names and contents across ${workspace.get() ? 'this workspace' : 'all workspaces'} · respects .gitignore · skips binaries and files over 1 MB · stops after 5 s` }));
  const input = h('input', { class: 'input', type: 'search', id: 'code-search', value: q0, placeholder: 'Search code, e.g. TODO or fn main', 'aria-label': 'Search query', style: { flex: '1', height: '36px', fontSize: 'var(--text-md)' } });
  const results = h('div', { 'aria-live': 'polite' });
  let ctrl = /** @type {AbortController | null} */ (null);
  const run = async () => {
    const q = input.value.trim();
    setQuery({ q });
    if (!q) { replace(results, EmptyState({ icon: 'search', title: 'Search all your projects', message: 'Matches project names, file paths and file contents. Toggle Regex for patterns.' })); return; }
    ctrl?.abort(); ctrl = new AbortController();
    replace(results, Panel({ title: 'Searching…', body: Skeleton({ lines: 6 }) }));
    try {
      const ids = workspace.get() ? visibleProjects().map(p => p.id) : [];
      const r = /** @type {any} */ (await api('/search', { method: 'POST', body: { q, ...opts, project_ids: ids, limit: 400 }, signal: ctrl.signal }));
      draw(r, q);
    } catch (e) {
      if (/** @type {any} */ (e).name === 'AbortError') return;
      replace(results, /** @type {any} */ (e).status === 400 ? Banner({ tone: 'err', title: 'Invalid query', body: /** @type {Error} */ (e).message }) : ErrorState(/** @type {Error} */ (e), run));
    }
  };
  /** @param {any} r @param {string} q */
  const draw = (r, q) => {
    const meta = h('div', { class: 'row wrap subtle xs', role: 'status' }, `${plural(r.hits.length, 'result')} · ${int(r.files_scanned)} files scanned · ${duration(r.duration_ms)}`,
      r.truncated ? Badge('result limit reached', 'warn') : null, r.timed_out ? Badge('stopped at 5 s — refine the query', 'warn') : null);
    if (!r.hits.length) { replace(results, h('div', { class: 'col gap-3' }, meta, EmptyState({ icon: 'search', title: `No matches for “${q}”` }))); return; }
    /** @type {Map<string, any[]>} */ const groups = new Map();
    for (const hit of r.hits) { const k = hit.project || hit.name; if (!groups.has(k)) groups.set(k, []); groups.get(k)?.push(hit); }
    const mark = (/** @type {string} */ text) => {
      if (opts.regex) return text;
      const i = opts.case_sensitive ? text.indexOf(q) : text.toLowerCase().indexOf(q.toLowerCase());
      return i < 0 ? text : [text.slice(0, i), h('mark', { class: 'hl' }, text.slice(i, i + q.length)), text.slice(i + q.length)];
    };
    replace(results, h('div', { class: 'col gap-3' }, meta, [...groups.entries()].map(([proj, hits]) => Panel({ title: proj, sub: plural(hits.length, 'match', 'matches'), flush: true,
      actions: [Button({ label: 'Open project', size: 'sm', variant: 'ghost', icon: 'chevronRight', onClick: () => { location.hash = href('projects', hits[0].project_id); } })],
      body: h('div', { class: 'list' }, hits.slice(0, 60).map(x => h('a', { class: 'list-row', href: href('projects', x.project_id) },
        x.kind === 'project' ? [Badge('project', 'info'), h('span', { class: 'mono xs' }, shortPath(x.path))]
          : x.kind === 'file' ? [icon('file', { size: 14 }), h('span', { class: 'mono xs' }, mark(x.path))]
            : [h('span', { class: 'mono xs subtle none', style: { minWidth: '180px' } }, `${x.path}:${x.line}`), h('span', { class: 'mono xs ellipsis grow' }, mark(x.text))]))) }))));
  };
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') run(); });
  const toggle = (/** @type {'regex'|'case_sensitive'|'content'} */ k, /** @type {string} */ l) => Switch({ label: l, checked: opts[k], onChange: (v) => { opts[k] = v; if (input.value.trim()) run(); } });
  root.append(h('div', { class: 'toolbar' }, h('div', { class: 'row grow', style: { minWidth: '280px' } }, icon('search'), input), Button({ label: 'Search', variant: 'primary', icon: 'search', onClick: run })),
    h('div', { class: 'toolbar' }, toggle('content', 'File contents'), toggle('regex', 'Regex'), toggle('case_sensitive', 'Match case')), results);
  run();
  setTimeout(() => input.focus(), 0);
}
