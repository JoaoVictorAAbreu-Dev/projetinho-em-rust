// @ts-check
/** Workflow run detail — objective: understand what happened in a run and recover from failures. */
import { h, replace } from '../core/dom.js';
import { icon } from '../core/icons.js';
import { api, post } from '../core/api.js';
import { ago, duration, dateTime, clock } from '../core/format.js';
import { Button, Panel, EmptyState, ErrorState, Skeleton, StatusBadge, MetricCard, Banner, Badge, KeyValue } from '../ui/components.js';
import { act } from '../ui/overlay.js';
import { outputs, refresh } from '../state.js';
import { go, runWorkflow } from '../actions.js';

/** @param {HTMLElement} root @param {any} ctx */
export default function run(root, ctx) {
  const id = ctx.route.segments[2];
  ctx.setHeader({ crumbs: [{ label: 'Automation Studio', href: '#/automations' }, { label: 'Run ' + (id || '').slice(0, 8) }] });
  let data = /** @type {any} */ (null); let stopped = false; let timer = 0;
  const load = async () => {
    try { data = await api(`/runs/${id}`); draw(); }
    catch (e) { replace(root, ErrorState(/** @type {Error} */ (e), load)); return; }
    clearTimeout(timer);
    if (!stopped && ['queued', 'running'].includes(data.status)) timer = window.setTimeout(load, 800);
  };
  ctx.onCleanup(() => { stopped = true; clearTimeout(timer); });
  ctx.live('automation.step.output', (e) => {
    if (e.payload.run_id !== id) return;
    const pre = root.querySelector('pre[data-live]');
    if (pre) { const at = pre.scrollTop + pre.clientHeight >= pre.scrollHeight - 20; pre.append(e.payload.line + '\n'); if (at) pre.scrollTop = pre.scrollHeight; }
  });
  replace(root, Skeleton({ height: 300 }));
  load();

  function draw() {
    const r = data;
    const active = ['queued', 'running'].includes(r.status);
    ctx.setHeader({ crumbs: [{ label: 'Automation Studio', href: '#/automations' }, { label: r.workflow_name, href: `#/automations/${r.workflow_id}` }, { label: `Run ${r.id.slice(0, 8)}` }], actions: [
      active ? Button({ label: 'Cancel run', icon: 'stop', size: 'sm', variant: 'danger', onClick: () => act('Cancel', () => post(`/runs/${r.id}/cancel`), 'Cancellation requested').then(load) }) : null,
      ['failed', 'interrupted'].includes(r.status) ? Button({ label: `Resume from step ${r.current_step + 1}`, icon: 'retry', size: 'sm', variant: 'primary', title: 'Start a linked run from the last checkpoint, keeping earlier step outputs',
        onClick: async () => { const n = /** @type {any} */ (await act('Resume', () => post(`/runs/${r.id}/resume`))); refresh('runs'); go(`automations/run/${n.run_id}`); } }) : null,
      !active ? Button({ label: 'Run again', icon: 'play', size: 'sm', onClick: () => runWorkflow(r.workflow_id) }) : null,
      Button({ label: 'Open in Studio', icon: 'workflow', size: 'sm', variant: 'ghost', onClick: () => go(`automations/${r.workflow_id}`) }),
    ].filter(Boolean) });
    const byStep = new Map();
    for (const s of r.steps) { if (!byStep.has(s.step_index)) byStep.set(s.step_index, []); byStep.get(s.step_index).push(s); }
    const elapsed = r.started_at ? (r.finished_at || Date.now()) - r.started_at : null;
    replace(root,
      h('div', { class: 'grid g-metrics' },
        MetricCard({ label: 'Status', icon: 'activity', value: StatusBadge(r.status), sub: r.finished_at ? `finished ${ago(r.finished_at)}` : active ? 'in progress' : '' }),
        MetricCard({ label: 'Progress', icon: 'workflow', value: `${Math.min(r.current_step, r.total_steps)} / ${r.total_steps}`, sub: 'checkpointed steps' }),
        MetricCard({ label: 'Duration', icon: 'timer', value: duration(elapsed), sub: r.started_at ? `started ${dateTime(r.started_at)}` : `queued ${ago(r.created_at)}` }),
        MetricCard({ label: 'Trigger', icon: 'zap', value: r.trigger.type, sub: r.trigger.kind || (r.trigger.from ? `resume of ${r.trigger.from.slice(0, 8)}` : '') })),
      r.error ? Banner({ tone: r.status === 'interrupted' ? 'warn' : 'err', title: r.status === 'interrupted' ? 'Run interrupted' : 'Run failed', body: r.error,
        actions: ['failed', 'interrupted'].includes(r.status) ? [Button({ label: 'Resume', icon: 'retry', size: 'sm', onClick: async () => { const n = /** @type {any} */ (await act('Resume', () => post(`/runs/${r.id}/resume`))); go(`automations/run/${n.run_id}`); } })] : [] }) : null,
      r.resumed_from ? Banner({ tone: 'info', icon: 'retry', title: 'Resumed run', body: h('span', null, 'Continues from the checkpoint of ', h('a', { href: `#/automations/run/${r.resumed_from}`, class: 'accent-fg' }, `run ${r.resumed_from.slice(0, 8)}`), '; completed steps were not executed again.') }) : null,
      h('div', { class: 'grid g-21', style: { alignItems: 'start' } },
        Panel({ title: 'Steps', sub: 'Every attempt is recorded; retries appear as additional attempts', body: r.steps.length || active ? timeline(r, byStep) : EmptyState({ compact: true, title: 'No steps executed', message: r.status === 'cancelled' ? 'The run was cancelled before starting.' : '' }) }),
        h('div', { class: 'col gap-4' },
          Panel({ title: 'Run details', body: KeyValue([['Run id', h('span', { class: 'mono xs' }, r.id)], ['Workflow version', `v${r.workflow_version}`], ['Created', dateTime(r.created_at)], ['Started', r.started_at ? dateTime(r.started_at) : '—'], ['Finished', r.finished_at ? dateTime(r.finished_at) : '—']]) }),
          Panel({ title: 'Triggering event', sub: r.event ? `${r.event.kind} · depth ${r.event.depth}` : '', body: r.event ? h('pre', { class: 'code' }, JSON.stringify({ kind: r.event.kind, payload: r.event.payload, source: r.event.source, chain: r.event.chain }, null, 2)) : EmptyState({ compact: true, title: 'No event recorded' }) }))));
  }

  /** @param {any} r @param {Map<number, any[]>} byStep */
  function timeline(r, byStep) {
    const rows = [];
    for (let i = 0; i < r.total_steps; i++) {
      const attempts = byStep.get(i) || [];
      const last = attempts[attempts.length - 1];
      const state = last ? last.status : i === r.current_step && r.status === 'running' ? 'running' : r.status === 'running' || r.status === 'queued' ? 'queued' : 'skipped';
      const pending = !last;
      rows.push(h('li', { class: `tl-step tl-${state}` },
        h('span', { class: 'tl-dot', 'aria-hidden': 'true' }, icon({ succeeded: 'check', failed: 'x', running: 'circleDashed', cancelled: 'minusCircle', interrupted: 'pauseCircle', skipped: 'minusCircle', queued: 'clock' }[state] || 'circleDashed', { size: 12 })),
        h('div', { class: 'col', style: { gap: '6px', minWidth: 0 } },
          h('div', { class: 'row' }, h('b', { class: 'mono' }, last?.name || `step ${i + 1}`), pending ? Badge(r.status === 'running' && i === r.current_step ? 'starting' : 'not run', 'neutral') : StatusBadge(state),
            attempts.length > 1 ? Badge(`${attempts.length} attempts`, 'warn', 'retry') : null, h('span', { class: 'spacer' }),
            last ? h('span', { class: 'subtle xs num' }, last.finished_at ? duration(last.finished_at - last.started_at) : `${clock(last.started_at, true)} · running`) : null),
          attempts.length > 1 ? h('ol', { class: 'attempts' }, attempts.slice(0, -1).map(a => h('li', null, StatusBadge(a.status), h('span', { class: 'subtle xs' }, ` attempt ${a.attempt} · ${duration((a.finished_at || a.started_at) - a.started_at)}`), a.error ? h('span', { class: 'err-fg xs' }, ` — ${a.error}`) : null))) : null,
          last?.error ? h('div', { class: last.status === 'skipped' ? 'subtle xs' : 'err-fg xs', style: { overflowWrap: 'anywhere' } }, last.error) : null,
          last && last.status === 'running' ? h('pre', { class: 'terminal', 'data-live': '', style: { maxHeight: '260px' }, 'aria-live': 'polite', 'aria-label': 'Live step output' }, (outputs.get(r.id) || []).join('\n')) : null,
          last?.output ? output(last.output) : null)));
    }
    return h('ol', { class: 'timeline' }, rows);
  }
}

/** Render a step output (exec results get a compact header). @param {string} o */
function output(o) {
  let v; try { v = JSON.parse(o); } catch { return h('pre', { class: 'code' }, o); }
  if (v && typeof v === 'object' && 'exit_code' in v) {
    return h('details', { class: 'out-details', open: v.output && v.output.length < 2000 ? true : null },
      h('summary', null, `exit ${v.exit_code ?? '–'} · ${duration(v.duration_ms)}${v.truncated ? ' · output truncated' : ''}`),
      h('pre', { class: 'code' }, v.output || '(no output)'));
  }
  return h('details', { class: 'out-details' }, h('summary', null, 'Result'), h('pre', { class: 'code' }, JSON.stringify(v, null, 2)));
}
