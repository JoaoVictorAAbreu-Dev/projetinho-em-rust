// @ts-check
/** Automation Studio home — objective: see every workflow's health, recent executions and trends. */
import { h, replace } from '../core/dom.js';
import { icon } from '../core/icons.js';
import { current, setQuery, navigate } from '../core/router.js';
import { post, del } from '../core/api.js';
import { ago, duration, plural, date, percent } from '../core/format.js';
import { Button, IconButton, Tabs, Panel, EmptyState, ErrorState, Skeleton, StatusBadge, Switch, MetricCard, Segmented, PageHead, Badge } from '../ui/components.js';
import { Select, menu, dialog, confirm, act } from '../ui/overlay.js';
import { Table } from '../ui/table.js';
import { ColumnChart, BarList } from '../charts/bars.js';
import { TimeSeries } from '../charts/timeseries.js';
import { R, res, refresh } from '../state.js';
import { go, runWorkflow } from '../actions.js';
import { region } from './_util.js';
import { triggerSummary } from '../studio/graph.js';
import { TEMPLATES } from '../studio/templates.js';

/** @param {HTMLElement} root @param {any} ctx */
export default function automations(root, ctx) {
  const q = current().query;
  const st = { tab: q.get('tab') || 'workflows', days: Number(q.get('days') || 14), status: q.get('status') || '', wf: q.get('wf') || '', day: Number(q.get('day')) || 0 };
  ctx.setHeader({ crumbs: [{ label: 'Automation Studio' }], actions: [
    Button({ label: 'Templates', icon: 'layers', size: 'sm', variant: 'ghost', onClick: templatesDialog }),
    Button({ label: 'New workflow', icon: 'plus', size: 'sm', variant: 'primary', onClick: () => go('automations/new') }),
  ] });
  R.workflows().catch(() => {}); R.runs().catch(() => {}); R.automationAnalytics(30).catch(() => {});
  ctx.every(5000, () => { R.runs().catch(() => {}); });
  root.append(PageHead({ title: 'Automation Studio', desc: 'Event-driven, scheduled and manual workflows with retries, checkpoints and loop protection.' }));
  const tabs = h('div'); const body = h('div', { class: 'col gap-4' });
  const drawTabs = () => replace(tabs, Tabs({ label: 'Automation sections', value: st.tab, onChange: (t) => { st.tab = t; setQuery({ tab: t === 'workflows' ? null : t }); drawTabs(); drawBody(); },
    tabs: [{ id: 'workflows', label: 'Workflows', count: (res('workflows').data || []).length }, { id: 'executions', label: 'Executions' }, { id: 'analytics', label: 'Analytics' }] }));
  const drawBody = () => replace(body, st.tab === 'executions' ? executions(ctx, st) : st.tab === 'analytics' ? analytics(ctx, st) : workflows(ctx));
  drawTabs(); drawBody();
  ctx.on(['workflows'], drawTabs);
  root.append(tabs, body);
}

/** @param {any} ctx */
function workflows(ctx) {
  return region(ctx, ['workflows', 'an-auto-30'], () => {
    const r = res('workflows');
    if (!r.data) return r.status === 'error' ? ErrorState(r.error, () => R.workflows()) : Skeleton({ lines: 6 });
    if (!r.data.length) return Panel({ title: 'Workflows', body: EmptyState({ icon: 'workflow', title: 'No workflows yet', message: 'Workflows react to events (a task failed, a project appeared, a CPU anomaly), run on schedules, chain steps with retries and survive restarts.',
      actions: [Button({ label: 'Start from a template', icon: 'layers', onClick: templatesDialog }), Button({ label: 'Blank workflow', icon: 'plus', variant: 'primary', onClick: () => go('automations/new') })] }) });
    const stats = new Map((res('an-auto-30').data?.per_workflow || []).map((/** @type {any} */ w) => [w.workflow_id, w]));
    return Panel({ title: 'Workflows', sub: 'Success rate and duration over the last 30 days', flush: true, body: Table({
      label: 'Workflows', rows: r.data, rowKey: (w) => w.id, onRow: (w) => go(`automations/${w.id}`), menu: wfMenu, sort: { key: 'name', dir: 'asc' },
      columns: [
        { key: 'enabled', label: 'On', width: '52px', render: (w) => Switch({ label: `Enable ${w.name}`, hideLabel: true, checked: w.enabled, onChange: (v) => act('Toggle', () => post(`/workflows/${w.id}/enabled`, { enabled: v })).then(() => refresh('workflows')) }) },
        { key: 'name', label: 'Workflow', sort: (w) => w.name.toLowerCase(), render: (w) => h('div', { class: 'col', style: { gap: 0 } }, h('span', { style: { fontWeight: 500 } }, w.name), h('span', { class: 'subtle xs ellipsis' }, w.definition.description || `${plural(w.definition.steps.length, 'step')} · v${w.version}`)) },
        { key: 'trigger', label: 'Trigger', sort: (w) => w.definition.trigger.type, render: (w) => h('span', { class: 'row gap-1 muted' }, icon(({ manual: 'play', interval: 'timer', cron: 'calendar', event: 'zap' })[/** @type {'manual'} */ (w.definition.trigger.type)] || 'zap', { size: 13 }), h('span', { class: 'ellipsis' }, triggerSummary(w.definition.trigger))) },
        { key: 'last', label: 'Last run', sort: (w) => w.last_run?.created_at || 0, render: (w) => w.last_run ? h('span', { class: 'row gap-1' }, StatusBadge(w.last_run.status), h('span', { class: 'subtle xs' }, ago(w.last_run.created_at))) : h('span', { class: 'subtle' }, 'Never') },
        { key: 'rate', label: 'Success (30d)', align: 'right', sort: (w) => { const s = stats.get(w.id); return s ? (s.runs - s.failed) / s.runs : -1; },
          render: (w) => { const s = stats.get(w.id); if (!s) return h('span', { class: 'subtle' }, '—'); const rate = ((s.runs - s.failed) / s.runs) * 100; return h('span', { class: `num ${rate >= 95 ? 'ok-fg' : rate >= 75 ? 'warn-fg' : 'err-fg'}`, title: `${s.runs - s.failed} of ${s.runs} runs succeeded` }, `${rate.toFixed(0)}%`, h('span', { class: 'subtle' }, ` · ${s.runs}`)); } },
        { key: 'avg', label: 'Avg duration', align: 'right', sort: (w) => stats.get(w.id)?.avg_ms ?? -1, render: (w) => h('span', { class: 'muted' }, duration(stats.get(w.id)?.avg_ms)) },
        { key: 'actions', label: '', align: 'right', render: (w) => h('div', { class: 'row gap-1', style: { justifyContent: 'flex-end' } },
          Button({ label: 'Run', icon: 'play', size: 'sm', onClick: () => runWorkflow(w.id) }),
          IconButton({ icon: 'more', label: `More actions for ${w.name}`, size: 'sm', onClick: (e) => menu(/** @type {HTMLElement} */ (e.currentTarget).getBoundingClientRect(), wfMenu(w), { label: 'Workflow actions' }) })) },
      ] }) });
  });
}

/** @param {any} w @returns {import('../ui/overlay.js').MenuItem[]} */
function wfMenu(w) {
  return [
    { label: 'Open in Studio', icon: 'edit', onSelect: () => go(`automations/${w.id}`) },
    { label: 'Run now', icon: 'play', onSelect: () => runWorkflow(w.id) },
    { label: 'View executions', icon: 'clock', onSelect: () => navigate('automations', { query: { tab: 'executions', wf: w.id } }) },
    { label: 'Duplicate', icon: 'copy', onSelect: async () => {
      const { definition } = w;
      const copy = await act('Duplicate', () => post('/workflows', { ...definition, name: `${definition.name} (copy)` }), 'Workflow duplicated');
      refresh('workflows'); go(`automations/${/** @type {any} */ (copy).id}`);
    } },
    'sep',
    { label: w.enabled ? 'Disable' : 'Enable', icon: w.enabled ? 'pauseCircle' : 'checkCircle', onSelect: () => act('Toggle', () => post(`/workflows/${w.id}/enabled`, { enabled: !w.enabled })).then(() => refresh('workflows')) },
    { label: 'Delete…', icon: 'trash', danger: true, onSelect: async () => {
      if (!(await confirm({ title: `Delete “${w.name}”?`, message: 'The workflow and its execution history are deleted. Active runs are cancelled.', danger: true, confirmLabel: 'Delete workflow' }))) return;
      await act('Delete', () => del(`/workflows/${w.id}`), 'Workflow deleted'); refresh('workflows'); refresh('runs');
    } },
  ];
}

/** @param {any} ctx @param {any} st */
function executions(ctx, st) {
  const wfs = res('workflows').data || [];
  const dayChip = st.day ? Button({ label: `Day: ${new Date(st.day).toLocaleDateString([], { month: 'short', day: 'numeric', timeZone: 'UTC' })}`, icon: 'x', size: 'sm', variant: 'ghost', title: 'Clear day filter', onClick: () => { st.day = 0; setQuery({ day: null }); dayChip?.remove(); list.redraw(); } }) : null;
  const filters = h('div', { class: 'toolbar' },
    Select({ label: 'Status', value: st.status, prefix: 'Status:', options: [{ value: '', label: 'Any' }, ...['running', 'queued', 'succeeded', 'failed', 'cancelled', 'interrupted'].map(s => ({ value: s, label: s[0].toUpperCase() + s.slice(1) }))], onChange: (v) => { st.status = v; setQuery({ status: v }); list.redraw(); } }),
    Select({ label: 'Workflow', value: st.wf, prefix: 'Workflow:', width: '260px', options: [{ value: '', label: 'All' }, ...wfs.map((/** @type {any} */ w) => ({ value: w.id, label: w.name }))], onChange: (v) => { st.wf = v; setQuery({ wf: v }); list.redraw(); } }),
    dayChip);
  const list = region(ctx, ['runs'], () => {
    const r = res('runs');
    if (!r.data) return r.status === 'error' ? ErrorState(r.error, R.runs) : Skeleton({ lines: 8 });
    const rows = r.data.filter((/** @type {any} */ x) => (!st.status || x.status === st.status) && (!st.wf || x.workflow_id === st.wf) && (!st.day || (x.created_at >= st.day && x.created_at < st.day + 86400e3)));
    return Panel({ title: 'Executions', sub: `${rows.length} of the latest ${r.data.length} runs`, flush: true, body: Table({
      label: 'Workflow executions', rows, rowKey: (x) => x.id, onRow: (x) => go(`automations/run/${x.id}`), sort: { key: 'created', dir: 'desc' },
      empty: EmptyState({ compact: true, icon: 'clock', title: 'No executions match', message: 'Runs appear here when workflows are triggered.' }),
      menu: (x) => [{ label: 'Open', icon: 'chevronRight', onSelect: () => go(`automations/run/${x.id}`) },
        ...(['failed', 'interrupted'].includes(x.status) ? [{ label: `Resume from step ${x.current_step + 1}`, icon: 'retry', onSelect: () => act('Resume', () => post(`/runs/${x.id}/resume`)).then((/** @type {any} */ n) => go(`automations/run/${n.run_id}`)) }] : []),
        ...(['running', 'queued'].includes(x.status) ? [{ label: 'Cancel', icon: 'stop', danger: true, onSelect: () => act('Cancel', () => post(`/runs/${x.id}/cancel`), 'Cancellation requested') }] : []),
        { label: 'Open workflow', icon: 'workflow', onSelect: () => go(`automations/${x.workflow_id}`) }],
      columns: [
        { key: 'status', label: 'Status', sort: (x) => x.status, render: (x) => StatusBadge(x.status) },
        { key: 'wf', label: 'Workflow', sort: (x) => x.workflow_name, render: (x) => h('span', { style: { fontWeight: 500 } }, x.workflow_name, x.resumed_from ? h('span', { class: 'subtle xs' }, ' · resumed') : null) },
        { key: 'trigger', label: 'Trigger', render: (x) => h('span', { class: 'muted xs' }, x.trigger.type, x.trigger.kind ? ` · ${x.trigger.kind}` : '') },
        { key: 'progress', label: 'Progress', render: (x) => h('span', { class: 'num muted' }, `${Math.min(x.current_step, x.total_steps)}/${x.total_steps}`) },
        { key: 'error', label: 'Error', render: (x) => x.error ? h('span', { class: x.status === 'interrupted' ? 'warn-fg' : 'err-fg', title: x.error }, x.error) : h('span', { class: 'subtle' }, '—') },
        { key: 'dur', label: 'Duration', align: 'right', sort: (x) => (x.finished_at && x.started_at ? x.finished_at - x.started_at : -1), render: (x) => x.started_at ? duration((x.finished_at || Date.now()) - x.started_at) : '—' },
        { key: 'created', label: 'Started', align: 'right', sort: (x) => x.created_at, render: (x) => h('span', { class: 'subtle' }, ago(x.created_at)) },
      ] }) });
  });
  return h('div', { class: 'col gap-3' }, filters, list);
}

/** @param {any} ctx @param {any} st */
function analytics(ctx, st) {
  R.automationAnalytics(st.days).catch(() => {});
  const range = Segmented({ label: 'Range', value: String(st.days), options: [{ value: '7', label: '7d' }, { value: '14', label: '14d' }, { value: '30', label: '30d' }, { value: '90', label: '90d' }],
    onChange: (v) => { st.days = Number(v); setQuery({ days: v === '14' ? null : v }); R.automationAnalytics(st.days).catch(() => {}); view.redraw(); } });
  const view = region(ctx, ['an-auto-7', 'an-auto-14', 'an-auto-30', 'an-auto-90'], () => {
    const r = res('an-auto-' + st.days);
    if (!r.data) return r.status === 'error' ? ErrorState(r.error, () => R.automationAnalytics(st.days)) : h('div', { class: 'col gap-4' }, Skeleton({ height: 100 }), Skeleton({ height: 220 }));
    const a = r.data;
    if (!a.total) return h('div', { class: 'col gap-3' }, h('div', { class: 'toolbar' }, range), Panel({ title: 'Analytics', body: EmptyState({ icon: 'activity', title: `No executions in the last ${st.days} days`, message: 'Analytics are computed from recorded workflow runs. Run a workflow to start collecting data.' }) }));
    const rate = a.total ? (a.succeeded / a.total) * 100 : 0;
    const label = (/** @type {number} */ d) => new Date(d).toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' });
    const xr = /** @type {[number, number]} */ ([a.per_day[0].day, a.per_day[a.per_day.length - 1].day + 864e5]);
    const trend = TimeSeries({ label: 'Average run duration per day', height: 170, xRange: xr, yFormat: (v) => duration(v), series: [{ name: 'Average duration', color: 'var(--c4)', area: true, points: a.per_day.filter((/** @type {any} */ d) => d.avg_ms != null).map((/** @type {any} */ d) => ({ t: d.day + 43200e3, v: d.avg_ms })) }] });
    return h('div', { class: 'col gap-4' },
      h('div', { class: 'toolbar' }, range, h('span', { class: 'subtle xs' }, `Computed from ${plural(a.total, 'run')} recorded in the last ${st.days} days (UTC days).`)),
      h('div', { class: 'grid g-metrics' },
        MetricCard({ label: 'Executions', icon: 'workflow', value: a.total, sub: `${(a.total / st.days).toFixed(1)} per day` }),
        MetricCard({ label: 'Success rate', icon: 'checkCircle', value: rate.toFixed(1), unit: '%', tone: rate < 75 ? 'err' : rate < 95 ? 'warn' : null, sub: `${a.succeeded} succeeded` }),
        MetricCard({ label: 'Failures', icon: 'xCircle', value: a.failed, tone: a.failed ? 'err' : null, sub: a.failed ? `${percent((a.failed / a.total) * 100, 1)} of runs` : 'None' }),
        MetricCard({ label: 'Avg execution time', icon: 'timer', value: duration(a.avg_ms), sub: 'Started → finished' })),
      h('div', { class: 'grid g-2' },
        Panel({ title: 'Executions per day', sub: 'Succeeded vs failed vs other outcomes', body: ColumnChart({ label: 'Executions per day by outcome', height: 190,
          series: [{ key: 'succeeded', name: 'Succeeded', color: 'var(--ok)' }, { key: 'failed', name: 'Failed', color: 'var(--err)' }, { key: 'other', name: 'Cancelled / interrupted', color: 'var(--fg-subtle)' }],
          buckets: a.per_day.map((/** @type {any} */ d) => ({ label: label(d.day), short: date(d.day), values: { succeeded: d.succeeded, failed: d.failed, other: d.cancelled + d.interrupted } })) }) }),
        Panel({ title: 'Duration trend', sub: 'Average execution time per day', body: a.per_day.some((/** @type {any} */ d) => d.avg_ms != null) ? trend.el : EmptyState({ compact: true, title: 'No completed runs with timing' }) })),
      h('div', { class: 'grid g-3' },
        Panel({ title: 'Most executed', sub: 'Runs per workflow', body: BarList({ label: 'Runs per workflow', format: (v) => String(v), items: a.per_workflow.slice(0, 8).map((/** @type {any} */ w) => ({ label: w.name, value: w.runs, sub: `avg ${duration(w.avg_ms)}`, color: 'var(--accent-soft)', onClick: () => go(`automations/${w.workflow_id}`) })) }) }),
        Panel({ title: 'Failure frequency', sub: 'Failed runs per workflow', body: a.per_workflow.some((/** @type {any} */ w) => w.failed) ? BarList({ label: 'Failures per workflow', format: (v) => String(v),
          items: [...a.per_workflow].filter((/** @type {any} */ w) => w.failed).sort((x, y) => y.failed - x.failed).slice(0, 8).map((/** @type {any} */ w) => ({ label: w.name, value: w.failed, sub: `${((w.failed / w.runs) * 100).toFixed(0)}% of runs`, color: 'var(--err-soft)', onClick: () => navigate('automations', { query: { tab: 'executions', wf: w.workflow_id, status: 'failed' } }) })) })
          : EmptyState({ compact: true, icon: 'checkCircle', title: 'No failures', message: 'Every run in this period succeeded or was cancelled.' }) }),
        Panel({ title: 'Recurring errors', sub: 'Grouped by message', flush: true, body: a.top_errors.length ? h('div', { class: 'list' }, a.top_errors.map((/** @type {any} */ [msg, n]) => h('div', { class: 'list-row', style: { alignItems: 'flex-start' } },
          Badge(`${n}×`, 'err'), h('span', { class: 'mono xs', style: { whiteSpace: 'normal', overflowWrap: 'anywhere' } }, msg || '(no message)'))))
          : EmptyState({ compact: true, icon: 'checkCircle', title: 'No errors recorded' }) })));
  });
  return view;
}

export function templatesDialog() {
  /** @type {{ close: () => void } | null} */ let d = null;
  d = dialog({ title: 'Start from a template', size: 'lg', body: h('div', { class: 'template-grid' }, TEMPLATES.map(t => h('button', { type: 'button', class: 'template-card', onclick: () => { d?.close(); navigate('automations/new', { query: { template: t.id } }); } },
    h('div', { class: 'row' }, h('span', { class: 'accent-fg' }, icon(t.icon)), h('span', { class: 'tc-title' }, t.title)), h('span', { class: 'tc-desc' }, t.description),
    h('span', { class: 'subtle xs' }, triggerSummary(t.def.trigger), ` · ${plural(t.def.steps.length, 'step')}`)))) });
}
