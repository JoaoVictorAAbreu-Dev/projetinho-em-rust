// @ts-check
/**
 * Overview — primary objective: know at a glance whether anything is wrong and what
 * needs attention, then jump straight to it. Everything shown is live data.
 */
import { h } from '../core/dom.js';
import { icon } from '../core/icons.js';
import { href, navigate } from '../core/router.js';
import { bytes, rate, pct, ago, duration, loadTone, shortPath, plural, date, percent } from '../core/format.js';
import { Button, MetricCard, Panel, EmptyState, Skeleton, ErrorState, StatusBadge, HealthRing, Badge, Meter, PageHead } from '../ui/components.js';
import { TimeSeries } from '../charts/timeseries.js';
import { ColumnChart } from '../charts/bars.js';
import { Sparkline } from '../charts/sparkline.js';
import { R, res, store, visibleProjects, workspace } from '../state.js';
import { go, scanWorkspace } from '../actions.js';
import { region } from './_util.js';

/** Issues requiring attention, derived from real state. Each has a destination. */
function issues() {
  /** @type {{ tone: 'err'|'warn', icon: string, title: string, detail: string, href: string }[]} */ const out = [];
  const st = res('status').data;
  for (const a of (res('anomalies').data || []).filter((/** @type {any} */ a) => !a.resolved_at).slice(0, 3))
    out.push({ tone: a.severity === 'critical' ? 'err' : 'warn', icon: 'activity', title: a.message, detail: `Active since ${ago(a.ts)}`, href: '#/system' });
  const day = Date.now() - 86400e3;
  const failed = (res('runs').data || []).filter((/** @type {any} */ r) => r.status === 'failed' && r.created_at > day);
  if (failed.length) out.push({ tone: 'err', icon: 'workflow', title: `${plural(failed.length, 'workflow run')} failed in the last 24 h`, detail: [...new Set(failed.map((/** @type {any} */ r) => r.workflow_name))].slice(0, 3).join(', '), href: `#/automations/run/${failed[0].id}` });
  const interrupted = (res('runs').data || []).filter((/** @type {any} */ r) => r.status === 'interrupted');
  if (interrupted.length) out.push({ tone: 'warn', icon: 'pauseCircle', title: `${plural(interrupted.length, 'interrupted run')} awaiting review`, detail: 'Resume from the last checkpoint or discard', href: `#/automations/run/${interrupted[0].id}` });
  const badPlugins = (res('plugins').data || []).filter((/** @type {any} */ p) => ['quarantined', 'error', 'tampered', 'blocked'].includes(p.status));
  for (const p of badPlugins) out.push({ tone: 'err', icon: 'plugin', title: `Plugin ${p.name} is ${p.status}`, detail: (p.last_error || '').split('\n')[0].slice(0, 120), href: `#/plugins/${p.name}` });
  const conflicts = visibleProjects().filter(p => p.git?.conflicts > 0);
  if (conflicts.length) out.push({ tone: 'err', icon: 'git', title: `Merge conflicts in ${plural(conflicts.length, 'project')}`, detail: conflicts.map(p => p.name).join(', '), href: `#/projects/${conflicts[0].id}/git` });
  const poor = visibleProjects().filter(p => p.health < 55);
  if (poor.length) out.push({ tone: 'warn', icon: 'projects', title: `${plural(poor.length, 'project')} in poor health`, detail: poor.slice(0, 3).map(p => p.name).join(', '), href: '#/projects?sort=health' });
  if (st && !st.sandbox?.bubblewrap) out.push({ tone: 'warn', icon: 'shield', title: 'Plugin sandbox unavailable', detail: st.sandbox.required ? 'Plugins are blocked until bubblewrap is installed' : 'Plugins run without OS isolation', href: '#/settings/diagnostics' });
  if (st?.recovery?.length) out.push({ tone: 'warn', icon: 'refresh', title: 'Recovered from an unclean shutdown', detail: st.recovery[0], href: '#/settings/diagnostics' });
  if (st?.events_dropped > 0) out.push({ tone: 'warn', icon: 'database', title: `${st.events_dropped} events were not persisted`, detail: 'The persistence queue overflowed during a burst', href: '#/settings/diagnostics' });
  return out;
}

/** @param {HTMLElement} root @param {any} ctx */
export default function dashboard(root, ctx) {
  ctx.setHeader({ crumbs: [{ label: 'Overview' }], actions: [
    Button({ label: 'Rescan', icon: 'refresh', size: 'sm', variant: 'ghost', onClick: scanWorkspace, title: 'Discover projects in all workspaces' }),
    Button({ label: 'Run command', icon: 'terminal', size: 'sm', onClick: () => go('commands') }),
  ] });
  for (const f of [R.status, R.projects, R.workflows, R.plugins, R.tasks, R.runs, R.anomalies, R.current]) f().catch(() => {});
  R.automationAnalytics(14).catch(() => {});
  ctx.every(10_000, () => { R.anomalies().catch(() => {}); R.runs().catch(() => {}); });

  const ws = workspace.get();
  root.append(PageHead({ title: 'Overview', desc: ws ? `Workspace ${shortPath(ws)} · system-wide resources` : 'All workspaces · live state of your machine, projects and automations' }));

  // — Health summary
  root.append(region(ctx, ['anomalies', 'runs', 'plugins', 'projects', 'status', 'workspace'], () => {
    const list = issues();
    const loading = ['status', 'runs', 'plugins'].some(k => res(k).status !== 'ready');
    if (!list.length) return h('div', { class: 'banner ok', role: 'status' }, icon('checkCircle'),
      h('div', { class: 'grow' }, h('div', { class: 'b-title' }, loading ? 'Checking system health…' : 'All systems nominal'),
        h('div', { class: 'b-body' }, loading ? 'Gathering status from the core.' : 'No active anomalies, failed runs, plugin faults or project conflicts.')));
    const errs = list.filter(i => i.tone === 'err').length;
    return h('section', { class: 'panel', 'aria-label': 'Needs attention', style: { borderColor: `color-mix(in srgb, var(--${errs ? 'err' : 'warn'}) 35%, var(--line))` } },
      h('div', { class: 'panel-head' }, h('span', { class: `${errs ? 'err' : 'warn'}-fg` }, icon(errs ? 'alertCircle' : 'alert')),
        h('h2', null, `${plural(list.length, 'item')} need${list.length === 1 ? 's' : ''} attention`), h('span', { class: 'sub' }, errs ? `${errs} critical` : 'warnings only')),
      h('div', { class: 'list' }, list.map(i => h('a', { class: 'list-row', href: i.href },
        h('span', { class: `${i.tone}-fg none` }, icon(i.icon, { label: i.tone === 'err' ? 'error' : 'warning' })),
        h('span', { class: 'primary ellipsis' }, i.title), h('span', { class: 'secondary grow ellipsis' }, i.detail), icon('chevronRight', { size: 14 })))));
  }));

  // — Resource metrics (live)
  const metrics = region(ctx, ['sample', 'current'], () => {
    const s = store.get('sample') || res('current').data?.sample;
    const samples = (store.get('liveSamples') || res('current').data?.live || []).slice(-60);
    if (!s) return h('div', { class: 'grid g-metrics' }, [...Array(5)].map(() => Skeleton({ height: 104 })));
    const mem = pct(s.mem_used, s.mem_total), disk = pct(s.disk_used, s.disk_total);
    const procs = res('current').data?.processes || [];
    return h('div', { class: 'grid g-metrics' },
      MetricCard({ label: 'CPU', icon: 'cpu', value: s.cpu.toFixed(0), unit: '%', tone: loadTone(s.cpu) === 'ok' ? null : loadTone(s.cpu), sub: `load ${s.load1.toFixed(2)} · ${s.per_core.length} cores`,
        spark: Sparkline(samples.map((/** @type {any} */ x) => x.cpu), { max: 100, label: 'CPU last 2 minutes', color: 'var(--c1)' }), onClick: () => go('system') }),
      MetricCard({ label: 'Memory', icon: 'memory', value: mem.toFixed(0), unit: '%', tone: loadTone(mem, 80, 92) === 'ok' ? null : loadTone(mem, 80, 92), sub: `${bytes(s.mem_used)} of ${bytes(s.mem_total)}`,
        spark: Sparkline(samples.map((/** @type {any} */ x) => pct(x.mem_used, x.mem_total)), { max: 100, label: 'Memory last 2 minutes', color: 'var(--c2)' }), onClick: () => go('system') }),
      MetricCard({ label: 'Disk usage', icon: 'disk', value: disk.toFixed(0), unit: '%', tone: loadTone(disk, 85, 95) === 'ok' ? null : loadTone(disk, 85, 95), sub: `${bytes(s.disk_total - s.disk_used)} free · ↓${rate(s.disk_read)} ↑${rate(s.disk_write)}`,
        spark: Meter({ value: disk, label: 'Disk usage', tone: loadTone(disk, 85, 95) }), onClick: () => go('system') }),
      MetricCard({ label: 'Network', icon: 'network', value: rate(s.net_rx).split(' ')[0], unit: rate(s.net_rx).split(' ').slice(1).join(' ') + ' ↓', sub: `↑ ${rate(s.net_tx)}`,
        spark: Sparkline(samples.map((/** @type {any} */ x) => x.net_rx), { label: 'Download rate', color: 'var(--c3)' }), onClick: () => go('system') }),
      MetricCard({ label: 'Top process', icon: 'process', value: procs[0] ? procs[0].cpu.toFixed(0) : '–', unit: procs[0] ? '% CPU' : '', sub: procs[0] ? `${procs[0].name} · ${bytes(procs[0].mem)}` : 'Waiting for process scan', onClick: () => procs[0] ? navigate('system', { query: { proc: procs[0].name } }) : go('system') }));
  });
  root.append(metrics);

  // — Charts row
  const live = TimeSeries({ label: 'CPU and memory utilization, last 10 minutes', height: 190, yMax: 100, yFormat: (v) => `${Math.round(v)}%`, series: [] });
  const feed = () => {
    const samples = store.get('liveSamples')?.length ? store.get('liveSamples') : res('current').data?.live || [];
    live.update({ series: [
      { name: 'CPU', color: 'var(--c1)', area: true, points: samples.map((/** @type {any} */ s) => ({ t: s.ts, v: s.cpu })) },
      { name: 'Memory', color: 'var(--c2)', points: samples.map((/** @type {any} */ s) => ({ t: s.ts, v: pct(s.mem_used, s.mem_total) })) },
    ] });
  };
  feed(); ctx.on(['liveSamples', 'current'], feed);
  const autoChart = region(ctx, ['an-auto-14'], () => {
    const r = res('an-auto-14');
    if (r.status === 'error' && !r.data) return ErrorState(r.error, () => R.automationAnalytics(14));
    if (!r.data) return Skeleton({ height: 190 });
    if (!r.data.total) return EmptyState({ compact: true, icon: 'workflow', title: 'No workflow runs in 14 days', message: 'Run history appears here once automations execute.', actions: [Button({ label: 'Open Automation Studio', size: 'sm', onClick: () => go('automations') })] });
    return ColumnChart({ label: 'Workflow runs per day, last 14 days. Select a day to list its executions.', height: 166, onSelect: (i) => navigate('automations', { query: { tab: 'executions', day: String(r.data.per_day[i].day) } }), series: [{ key: 'succeeded', name: 'Succeeded', color: 'var(--ok)' }, { key: 'failed', name: 'Failed', color: 'var(--err)' }, { key: 'other', name: 'Cancelled / interrupted', color: 'var(--fg-subtle)' }],
      buckets: r.data.per_day.map((/** @type {any} */ d) => ({ label: new Date(d.day).toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' }), short: date(d.day), values: { succeeded: d.succeeded, failed: d.failed, other: d.cancelled + d.interrupted } })) });
  });
  root.append(h('div', { class: 'grid g-21' },
    Panel({ title: 'Resources', sub: 'Live · CPU & memory utilization (%) · updates every 2 s', body: live.el, actions: [Button({ label: 'System', size: 'sm', variant: 'ghost', icon: 'chevronRight', onClick: () => go('system') })] }),
    Panel({ title: 'Automation runs', sub: 'Last 14 days · click a day to see its runs', body: autoChart, actions: [Button({ label: 'Studio', size: 'sm', variant: 'ghost', icon: 'chevronRight', onClick: () => go('automations') })] })));

  // — Activity row
  const recentProjects = region(ctx, ['projects', 'workspace'], () => {
    if (res('projects').status !== 'ready' && !res('projects').data) return h('div', { class: 'panel-body' }, Skeleton({ lines: 5 }));
    const ps = [...visibleProjects()].sort((a, b) => (b.last_activity || 0) - (a.last_activity || 0)).slice(0, 6);
    if (!ps.length) return EmptyState({ compact: true, icon: 'projects', title: 'No projects yet', message: workspace.roots().length ? 'Rescan to discover projects in your workspaces.' : 'Add a workspace folder to discover projects.', actions: [Button({ label: 'Rescan', size: 'sm', onClick: scanWorkspace })] });
    return h('div', { class: 'list' }, ps.map(p => h('a', { class: 'list-row', href: href('projects', p.id) }, HealthRing(p.health),
      h('div', { class: 'grow col', style: { gap: '1px' } }, h('span', { class: 'primary ellipsis' }, p.name), h('span', { class: 'secondary ellipsis' }, [p.languages[0]?.name, p.git?.branch && `⎇ ${p.git.branch}`].filter(Boolean).join(' · ') || shortPath(p.path))),
      p.git && (p.git.modified + p.git.staged + p.git.untracked) ? Badge(`${p.git.modified + p.git.staged + p.git.untracked} changed`, 'warn') : null,
      h('span', { class: 'secondary num' }, ago(p.last_activity)))));
  });
  const recentRuns = region(ctx, ['runs'], () => {
    const r = res('runs');
    if (!r.data) return r.status === 'error' ? ErrorState(r.error, R.runs) : h('div', { class: 'panel-body' }, Skeleton({ lines: 5 }));
    if (!r.data.length) return EmptyState({ compact: true, icon: 'workflow', title: 'No executions yet', message: 'Workflow runs appear here as they happen.' });
    return h('div', { class: 'list' }, r.data.slice(0, 6).map((/** @type {any} */ x) => h('a', { class: 'list-row', href: href('automations', 'run', x.id) }, StatusBadge(x.status),
      h('div', { class: 'grow col', style: { gap: '1px' } }, h('span', { class: 'primary ellipsis' }, x.workflow_name), h('span', { class: 'secondary ellipsis' }, `${x.trigger.type}${x.trigger.kind ? ' · ' + x.trigger.kind : ''} · step ${Math.min(x.current_step, x.total_steps)}/${x.total_steps}`)),
      h('span', { class: 'secondary num' }, x.finished_at && x.started_at ? duration(x.finished_at - x.started_at) : ago(x.created_at)))));
  });
  const pending = region(ctx, ['tasks', 'runs'], () => {
    const tasks = (res('tasks').data || []).filter((/** @type {any} */ t) => t.status === 'running');
    const runs = (res('runs').data || []).filter((/** @type {any} */ x) => x.status === 'running' || x.status === 'queued');
    if (!tasks.length && !runs.length) return EmptyState({ compact: true, icon: 'checkCircle', title: 'Nothing running', message: 'Running commands and queued workflow runs appear here.', actions: [Button({ label: 'Run a command', size: 'sm', icon: 'terminal', onClick: () => go('commands') })] });
    return h('div', { class: 'list' },
      tasks.map((/** @type {any} */ t) => h('a', { class: 'list-row', href: href('commands', t.id) }, h('span', { class: 'spinner', 'aria-label': 'running' }), h('span', { class: 'primary grow ellipsis' }, t.label), h('span', { class: 'secondary num' }, duration(Date.now() - t.started_at)))),
      runs.map((/** @type {any} */ x) => h('a', { class: 'list-row', href: href('automations', 'run', x.id) }, StatusBadge(x.status), h('span', { class: 'primary grow ellipsis' }, x.workflow_name), h('span', { class: 'secondary' }, `step ${x.current_step + 1}/${x.total_steps}`))));
  });
  ctx.every(1000, () => { if ((res('tasks').data || []).some((/** @type {any} */ t) => t.status === 'running')) pending.redraw(); });
  root.append(h('div', { class: 'grid g-3' },
    Panel({ title: 'Recent projects', sub: 'By last activity', body: recentProjects, flush: true, actions: [Button({ label: 'All', size: 'sm', variant: 'ghost', onClick: () => go('projects') })] }),
    Panel({ title: 'Recent executions', sub: 'Workflow runs', body: recentRuns, flush: true, actions: [Button({ label: 'All', size: 'sm', variant: 'ghost', onClick: () => go('automations') })] }),
    Panel({ title: 'Running & pending', sub: 'Commands and queued runs', body: pending, flush: true })));

  // — Plugins + alerts
  const pluginsBox = region(ctx, ['plugins'], () => {
    const ps = res('plugins').data;
    if (!ps) return h('div', { class: 'panel-body' }, Skeleton({ lines: 3 }));
    if (!ps.length) return EmptyState({ compact: true, icon: 'plugin', title: 'No plugins installed', message: 'Plugins run in an OS sandbox with permissions you grant.', actions: [Button({ label: 'Browse plugins', size: 'sm', onClick: () => go('plugins') })] });
    return h('div', { class: 'list' }, ps.map((/** @type {any} */ p) => h('a', { class: 'list-row', href: href('plugins', p.name) }, icon('plugin', { size: 15 }),
      h('span', { class: 'primary grow ellipsis' }, p.name, h('span', { class: 'secondary' }, `  v${p.version}`)),
      p.crash_count ? h('span', { class: 'secondary err-fg' }, `${p.crash_count} crash${p.crash_count === 1 ? '' : 'es'}`) : null,
      StatusBadge(p.running ? 'running' : p.status))));
  });
  const alertsBox = region(ctx, ['anomalies'], () => {
    const a = res('anomalies').data;
    if (!a) return h('div', { class: 'panel-body' }, Skeleton({ lines: 3 }));
    if (!a.length) return EmptyState({ compact: true, icon: 'activity', title: 'No system alerts', message: 'Sustained CPU, memory, disk or per-process spikes are recorded here.' });
    return h('div', { class: 'list' }, a.slice(0, 6).map((/** @type {any} */ x) => h('a', { class: 'list-row', href: '#/system' }, StatusBadge(x.resolved_at ? 'resolved' : x.severity),
      h('span', { class: 'primary grow ellipsis' }, x.message), h('span', { class: 'secondary' }, ago(x.ts)))));
  });
  const procBox = region(ctx, ['current'], () => {
    const ps = res('current').data?.processes;
    if (!ps) return h('div', { class: 'panel-body' }, Skeleton({ lines: 6 }));
    if (!ps.length) return EmptyState({ compact: true, icon: 'process', title: 'Process scan pending', message: 'The process table refreshes every 10 s while FORGE is open.' });
    return h('div', { class: 'list' }, [...ps].sort((a, b) => b.cpu - a.cpu).slice(0, 6).map((/** @type {any} */ p) => h('a', { class: 'list-row', href: `#/system?proc=${encodeURIComponent(p.name)}`, title: `Show ${p.name} in the process table` },
      Meter({ value: Math.min(100, p.cpu), label: `${p.name} CPU`, width: '40px', tone: loadTone(p.cpu, 50, 80) === 'ok' ? 'neutral' : loadTone(p.cpu, 50, 80) }),
      h('div', { class: 'grow col', style: { gap: '1px', minWidth: '0' } }, h('span', { class: 'primary ellipsis mono xs' }, p.name), h('span', { class: 'secondary ellipsis' }, `pid ${p.pid} · ${p.status} · up ${duration(p.run_time * 1000)}`)),
      h('span', { class: 'col', style: { gap: '1px', alignItems: 'flex-end' } }, h('span', { class: 'num' }, percent(p.cpu, 1)), h('span', { class: 'secondary num' }, bytes(p.mem))))));
  });
  ctx.every(10_000, () => { R.current().catch(() => {}); });
  root.append(h('div', { class: 'grid g-3' },
    Panel({ title: 'Active processes', sub: 'Top by CPU · refreshed every 10 s', body: procBox, flush: true, actions: [Button({ label: 'All', size: 'sm', variant: 'ghost', onClick: () => go('system') })] }),
    Panel({ title: 'Plugins', sub: 'Installed · sandboxed', body: pluginsBox, flush: true, actions: [Button({ label: 'Manage', size: 'sm', variant: 'ghost', onClick: () => go('plugins') })] }),
    Panel({ title: 'System alerts', sub: 'Anomaly detection', body: alertsBox, flush: true })));
}
