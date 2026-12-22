// @ts-check
/** Plugins — objective: see what is installed and healthy, discover new plugins, install safely. */
import { h, replace } from '../core/dom.js';
import { icon } from '../core/icons.js';
import { current, setQuery, href } from '../core/router.js';
import { post } from '../core/api.js';
import { plural, shortPath } from '../core/format.js';
import { Button, Tabs, Panel, EmptyState, ErrorState, Skeleton, StatusBadge, SearchField, PageHead, Badge, Banner, Input, Chip } from '../ui/components.js';
import { Select, dialog, act, toast } from '../ui/overlay.js';
import { R, res, refresh, cfg, saveConfig } from '../state.js';
import { go } from '../actions.js';
import { region } from './_util.js';
import { enableDialog } from './plugin.js';

/** @param {HTMLElement} root @param {any} ctx */
export default function plugins(root, ctx) {
  const q = current().query;
  const f = { tab: q.get('tab') || 'installed', q: '', cat: '' };
  ctx.setHeader({ crumbs: [{ label: 'Plugins' }], actions: [Button({ label: 'Install from folder', icon: 'download', size: 'sm', variant: 'primary', onClick: installDialog })] });
  R.plugins().catch(() => {}); R.catalog().catch(() => {}); R.status().catch(() => {}); R.permissions().catch(() => {});
  if (q.get('install')) setTimeout(installDialog, 0);
  root.append(PageHead({ title: 'Plugins', desc: 'Extensions run as separate processes in an OS sandbox, with only the permissions you grant.' }));

  root.append(region(ctx, ['status'], () => {
    const sb = res('status').data?.sandbox;
    if (!sb) return h('div');
    return sb.bubblewrap ? Banner({ tone: 'info', icon: 'shield', title: 'Sandbox active', body: `Plugins see only their own folder (read-only), have no network or home directory unless granted, and are restarted with backoff if they crash. Host plugin API v${res('status').data.plugin_api}.` })
      : Banner({ tone: 'warn', title: 'No OS sandbox available', body: sb.required ? 'Install bubblewrap to run plugins; they are blocked until then (plugins.require_sandbox).' : 'Plugins run without OS isolation — only resource limits and permission checks apply.', actions: [Button({ label: 'Diagnostics', size: 'sm', onClick: () => go('settings/diagnostics') })] });
  }));

  const tabs = h('div'); const body = h('div', { class: 'col gap-3' });
  const toolbar = h('div', { class: 'toolbar' }, SearchField({ placeholder: 'Search plugins…', label: 'Search plugins', width: 'min(320px, 100%)', onInput: (v) => { f.q = v; list.redraw(); } }), h('span', { id: 'cat-slot' }));
  const drawTabs = () => replace(tabs, Tabs({ label: 'Plugin sections', value: f.tab, onChange: (t) => { f.tab = t; setQuery({ tab: t === 'installed' ? null : t }); drawTabs(); list.redraw(); },
    tabs: [{ id: 'installed', label: 'Installed', count: (res('plugins').data || []).length }, { id: 'catalog', label: 'Catalog', count: (res('catalog').data || []).length }] }));
  const list = region(ctx, ['plugins', 'catalog'], () => {
    const installed = res('plugins').data; const catalog = res('catalog').data;
    const items = f.tab === 'installed' ? installed : catalog;
    const r = res(f.tab === 'installed' ? 'plugins' : 'catalog');
    if (!items) return r.status === 'error' ? ErrorState(r.error, () => (f.tab === 'installed' ? R.plugins() : R.catalog())) : h('div', { class: 'plugin-grid' }, [...Array(3)].map(() => Skeleton({ height: 160 })));
    const m = (/** @type {any} */ x) => (f.tab === 'installed' ? x.manifest : x.manifest);
    const cats = [...new Set(items.map((/** @type {any} */ x) => m(x).category).filter(Boolean))].sort();
    const slot = document.getElementById('cat-slot');
    if (slot) replace(slot, cats.length ? Select({ label: 'Category', value: f.cat, options: [{ value: '', label: 'All categories' }, ...cats.map(c => ({ value: c, label: c }))], onChange: (v) => { f.cat = v; list.redraw(); } }) : '');
    const ql = f.q.toLowerCase();
    const shown = items.filter((/** @type {any} */ x) => (!ql || `${m(x).name} ${m(x).description} ${m(x).author} ${m(x).category}`.toLowerCase().includes(ql)) && (!f.cat || m(x).category === f.cat));
    if (!items.length) {
      if (f.tab === 'installed') return Panel({ title: 'Installed', body: EmptyState({ icon: 'plugin', title: 'No plugins installed', message: 'Install a plugin folder, or browse a local catalog folder.', actions: [Button({ label: 'Install from folder', icon: 'download', variant: 'primary', onClick: installDialog }), Button({ label: 'Open catalog', onClick: () => { f.tab = 'catalog'; drawTabs(); list.redraw(); } })] }) });
      const dirs = cfg()?.plugins?.catalog_dirs || [];
      return Panel({ title: 'Catalog', body: EmptyState({ icon: 'package', title: dirs.length ? 'No plugins found in your catalog folders' : 'No catalog folders configured',
        message: dirs.length ? `Searched ${dirs.map((/** @type {string} */ d) => shortPath(d)).join(', ')}. Each plugin is a folder containing forge-plugin.toml.` : 'FORGE is offline-first: a catalog is any local folder of plugin folders (for example the plugins/ directory of the FORGE repository).',
        actions: [Button({ label: 'Add catalog folder', icon: 'plus', variant: 'primary', onClick: catalogDialog })] }) });
    }
    if (!shown.length) return EmptyState({ compact: true, icon: 'search', title: 'No plugins match', message: f.q ? `Nothing matches “${f.q}”.` : '' });
    return h('div', { class: 'plugin-grid' }, shown.map((/** @type {any} */ x) => f.tab === 'installed' ? installedCard(x) : catalogCard(x)));
  });
  drawTabs();
  ctx.on(['plugins', 'catalog'], drawTabs);
  root.append(tabs, body);
  body.append(toolbar, list);
}

/** @param {any} p */
function installedCard(p) {
  const bad = ['quarantined', 'error', 'tampered', 'blocked', 'incompatible'].includes(p.status);
  // A card, not a link: it holds its own buttons. The name is the link; clicking empty card space opens it too.
  const card = h('div', { class: 'plugin-card clickable', 'data-state': bad ? 'bad' : p.running ? 'ok' : 'idle', onclick: (/** @type {MouseEvent} */ e) => { if (!/** @type {Element} */ (e.target).closest('a,button')) go(`plugins/${p.name}`); } },
    h('div', { class: 'row' }, h('span', { class: 'pl-icon' }, icon('plugin')), h('div', { class: 'grow col', style: { gap: 0 } }, h('a', { class: 'pc-name', href: href('plugins', p.name) }, p.name), h('span', { class: 'subtle xs' }, `v${p.version}${p.manifest.author ? ' · ' + p.manifest.author : ''}`)), StatusBadge(p.running ? 'running' : p.status)),
    h('p', { class: 'pl-desc' }, p.manifest.description || 'No description.'),
    h('div', { class: 'row wrap gap-1' }, p.manifest.category ? Chip(p.manifest.category) : null, Badge(`${p.granted.length}/${p.manifest.permissions.length} permissions`, 'outline', 'shield'),
      p.compatible ? null : Badge('incompatible', 'warn', 'alert'), p.crash_count ? Badge(plural(p.crash_count, 'crash', 'crashes'), 'err') : null,
      p.sandbox ? Badge(p.sandbox, 'neutral', 'lock') : null),
    h('div', { class: 'row', style: { marginTop: 'auto' } }, h('span', { class: 'subtle xs grow' }, p.running ? `running · pid ${p.pid}` : p.enabled ? 'enabled · not running' : 'disabled'), ...cardActions(p)));
  return card;
}

/** Primary actions for an installed plugin (same operations as its detail page). @param {any} p */
function cardActions(p) {
  const done = () => refresh('plugins');
  if (!p.enabled) return [Button({ label: 'Review & enable', icon: 'shield', size: 'sm', variant: 'primary', disabled: !p.compatible, title: p.compatible ? '' : 'Incompatible with this FORGE version', onClick: () => enableDialog(p) })];
  return [
    Button({ label: 'Restart', icon: 'refresh', size: 'sm', variant: 'ghost', onClick: () => act('Restart', () => post(`/plugins/${p.name}/restart`), `${p.name} restarted`).then(done) }),
    Button({ label: 'Disable', icon: 'pauseCircle', size: 'sm', onClick: () => act('Disable', () => post(`/plugins/${p.name}/disable`), `${p.name} disabled`).then(done) }),
  ];
}


/** @param {any} c */
function catalogCard(c) {
  const m = c.manifest;
  const installed = c.installed_version;
  return h('div', { class: 'plugin-card', 'data-state': 'idle' },
    h('div', { class: 'row' }, h('span', { class: 'pl-icon' }, icon('package')), h('div', { class: 'grow col', style: { gap: 0 } }, h('span', { class: 'pc-name' }, m.name), h('span', { class: 'subtle xs' }, `v${m.version}${m.author ? ' · ' + m.author : ''}`)),
      c.update_available ? Badge(`update from v${installed}`, 'accent', 'arrowUp') : installed ? Badge('installed', 'ok', 'check') : null),
    h('p', { class: 'pl-desc' }, m.description || 'No description.'),
    h('div', { class: 'row wrap gap-1' }, m.category ? Chip(m.category) : null, Badge(plural(m.permissions.length, 'permission'), 'outline', 'shield'), Badge(`API ${m.forge_api}`, c.compatible ? 'neutral' : 'warn')),
    !c.compatible ? h('div', { class: 'warn-fg xs' }, c.compat_error) : null,
    h('div', { class: 'row', style: { marginTop: 'auto' } }, h('span', { class: 'subtle xs mono ellipsis grow', title: c.path }, shortPath(c.path)),
      installed && !c.update_available ? Button({ label: 'Open', size: 'sm', onClick: () => go(`plugins/${m.name}`) })
        : Button({ label: c.update_available ? 'Update' : 'Install', icon: c.update_available ? 'arrowUp' : 'download', size: 'sm', variant: 'primary', disabled: !c.compatible,
          onClick: async () => {
            const info = /** @type {any} */ (await act(c.update_available ? 'Update' : 'Install', () => post('/plugins/install', { path: c.path }), c.update_available ? `Updated ${m.name} to v${m.version}` : `Installed ${m.name}`));
            await refresh('plugins'); refresh('catalog');
            if (c.update_available) toast({ title: 'Plugin disabled after update', message: 'Review its permissions to enable it again (new versions may request different ones).', kind: 'info' });
            enableDialog(info);
          } })));
}

export function installDialog() {
  dialog({ title: 'Install plugin from folder', initialFocus: '#pl-path',
    body: h('div', { class: 'col gap-3' },
      Input({ label: 'Plugin folder', id: 'pl-path', mono: true, placeholder: '/absolute/path/to/plugin', hint: 'The folder must contain forge-plugin.toml. It is validated (manifest, symlinks, size), hashed and copied. It starts disabled.' }),
      h('div', { class: 'row subtle xs' }, icon('shield', { size: 12 }), 'You review and grant permissions before it ever runs.')),
    actions: [{ label: 'Install', variant: 'primary', icon: 'download', onClick: async () => {
      const path = /** @type {HTMLInputElement} */ (document.getElementById('pl-path')).value.trim();
      if (!path) throw new Error('Enter a folder path');
      const info = /** @type {any} */ (await post('/plugins/install', { path }));
      toast({ title: `Installed ${info.name} v${info.version}`, message: 'Review permissions to enable it.', kind: 'ok' });
      await refresh('plugins'); refresh('catalog');
      setTimeout(() => enableDialog(info), 50);
      return true;
    } }] });
}

export function catalogDialog() {
  dialog({ title: 'Add catalog folder', initialFocus: '#cat-path',
    body: Input({ label: 'Folder containing plugin folders', id: 'cat-path', mono: true, placeholder: '/path/to/forge/plugins' }),
    actions: [{ label: 'Add', variant: 'primary', icon: 'plus', onClick: async () => {
      const p = /** @type {HTMLInputElement} */ (document.getElementById('cat-path')).value.trim();
      if (!p.startsWith('/')) throw new Error('Use an absolute path');
      await saveConfig(c => { if (!c.plugins.catalog_dirs.includes(p)) c.plugins.catalog_dirs.push(p); });
      await refresh('catalog');
      toast({ title: 'Catalog folder added', message: `${(res('catalog').data || []).length} plugin(s) available`, kind: 'ok' });
      return true;
    } }] });
}
