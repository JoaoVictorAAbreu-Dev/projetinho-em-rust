// @ts-check
/** Plugin detail — objective: control one plugin safely (permissions, health, commands, logs). */
import { h, replace } from '../core/dom.js';
import { icon } from '../core/icons.js';
import { current, setQuery } from '../core/router.js';
import { api, post, del } from '../core/api.js';
import { dateTime, plural } from '../core/format.js';
import { Button, Tabs, Panel, EmptyState, ErrorState, Skeleton, StatusBadge, MetricCard, Banner, Badge, KeyValue, SearchField, IconButton } from '../ui/components.js';
import { dialog, confirm, act, toast } from '../ui/overlay.js';
import { R, res, refresh } from '../state.js';
import { go } from '../actions.js';
import { region } from './_util.js';

/** @param {HTMLElement} root @param {any} ctx */
export default function plugin(root, ctx) {
  const name = ctx.route.segments[1];
  const q = current().query;
  let tab = q.get('tab') || 'overview';
  R.plugins().catch(() => {}); R.permissions().catch(() => {});
  ctx.every(4000, () => { R.plugins().catch(() => {}); });
  const view = region(ctx, ['plugins', 'permissions'], () => {
    const r = res('plugins');
    if (!r.data) return r.status === 'error' ? ErrorState(r.error, () => R.plugins()) : Skeleton({ height: 300 });
    const p = r.data.find((/** @type {any} */ x) => x.name === name);
    if (!p) { ctx.setHeader({ crumbs: [{ label: 'Plugins', href: '#/plugins' }, { label: name }] }); return EmptyState({ icon: 'plugin', title: 'Plugin not installed', actions: [Button({ label: 'All plugins', onClick: () => go('plugins') })] }); }
    ctx.setHeader({ crumbs: [{ label: 'Plugins', href: '#/plugins' }, { label: p.name }], actions: [
      p.enabled ? Button({ label: 'Restart', icon: 'refresh', size: 'sm', variant: 'ghost', onClick: () => act('Restart', () => post(`/plugins/${name}/restart`), 'Plugin restarted').then(() => refresh('plugins')) }) : null,
      p.enabled ? Button({ label: 'Disable', icon: 'pauseCircle', size: 'sm', onClick: () => act('Disable', () => post(`/plugins/${name}/disable`), 'Plugin disabled').then(() => refresh('plugins')) })
        : Button({ label: 'Review & enable', icon: 'shield', size: 'sm', variant: 'primary', disabled: !p.compatible, onClick: () => enableDialog(p) }),
      Button({ label: 'Uninstall', icon: 'trash', size: 'sm', variant: 'danger', onClick: async () => {
        if (!(await confirm({ title: `Uninstall ${p.name}?`, message: 'Its files and stored data are removed. Workflows that call it will fail until it is reinstalled.', danger: true, confirmLabel: 'Uninstall' }))) return;
        await act('Uninstall', () => del(`/plugins/${name}`), 'Plugin uninstalled'); refresh('plugins'); refresh('catalog'); go('plugins');
      } })].filter(Boolean) });
    const perms = res('permissions').data || [];
    return h('div', { class: 'col gap-4' },
      h('div', { class: 'row gap-3' }, h('span', { class: 'pl-icon lg' }, icon('plugin')), h('div', { class: 'grow col', style: { gap: '2px' } },
        h('h1', { class: 'title', style: { fontSize: 'var(--text-xl)' } }, p.name), h('span', { class: 'muted sm' }, p.manifest.description || 'No description'))),
      !p.compatible ? Banner({ tone: 'warn', title: 'Incompatible with this FORGE version', body: p.compat_error }) : null,
      p.status === 'quarantined' ? Banner({ tone: 'err', icon: 'shield', title: 'Quarantined after repeated crashes', body: 'FORGE stopped restarting it automatically. Check the logs, then restart manually.', actions: [Button({ label: 'Restart now', size: 'sm', onClick: () => act('Restart', () => post(`/plugins/${name}/restart`), 'Restarted').then(() => refresh('plugins')) })] }) : null,
      p.last_error && !p.running && p.status !== 'quarantined' ? Banner({ tone: 'err', title: 'Last error', body: h('pre', { class: 'code', style: { maxHeight: '140px', marginTop: '6px' } }, p.last_error) }) : null,
      h('div', { class: 'grid g-metrics' },
        MetricCard({ label: 'Status', icon: 'activity', value: StatusBadge(p.running ? 'running' : p.status), sub: p.running ? `pid ${p.pid}` : p.enabled ? 'enabled, not running' : 'disabled' }),
        MetricCard({ label: 'Isolation', icon: 'lock', value: p.sandbox || (p.running ? 'none' : '—'), sub: p.sandbox === 'bubblewrap' ? 'no home dir · no network unless granted' : 'starts when enabled' }),
        MetricCard({ label: 'Crashes', icon: 'alert', value: p.crash_count, tone: p.crash_count ? 'warn' : null, sub: 'restarted with backoff; quarantined after repeats' }),
        MetricCard({ label: 'Version', icon: 'package', value: `v${p.version}`, sub: `needs API ${p.manifest.forge_api} · ${p.compatible ? 'compatible' : 'incompatible'}` })),
      Tabs({ label: 'Plugin sections', value: tab, onChange: (t) => { tab = t; setQuery({ tab: t === 'overview' ? null : t }); view.redraw(); },
        tabs: [{ id: 'overview', label: 'Commands' }, { id: 'permissions', label: 'Permissions', count: p.granted.length }, { id: 'logs', label: 'Logs' }, { id: 'about', label: 'About' }] }),
      tab === 'permissions' ? permissionsTab(p, perms) : tab === 'logs' ? logsTab(ctx, name) : tab === 'about' ? aboutTab(p) : commandsTab(p, q.get('run')));
  });
  root.append(view);
}

/** @param {any} p @param {string|null} autorun */
function commandsTab(p, autorun) {
  if (!p.manifest.commands.length) return Panel({ title: 'Commands', body: EmptyState({ compact: true, icon: 'zap', title: 'This plugin exposes no commands', message: 'It may only react to events.' }) });
  const out = h('div');
  const runCmd = async (/** @type {any} */ c, /** @type {any} */ params) => {
    replace(out, Panel({ title: `Running ${c.title}…`, body: h('div', { class: 'progress-indeterminate' }) }));
    const t0 = performance.now();
    try {
      const r = await api(`/plugins/${p.name}/invoke`, { method: 'POST', body: { command: c.id, params } });
      replace(out, Panel({ title: `Result · ${c.title}`, sub: `${Math.round(performance.now() - t0)} ms`, actions: [IconButton({ icon: 'copy', label: 'Copy result', size: 'sm', onClick: () => navigator.clipboard?.writeText(JSON.stringify(r, null, 2)).then(() => toast({ title: 'Copied', kind: 'ok' })) })], body: h('pre', { class: 'code', style: { maxHeight: '420px' } }, JSON.stringify(r, null, 2)) }));
    } catch (e) {
      replace(out, Banner({ tone: 'err', title: `${c.title} failed`, body: /** @type {Error} */ (e).message }));
    }
  };
  const rows = p.manifest.commands.map((/** @type {any} */ c) => {
    const params = h('input', { class: 'input mono', placeholder: '{} params (JSON, optional)', 'aria-label': `Parameters for ${c.title}`, style: { width: '220px' } });
    return h('div', { class: 'list-row' }, icon('zap', { size: 15 }), h('div', { class: 'grow col', style: { gap: '1px' } }, h('span', { class: 'primary' }, c.title), h('span', { class: 'secondary' }, c.description || c.id)), params,
      Button({ label: 'Run', icon: 'play', size: 'sm', disabled: !p.running, title: p.running ? '' : 'Enable the plugin first', onClick: () => {
        let v = {}; try { v = params.value.trim() ? JSON.parse(params.value) : {}; params.removeAttribute('aria-invalid'); } catch { params.setAttribute('aria-invalid', 'true'); toast({ title: 'Parameters are not valid JSON', kind: 'warn' }); return; }
        return runCmd(c, v);
      } }));
  });
  const ac = autorun && p.running ? p.manifest.commands.find((/** @type {any} */ c) => c.id === autorun) : null;
  if (ac) { setQuery({ run: null }); setTimeout(() => runCmd(ac, {}), 0); }
  return h('div', { class: 'col gap-4' }, Panel({ title: 'Commands', sub: p.running ? 'Invoked over the sandboxed JSON-RPC channel' : 'Enable the plugin to run commands', flush: true, body: h('div', { class: 'list' }, rows) }), out);
}

/** @param {any} p @param {any[]} defs */
function permissionsTab(p, defs) {
  return Panel({ title: 'Permissions', sub: 'Requested by the manifest vs. granted by you', flush: true,
    actions: [Button({ label: 'Change permissions', icon: 'shield', size: 'sm', disabled: !p.compatible, onClick: () => enableDialog(p) })],
    body: p.manifest.permissions.length ? h('div', { class: 'list' }, p.manifest.permissions.map((/** @type {string} */ perm) => {
      const granted = p.granted.includes(perm);
      return h('div', { class: 'list-row' }, granted ? Badge('Granted', 'ok', 'check') : Badge('Not granted', 'neutral', 'minusCircle'),
        h('span', { class: 'mono', style: { width: '150px' } }, perm), h('span', { class: 'secondary grow', style: { whiteSpace: 'normal' } }, defs.find(d => d.id === perm)?.description || ''));
    })) : EmptyState({ compact: true, icon: 'shield', title: 'Requests no permissions', message: 'It can only compute and log; it cannot read your data.' }),
    foot: 'Calls needing a permission you did not grant are denied and recorded in the audit log (Settings → Diagnostics).' });
}

/** @param {any} ctx @param {string} name */
function logsTab(ctx, name) {
  let filter = '';
  const pre = h('pre', { class: 'terminal', style: { maxHeight: '520px', minHeight: '240px' }, tabindex: '0', 'aria-label': 'Plugin logs' });
  const loadLogs = async () => {
    try {
      const lines = /** @type {string[]} */ (await api(`/plugins/${name}/logs`));
      const shown = lines.filter(l => !filter || l.toLowerCase().includes(filter.toLowerCase()));
      const at = pre.scrollTop + pre.clientHeight >= pre.scrollHeight - 20;
      replace(pre, shown.length ? shown.map(l => h('span', { class: /CRASH|DENIED|failed|violation/i.test(l) ? 't-err' : /stderr/.test(l) ? 't-dim' : null }, l + '\n')) : h('span', { class: 't-dim' }, filter ? 'No lines match.' : 'No log output yet.'));
      if (at) pre.scrollTop = pre.scrollHeight;
    } catch (e) { replace(pre, h('span', { class: 't-err' }, /** @type {Error} */ (e).message)); }
  };
  loadLogs(); ctx.every(2000, loadLogs);
  return Panel({ title: 'Logs', sub: 'Lifecycle, stderr and denied host calls (last 300 lines) · refreshes every 2 s', actions: [SearchField({ placeholder: 'Filter lines', label: 'Filter log lines', width: '200px', onInput: (v) => { filter = v; loadLogs(); } })], body: pre });
}

/** @param {any} p */
function aboutTab(p) {
  const m = p.manifest;
  return Panel({ title: 'About', body: KeyValue([['Name', m.name], ['Version', m.version], ['Author', m.author || '—'], ['Category', m.category || '—'], ['FORGE API', `${m.forge_api} (host ${res('status').data?.plugin_api || '?'})`],
    ['Entry', h('span', { class: 'mono xs' }, m.entry.join(' '))], ['Subscribes to', m.subscribes.length ? h('span', { class: 'mono xs' }, m.subscribes.join(', ')) : '—'],
    ['Installed', dateTime(p.installed_at)], ['Status', `${p.status}${p.enabled ? ' · enabled' : ''}`]]) });
}

/** Review requested permissions and enable with an explicit grant set. @param {any} p */
export function enableDialog(p) {
  const defs = res('permissions').data || [];
  const boxes = p.manifest.permissions.map((/** @type {string} */ perm) => ({ perm, el: h('input', { type: 'checkbox', class: 'check', checked: p.enabled ? p.granted.includes(perm) : true, id: 'perm-' + perm }) }));
  const risky = ['fs:projects', 'net', 'events:emit'];
  dialog({ title: `${p.enabled ? 'Change permissions for' : 'Enable'} ${p.name}`, body: h('div', { class: 'col gap-3' },
    h('p', null, `${p.name} v${p.version}${p.manifest.author ? ` by ${p.manifest.author}` : ''} requests ${plural(p.manifest.permissions.length, 'permission')}. Grant only what you trust it with — the plugin cannot exceed this set.`),
    boxes.length ? h('div', { class: 'col', style: { gap: '2px', border: '1px solid var(--line)', borderRadius: 'var(--r-md)' } }, boxes.map((/** @type {any} */ b) => h('label', { class: 'list-row', for: 'perm-' + b.perm, style: { cursor: 'pointer', alignItems: 'flex-start' } }, b.el,
      h('div', { class: 'col', style: { gap: '1px' } }, h('span', { class: 'mono', style: { color: 'var(--fg)' } }, b.perm, risky.includes(b.perm) ? h('span', { class: 'warn-fg xs' }, '  · sensitive') : null), h('span', { class: 'secondary', style: { whiteSpace: 'normal' } }, defs.find((/** @type {any} */ d) => d.id === b.perm)?.description || ''))))) : h('p', { class: 'subtle' }, 'This plugin requests no permissions.'),
    h('div', { class: 'row subtle xs' }, icon('lock', { size: 12 }), 'Runs in a bubblewrap sandbox: its own folder read-only, no home directory, no network unless granted.')),
    actions: [{ label: p.enabled ? 'Apply & restart' : 'Enable', variant: 'primary', icon: 'shield', onClick: async () => {
      await post(`/plugins/${p.name}/enable`, { permissions: boxes.filter((/** @type {any} */ b) => b.el.checked).map((/** @type {any} */ b) => b.perm) });
      toast({ title: `${p.name} ${p.enabled ? 'restarted with new permissions' : 'enabled'}`, kind: 'ok' });
      refresh('plugins'); return true;
    } }] });
}
