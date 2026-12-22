// @ts-check
/**
 * System — objective: see resource usage now and over time, find what is consuming it,
 * and get actionable diagnostics. Live mode streams 2 s samples; history reads persisted
 * metrics (raw ≤ 2 h, 1-minute rollups beyond).
 */
import { h, replace } from '../core/dom.js';
import { icon } from '../core/icons.js';
import { current, setQuery } from '../core/router.js';
import { api } from '../core/api.js';
import { bytes, rate, percent, pct, ago, duration, loadTone, int } from '../core/format.js';
import { MetricCard, Panel, EmptyState, ErrorState, Skeleton, StatusBadge, Segmented, SearchField, PageHead, Meter, Badge } from '../ui/components.js';
import { Select } from '../ui/overlay.js';
import { Table } from '../ui/table.js';
import { TimeSeries } from '../charts/timeseries.js';
import { BarList } from '../charts/bars.js';
import { Donut } from '../charts/donut.js';
import { R, res, store } from '../state.js';
import { load } from '../core/store.js';
import { region, series } from './_util.js';

const RANGES = [{ value: 'live', label: 'Live' }, { value: '15m', label: '15m' }, { value: '1h', label: '1h' }, { value: '6h', label: '6h' }, { value: '24h', label: '24h' }, { value: '7d', label: '7d' }];
const RANGE_MS = { '15m': 9e5, '1h': 36e5, '6h': 216e5, '24h': 864e5, '7d': 6048e5 };

/** @param {HTMLElement} root @param {any} ctx */
export default function system(root, ctx) {
  let range = current().query.get('range') || 'live';
  const pf = { q: current().query.get('proc') || '', sort: 'cpu', dir: /** @type {'asc'|'desc'} */ ('desc'), top: 'cpu' };
  ctx.setHeader({ crumbs: [{ label: 'System' }], actions: [Segmented({ label: 'Time range', value: range, options: RANGES, onChange: (v) => { range = v; setQuery({ range: v === 'live' ? null : v }); loadHistory(); drawCharts(); } })] });
  root.append(PageHead({ title: 'System', desc: 'Resource usage of this machine, measured by FORGE (sample cost and its own overhead are shown too).' }));
  R.current().catch(() => {}); R.anomalies().catch(() => {}); R.diagnosticsSys().catch(() => {});
  ctx.every(3000, () => { R.current().catch(() => {}); });
  ctx.every(15000, () => { R.diagnosticsSys().catch(() => {}); R.anomalies().catch(() => {}); if (range !== 'live') loadHistory(); });

  const histKey = () => 'hist-' + range;
  const loadHistory = () => { if (range !== 'live') load(histKey(), () => api(`/system/history?range=${range}`), { maxAge: 10_000 }).catch(() => {}); };
  loadHistory();

  // — metric cards
  root.append(region(ctx, ['sample', 'current'], () => {
    const s = store.get('sample') || res('current').data?.sample;
    if (!s) return res('current').status === 'error' ? ErrorState(res('current').error, R.current) : h('div', { class: 'grid g-metrics' }, [...Array(6)].map(() => Skeleton({ height: 96 })));
    const mem = pct(s.mem_used, s.mem_total); const swap = pct(s.swap_used, s.swap_total); const disk = pct(s.disk_used, s.disk_total);
    const t = (/** @type {string} */ x) => x === 'ok' ? null : /** @type {'warn'|'err'} */ (x);
    return h('div', { class: 'grid g-metrics dense' },
      MetricCard({ label: 'CPU', icon: 'cpu', value: s.cpu.toFixed(1), unit: '%', tone: t(loadTone(s.cpu)), sub: `load avg ${s.load1.toFixed(2)} · ${s.per_core.length} logical cores` }),
      MetricCard({ label: 'Memory', icon: 'memory', value: mem.toFixed(0), unit: '%', tone: t(loadTone(mem, 80, 92)), sub: `${bytes(s.mem_used)} of ${bytes(s.mem_total)}` }),
      MetricCard({ label: 'Swap', icon: 'layers', value: s.swap_total ? swap.toFixed(0) : '—', unit: s.swap_total ? '%' : '', tone: s.swap_total ? t(loadTone(swap, 50, 80)) : null, sub: s.swap_total ? `${bytes(s.swap_used)} of ${bytes(s.swap_total)}` : 'No swap configured' }),
      MetricCard({ label: 'Disk usage', icon: 'disk', value: disk.toFixed(0), unit: '%', tone: t(loadTone(disk, 85, 95)), sub: `${bytes(s.disk_total - s.disk_used)} free (all volumes)` }),
      MetricCard({ label: 'Disk I/O', icon: 'database', value: rate(s.disk_read + s.disk_write).split(' ')[0], unit: rate(s.disk_read + s.disk_write).split(' ').slice(1).join(' '), sub: `read ${rate(s.disk_read)} · write ${rate(s.disk_write)}` }),
      MetricCard({ label: 'Network', icon: 'network', value: rate(s.net_rx + s.net_tx).split(' ')[0], unit: rate(s.net_rx + s.net_tx).split(' ').slice(1).join(' '), sub: `↓ ${rate(s.net_rx)} · ↑ ${rate(s.net_tx)}` }),
      MetricCard({ label: 'FORGE overhead', icon: 'flame', value: s.self_cpu.toFixed(2), unit: '% CPU', sub: `${bytes(s.self_mem)} RSS · ${(s.sample_cost_us / 1000).toFixed(1)} ms per sample` }));
  }));

  // — charts
  const cpuC = TimeSeries({ label: 'CPU utilization', height: 200, yMax: 100, yFormat: (v) => `${Math.round(v)}%`, series: [] });
  const memC = TimeSeries({ label: 'Memory used', height: 200, bytes: true, yFormat: (v) => bytes(v, 0), series: [] });
  const ioC = TimeSeries({ label: 'Disk throughput', height: 170, bytes: true, yFormat: (v) => rate(v), series: [] });
  const netC = TimeSeries({ label: 'Network throughput', height: 170, bytes: true, yFormat: (v) => rate(v), series: [] });
  const cores = h('div', { class: 'cores', role: 'img', 'aria-label': 'Per-core utilization' });
  const status = h('div', { class: 'subtle xs', role: 'status' });
  const drawCharts = () => {
    if (range === 'live') {
      const ss = store.get('liveSamples')?.length ? store.get('liveSamples') : (res('current').data?.live || []);
      const P = (/** @type {(s: any) => number} */ f) => ss.map((/** @type {any} */ s) => ({ t: s.ts, v: f(s) }));
      const total = ss.length ? ss[ss.length - 1].mem_total : 0;
      cpuC.update({ xRange: undefined, series: [{ name: 'CPU', color: 'var(--c1)', area: true, points: P(s => s.cpu) }] });
      memC.update({ yMax: total || undefined, series: [{ name: 'Used', color: 'var(--c2)', area: true, points: P(s => s.mem_used) }, { name: 'Swap used', color: 'var(--c4)', points: P(s => s.swap_used) }] });
      ioC.update({ series: [{ name: 'Read', color: 'var(--c3)', area: true, points: P(s => s.disk_read) }, { name: 'Write', color: 'var(--c5)', points: P(s => s.disk_write) }] });
      netC.update({ series: [{ name: 'Download', color: 'var(--c2)', area: true, points: P(s => s.net_rx) }, { name: 'Upload', color: 'var(--c6)', points: P(s => s.net_tx) }] });
      const last = ss[ss.length - 1];
      const pc = last?.per_core || [];
      cores.setAttribute('aria-label', `Per-core utilization: ${pc.map((/** @type {number} */ v, /** @type {number} */ i) => `core ${i} ${v.toFixed(0)}%`).join(', ')}`);
      replace(cores, pc.map((/** @type {number} */ v, /** @type {number} */ i) => { const tone = loadTone(v, 80, 95); return h('div', { class: 'core-cell', title: `Core ${i}: ${v.toFixed(0)}%` },
        h('div', { class: ['core', tone !== 'ok' && tone].filter(Boolean).join(' ') }, h('i', { style: { height: `${Math.min(100, v)}%` } })), h('span', null, `${i} · ${v.toFixed(0)}%`)); }));
      status.textContent = ss.length ? `${ss.length} live samples · every ${ss.length > 1 ? Math.round((ss[ss.length - 1].ts - ss[ss.length - 2].ts) / 1000) : 2}s` : 'Waiting for the first samples…';
      return;
    }
    const r = res(histKey());
    if (!r.data) { status.textContent = r.status === 'error' ? `History unavailable: ${r.error?.message}` : 'Loading history…'; return; }
    const pts = r.data;
    const now = Date.now(); const xr = /** @type {[number, number]} */ ([now - /** @type {any} */ (RANGE_MS)[range], now]);
    const P = (/** @type {(s: any) => number} */ f) => pts.map((/** @type {any} */ p) => ({ t: p.ts, v: f(p) }));
    const total = (store.get('sample') || res('current').data?.sample)?.mem_total;
    cpuC.update({ xRange: xr, series: [{ name: 'CPU average', color: 'var(--c1)', area: true, points: P(p => p.cpu) }, ...(range === '15m' || range === '1h' ? [] : [{ name: 'CPU peak (per minute)', color: 'var(--err)', dashed: true, points: P(p => p.cpu_max) }])] });
    memC.update({ xRange: xr, yMax: total || undefined, series: [{ name: 'Used', color: 'var(--c2)', area: true, points: P(p => p.mem_used) }] });
    ioC.update({ xRange: xr, series: [{ name: 'Read', color: 'var(--c3)', area: true, points: P(p => p.disk_read) }, { name: 'Write', color: 'var(--c5)', points: P(p => p.disk_write) }] });
    netC.update({ xRange: xr, series: [{ name: 'Download', color: 'var(--c2)', area: true, points: P(p => p.net_rx) }, { name: 'Upload', color: 'var(--c6)', points: P(p => p.net_tx) }] });
    replace(cores);
    status.textContent = pts.length ? `${int(pts.length)} persisted points (${range === '15m' || range === '1h' ? 'raw samples, every 10 s' : '1-minute averages'})` : 'No history recorded for this range yet — FORGE persists metrics while it runs.';
  };
  drawCharts();
  ctx.on(['liveSamples', 'current', 'hist-15m', 'hist-1h', 'hist-6h', 'hist-24h', 'hist-7d'], drawCharts);
  root.append(h('div', { class: 'grid g-2' },
    Panel({ title: 'CPU utilization', sub: 'Percent of all cores', body: h('div', { class: 'col gap-3' }, cpuC.el, cores) }),
    Panel({ title: 'Memory', sub: 'Bytes in use (axis max = installed RAM)', body: memC.el }),
    Panel({ title: 'Disk activity', sub: 'Read / write throughput, bytes per second', body: ioC.el }),
    Panel({ title: 'Network', sub: 'Download / upload, bytes per second (all interfaces except loopback)', body: netC.el })), status);

  // — processes
  const procTable = region(ctx, ['current'], () => {
    const procs = res('current').data?.processes;
    if (!procs) return Skeleton({ lines: 8 });
    if (!procs.length) return EmptyState({ compact: true, icon: 'process', title: 'Process scan pending', message: 'The process table refreshes every 10 s while this page is open.' });
    const q = pf.q.toLowerCase();
    const rows = procs.filter((/** @type {any} */ p) => !q || p.name.toLowerCase().includes(q) || String(p.pid).includes(q));
    return Table({ label: 'Top processes', rows, rowKey: (p) => p.pid, maxHeight: '440px', sort: { key: pf.sort, dir: pf.dir }, onSort: (s) => { pf.sort = s.key; pf.dir = s.dir; },
      empty: EmptyState({ compact: true, title: `No process matches “${pf.q}”` }),
      columns: [
        { key: 'name', label: 'Process', sort: (p) => p.name.toLowerCase(), render: (p) => h('span', { class: 'mono xs' }, p.name) },
        { key: 'pid', label: 'PID', align: 'right', sort: (p) => p.pid, render: (p) => h('span', { class: 'subtle' }, p.pid) },
        { key: 'cpu', label: 'CPU', align: 'right', sort: (p) => p.cpu, render: (p) => h('span', { class: 'row gap-1', style: { justifyContent: 'flex-end' } }, Meter({ value: p.cpu, label: `${p.name} CPU`, width: '44px', tone: loadTone(p.cpu, 50, 80) === 'ok' ? 'neutral' : loadTone(p.cpu, 50, 80) }), h('span', { class: 'num', style: { width: '48px', textAlign: 'right' } }, percent(p.cpu, 1))) },
        { key: 'mem', label: 'Memory', align: 'right', sort: (p) => p.mem, render: (p) => bytes(p.mem) },
        { key: 'run_time', label: 'Uptime', align: 'right', sort: (p) => p.run_time, render: (p) => h('span', { class: 'subtle' }, duration(p.run_time * 1000)) },
        { key: 'status', label: 'State', render: (p) => h('span', { class: 'subtle xs' }, p.status) },
      ] });
  });
  const compare = region(ctx, ['current'], () => {
    const procs = res('current').data?.processes || [];
    if (!procs.length) return Skeleton({ lines: 6 });
    const top = [...procs].sort((a, b) => (pf.top === 'cpu' ? b.cpu - a.cpu : b.mem - a.mem)).slice(0, 10);
    return BarList({ label: `Top processes by ${pf.top === 'cpu' ? 'CPU' : 'memory'}`, format: (v) => (pf.top === 'cpu' ? percent(v, 1) : bytes(v)), items: top.map((p, i) => ({ label: p.name, sub: `pid ${p.pid}`, value: pf.top === 'cpu' ? p.cpu : p.mem, color: `color-mix(in srgb, ${series(i)} 28%, transparent)`, onClick: () => filterProc(String(p.pid)) })) });
  });
  const distribution = region(ctx, ['current'], () => {
    const d = res('current').data; const procs = d?.processes || []; const s = d?.sample;
    if (!procs.length || !s) return Skeleton({ height: 160 });
    const top = [...procs].sort((a, b) => b.mem - a.mem).slice(0, 6);
    const rest = Math.max(0, s.mem_used - top.reduce((a, p) => a + p.mem, 0));
    return Donut({ label: 'Memory in use by process', format: (v) => bytes(v), center: { value: bytes(s.mem_used, 1), label: 'in use' },
      items: [...top.map((p, i) => ({ label: p.name, value: p.mem, color: series(i) })), { label: 'Everything else', value: rest, color: 'var(--fg-subtle)' }] });
  });
  const procSearch = SearchField({ placeholder: 'Filter name or PID', label: 'Filter processes', width: '200px', value: pf.q, onInput: (v) => { pf.q = v; setQuery({ proc: v || null }); procTable.redraw(); } });
  /** Filter the process table (from a chart row or a dashboard link) and bring it into view. @param {string} v */
  const filterProc = (v) => {
    pf.q = v; setQuery({ proc: v || null }); procTable.redraw();
    const input = /** @type {HTMLInputElement | null} */ (procSearch.querySelector('input')); if (input) input.value = v;
    procSearch.closest('.panel')?.scrollIntoView({ block: 'start', behavior: 'smooth' });
  };
  if (pf.q) setTimeout(() => procSearch.closest('.panel')?.scrollIntoView({ block: 'start' }), 250);
  root.append(h('div', { class: 'grid g-21' },
    Panel({ title: 'Processes', sub: 'Top 40 by CPU · refreshed every 10 s', flush: true, actions: [procSearch], body: procTable }),
    h('div', { class: 'col gap-4' },
      Panel({ title: 'Resource comparison', sub: 'Top 10 processes', actions: [Segmented({ label: 'Compare by', value: pf.top, options: [{ value: 'cpu', label: 'CPU' }, { value: 'mem', label: 'Memory' }], onChange: (v) => { pf.top = v; compare.redraw(); } })], body: compare }),
      Panel({ title: 'Memory distribution', sub: 'Largest processes (RSS) vs. the rest', body: distribution }))));

  // — health & volumes
  const volumes = region(ctx, ['sample', 'current'], () => {
    const s = store.get('sample') || res('current').data?.sample;
    if (!s) return Skeleton({ lines: 3 });
    return BarList({ label: 'Disk usage per volume', format: (v) => `${v.toFixed(0)}%`, max: 100,
      items: s.disks.map((/** @type {any} */ d) => { const p = pct(d.used, d.total); return { label: d.mount, sub: `${bytes(d.total - d.used)} free of ${bytes(d.total)}`, value: p, color: `var(--${loadTone(p, 85, 95) === 'ok' ? 'neutral' : loadTone(p, 85, 95)}-soft)` }; }) });
  });
  const diagnostics = region(ctx, ['sysdiag'], () => {
    const r = res('sysdiag');
    if (!r.data) return r.status === 'error' ? ErrorState(r.error, R.diagnosticsSys) : Skeleton({ lines: 4 });
    return h('div', { class: 'list' }, r.data.map((/** @type {any} */ d) => h('div', { class: 'list-row', style: { alignItems: 'flex-start', paddingTop: '10px', paddingBottom: '10px' } },
      StatusBadge(d.severity === 'ok' ? 'ok' : d.severity), h('div', { class: 'grow col', style: { gap: '2px' } }, h('span', { class: 'primary', style: { whiteSpace: 'normal' } }, d.title),
        h('span', { class: 'secondary', style: { whiteSpace: 'normal' } }, d.detail), d.action ? h('span', { class: 'row gap-1 xs accent-fg', style: { whiteSpace: 'normal' } }, icon('chevronRight', { size: 12 }), d.action) : null))));
  });
  let anomalyFilter = 'all';
  const anomalies = region(ctx, ['anomalies'], () => {
    const r = res('anomalies');
    if (!r.data) return r.status === 'error' ? ErrorState(r.error, R.anomalies) : Skeleton({ lines: 4 });
    const rows = r.data.filter((/** @type {any} */ a) => anomalyFilter === 'all' || !a.resolved_at);
    return Table({ label: 'Anomalies', rows, rowKey: (a) => a.id, maxHeight: '320px', sort: { key: 'ts', dir: 'desc' },
      empty: EmptyState({ compact: true, icon: 'checkCircle', title: anomalyFilter === 'active' ? 'No active anomalies' : 'No anomalies recorded', message: 'Sustained CPU, memory, disk or per-process spikes are detected against a learned baseline.' }),
      columns: [
        { key: 'severity', label: 'Severity', sort: (a) => a.severity, render: (a) => StatusBadge(a.severity) },
        { key: 'kind', label: 'Kind', sort: (a) => a.kind, render: (a) => h('span', { class: 'mono xs' }, a.kind) },
        { key: 'message', label: 'Detail', render: (a) => h('span', { title: a.message }, a.message) },
        { key: 'state', label: 'State', sort: (a) => (a.resolved_at ? 1 : 0), render: (a) => a.resolved_at ? Badge(`resolved after ${duration(a.resolved_at - a.ts)}`, 'ok', 'check') : Badge('active', 'warn', 'alert') },
        { key: 'ts', label: 'Detected', align: 'right', sort: (a) => a.ts, render: (a) => h('span', { class: 'subtle' }, ago(a.ts)) },
      ] });
  });
  root.append(h('div', { class: 'grid g-12' },
    h('div', { class: 'col gap-4' }, Panel({ title: 'Health indicators', sub: 'Rule-based diagnostics with suggested actions', flush: true, body: diagnostics }), Panel({ title: 'Volumes', sub: 'Usage per mounted volume', body: volumes })),
    Panel({ title: 'Anomalies', sub: 'History of detected abnormal consumption', flush: true, actions: [Select({ label: 'Show', value: anomalyFilter, options: [{ value: 'all', label: 'All' }, { value: 'active', label: 'Active only' }], onChange: (v) => { anomalyFilter = v; anomalies.redraw(); } })], body: anomalies })));
}
