// @ts-check
/**
 * Command Center — objective: run a command or task in a project and watch it live.
 * Commands are argv vectors (no shell): what you type is tokenized client-side and each
 * token is passed literally, so `;`, `|` and `$()` never chain or expand.
 */
import { h, replace } from '../core/dom.js';
import { icon } from '../core/icons.js';
import { current, replacePath } from '../core/router.js';
import { post } from '../core/api.js';
import * as live from '../core/live.js';
import { local } from '../core/store.js';
import { ago, duration, shortPath, splitArgs, dateTime, clock } from '../core/format.js';
import { Button, IconButton, Panel, EmptyState, ErrorState, Skeleton, StatusBadge, Segmented, PageHead, Chip } from '../ui/components.js';
import { Select, toast, act } from '../ui/overlay.js';
import { R, res, refresh, visibleProjects, outputs, cfg } from '../state.js';
import { go, runTask } from '../actions.js';
import { region } from './_util.js';

/** @param {HTMLElement} root @param {any} ctx */
export default function commands(root, ctx) {
  const q = current().query;
  let selectedRun = ctx.route.segments[1] || '';
  let projectId = Number(q.get('project') || local.get('cc.project', 0)) || 0;
  let scope = local.get('cc.scope', 'project');
  /** @type {string[]} */ const history = local.get('cc.history', []);
  let hIdx = -1;
  R.projects().catch(() => {}); R.tasks().catch(() => {});

  ctx.setHeader({ crumbs: [{ label: 'Command Center' }], actions: [Button({ label: 'Allowed programs', icon: 'shield', size: 'sm', variant: 'ghost', onClick: () => go('settings/automation'), title: 'Commands run without a shell; only allowlisted programs may run' })] });
  root.append(PageHead({ title: 'Command Center', desc: 'Run tasks and commands inside your projects. No shell is involved — arguments are passed literally.' }));

  const input = h('input', { class: 'cmd-input mono', id: 'cc-input', placeholder: 'git status --short', 'aria-label': 'Command', spellcheck: 'false', autocomplete: 'off', value: q.get('cmd') || '' });
  const err = h('div', { role: 'alert' });

  const project = () => visibleProjects().find(p => p.id === projectId) || null;
  const submit = async () => {
    replace(err);
    const p = project();
    if (!p) { replace(err, h('div', { class: 'field' }, h('div', { class: 'error' }, icon('alertCircle', { size: 12 }), 'Choose a project to run in.'))); return; }
    let argv;
    try { argv = splitArgs(input.value.trim()); } catch (e) { replace(err, h('div', { class: 'error' }, icon('alertCircle', { size: 12 }), /** @type {Error} */ (e).message)); return; }
    if (!argv.length) return;
    try {
      const r = /** @type {any} */ (await post(`/projects/${p.id}/run`, { program: argv[0], args: argv.slice(1) }));
      const line = input.value.trim();
      const hi = history.indexOf(line); if (hi >= 0) history.splice(hi, 1);
      history.unshift(line); history.splice(30); local.set('cc.history', history); hIdx = -1;
      input.value = '';
      selectedRun = r.run_id; replacePath(`commands/${r.run_id}`);
      await refresh('tasks'); drawOutput(); historyBox.redraw();
    } catch (e) {
      const msg = /** @type {Error} */ (e).message;
      replace(err, h('div', { class: 'banner err' }, icon('alertCircle'), h('div', { class: 'grow' }, h('div', { class: 'b-title' }, /allowlist/.test(msg) ? 'Program not allowed' : 'Command rejected'), h('div', { class: 'b-body' }, msg)),
        /allowlist/.test(msg) ? Button({ label: 'Edit allowlist', size: 'sm', onClick: () => go('settings/automation') }) : null));
    }
  };
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); submit(); }
    else if (e.key === 'ArrowUp' && history.length) { e.preventDefault(); hIdx = Math.min(history.length - 1, hIdx + 1); input.value = history[hIdx]; }
    else if (e.key === 'ArrowDown') { e.preventDefault(); hIdx = Math.max(-1, hIdx - 1); input.value = hIdx < 0 ? '' : history[hIdx]; }
  });

  const composer = region(ctx, ['projects', 'workspace'], () => {
    const ps = visibleProjects();
    if (!projectId && ps.length) projectId = ps[0].id;
    const p = project();
    const allowed = cfg()?.exec?.allowed_programs || [];
    return Panel({ title: 'Run', sub: p ? h('span', { class: 'mono' }, shortPath(p.path)) : 'Select a project', body: h('div', { class: 'col gap-3' },
      h('div', { class: 'row wrap' },
        ps.length ? Select({ label: 'Project', value: String(projectId), width: '220px', options: ps.map(x => ({ value: String(x.id), label: x.name, hint: x.languages[0]?.name })),
          onChange: (v) => { projectId = Number(v); local.set('cc.project', projectId); composer.redraw(); historyBox.redraw(); setTimeout(() => input.focus(), 0); } }) : Chip('No projects'),
        h('div', { class: 'cmd-field grow' }, h('span', { class: 'mono accent-fg', 'aria-hidden': 'true' }, '$'), input),
        Button({ label: 'Run', icon: 'play', variant: 'primary', onClick: submit, kbd: 'enter' })),
      err,
      p?.tasks.length ? h('div', { class: 'col', style: { gap: '6px' } }, h('span', { class: 'caps' }, 'Project tasks'),
        h('div', { class: 'row wrap gap-1' }, p.tasks.slice(0, 16).map((/** @type {any} */ t) => Button({ label: t.label, size: 'sm', icon: 'play', onClick: () => runTask(p.id, t.id) })))) : null,
      h('div', { class: 'subtle xs row wrap gap-1' }, icon('shield', { size: 12 }), `Allowed programs: ${allowed.slice(0, 14).join(', ')}${allowed.length > 14 ? `, +${allowed.length - 14} more` : ''}`, h('span', null, '·'), h('span', null, '↑/↓ recall history'))) });
  });

  const historyBox = region(ctx, ['tasks', 'projects'], () => {
    const r = res('tasks');
    if (!r.data) return r.status === 'error' ? ErrorState(r.error, () => R.tasks()) : h('div', { class: 'panel-body' }, Skeleton({ lines: 6 }));
    const rows = r.data.filter((/** @type {any} */ t) => scope === 'all' || t.project_id === projectId).slice(0, 60);
    return h('div', null,
      h('div', { class: 'row', style: { padding: '8px 12px', borderBottom: '1px solid var(--line-subtle)' } },
        Segmented({ label: 'History scope', value: scope, options: [{ value: 'project', label: 'This project' }, { value: 'all', label: 'All projects' }], onChange: (v) => { scope = v; local.set('cc.scope', v); historyBox.redraw(); } })),
      rows.length ? h('div', { class: 'list', role: 'listbox', 'aria-label': 'Execution history' }, rows.map((/** @type {any} */ t) => h('button', { type: 'button', class: 'list-row', role: 'option', 'aria-selected': String(t.id === selectedRun),
        style: t.id === selectedRun ? { background: 'var(--bg-active)' } : null, onclick: () => { selectedRun = t.id; replacePath(`commands/${t.id}`); drawOutput(); historyBox.redraw(); } },
        statusIcon(t.status), h('div', { class: 'grow col', style: { gap: '1px' } }, h('span', { class: 'primary mono ellipsis', style: { fontSize: '12px' } }, t.command.join(' ')),
          h('span', { class: 'secondary ellipsis' }, `${t.label.split(' · ')[0]} · ${ago(t.started_at)}`)),
        h('span', { class: 'secondary num none' }, t.status === 'running' ? 'running' : duration((t.finished_at || Date.now()) - t.started_at)))))
        : EmptyState({ compact: true, icon: 'terminal', title: 'No commands yet', message: scope === 'project' ? 'Commands you run in this project appear here.' : 'Run a command to start your history.' }));
  });

  const output = h('div', { class: 'col', style: { minWidth: 0 } });
  /** @type {(() => void) | null} */ let unsub = null; /** @type {number} */ let timer = 0;
  const drawOutput = () => {
    unsub?.(); unsub = null; clearInterval(timer);
    const id = current().segments[1] || '';
    selectedRun = id;
    if (!id) { replace(output, Panel({ title: 'Output', body: EmptyState({ icon: 'terminal', title: 'Nothing selected', message: 'Type a command above and press Enter, or pick a run from the history to see its output.', actions: [Button({ label: 'Focus command line', icon: 'terminal', size: 'sm', onClick: () => input.focus() })] }) })); return; }
    const t = (res('tasks').data || []).find((/** @type {any} */ x) => x.id === id);
    if (!t) { replace(output, Panel({ title: 'Output', body: res('tasks').status === 'ready' ? EmptyState({ compact: true, title: 'Run not found', message: 'It may have been cleared from history.' }) : Skeleton({ lines: 5 }) })); return; }
    const term = h('pre', { class: 'terminal', style: { minHeight: '360px', maxHeight: 'calc(100vh - 330px)', margin: 0, borderRadius: 0, border: 0 }, tabindex: '0', 'aria-label': 'Command output', 'aria-live': t.status === 'running' ? 'polite' : null });
    term.append(h('span', { class: 't-cmd' }, `$ ${t.command.join(' ')}\n`), h('span', { class: 't-dim' }, `# ${t.cwd}\n`));
    const running = t.status === 'running';
    const body = h('span');
    if (running) body.textContent = (outputs.get(id) || []).join('\n') + ((outputs.get(id) || []).length ? '\n' : '');
    else body.textContent = t.output || '';
    term.append(body);
    if (!running) term.append(h('span', { class: t.status === 'succeeded' ? 't-ok' : 't-err' }, `\n[${t.status}${t.exit_code != null ? `, exit ${t.exit_code}` : ''} after ${duration((t.finished_at || 0) - t.started_at)}]`));
    const elapsed = h('span', { class: 'num subtle xs' }, duration((t.finished_at || Date.now()) - t.started_at));
    if (running) {
      timer = window.setInterval(() => { elapsed.textContent = duration(Date.now() - t.started_at); }, 250);
      unsub = live.on('task.output', (e) => {
        if (e.payload.run_id !== id) return;
        const atBottom = term.scrollTop + term.clientHeight >= term.scrollHeight - 24;
        body.append(e.payload.line + '\n');
        if (atBottom) term.scrollTop = term.scrollHeight;
      });
    }
    const failed = ['failed', 'timeout'].includes(t.status);
    replace(output, h('section', { class: 'panel', 'aria-label': 'Command output' },
      h('div', { class: 'panel-head' }, StatusBadge(t.status), h('h2', { class: 'mono ellipsis', style: { fontSize: '12.5px', fontWeight: 500 } }, t.command.join(' ')), h('span', { class: 'spacer' }),
        h('span', { class: 'row gap-1 subtle xs' }, icon('clock', { size: 12 }), elapsed), h('span', { class: 'subtle xs' }, `· ${clock(t.started_at, true)}`),
        running ? Button({ label: 'Cancel', icon: 'stop', size: 'sm', variant: 'danger', onClick: () => act('Cancel', () => post(`/tasks/${id}/cancel`), 'Cancellation requested') }) : null,
        IconButton({ icon: 'copy', label: 'Copy output', size: 'sm', onClick: () => navigator.clipboard?.writeText(term.textContent || '').then(() => toast({ title: 'Output copied', kind: 'ok' })) }),
        !running ? IconButton({ icon: 'retry', label: 'Run again', size: 'sm', onClick: async () => {
          const p = visibleProjects().find(x => x.id === t.project_id);
          if (!p) { toast({ title: 'Project not available in this workspace', kind: 'warn' }); return; }
          const r = /** @type {any} */ (await act('Run again', () => post(`/projects/${p.id}/run`, { program: t.command[0], args: t.command.slice(1) })));
          replacePath(`commands/${r.run_id}`); await refresh('tasks'); drawOutput(); historyBox.redraw();
        } }) : null),
      failed ? h('div', { class: 'banner err', style: { borderRadius: 0, borderLeft: 0, borderRight: 0, borderTop: 0 } }, icon('alertCircle'),
        h('div', { class: 'grow' }, h('div', { class: 'b-title' }, t.status === 'timeout' ? 'Timed out' : `Exited with code ${t.exit_code ?? '?'}`),
          h('div', { class: 'b-body mono xs' }, (t.output || '').trim().split('\n').slice(-2).join(' ⏎ ').slice(0, 300) || 'No output'))) : null,
      term,
      h('div', { class: 'panel-foot' }, h('span', { class: 'mono ellipsis' }, t.cwd), h('span', { class: 'spacer' }), h('span', null, `started ${dateTime(t.started_at)}`))));
    if (!running) term.scrollTop = term.scrollHeight;
  };
  drawOutput();
  ctx.on(['tasks'], () => { const t = (res('tasks').data || []).find((/** @type {any} */ x) => x.id === selectedRun); if (!t || t.status !== 'running' || !output.querySelector('.terminal')) drawOutput(); });
  ctx.onCleanup(() => { unsub?.(); clearInterval(timer); });

  root.append(composer, h('div', { class: 'grid g-12', style: { alignItems: 'start' } },
    Panel({ title: 'Execution history', sub: 'Latest first', flush: true, body: historyBox }), output));
  setTimeout(() => input.focus(), 0);
}

/** @param {string} s */
function statusIcon(s) {
  const m = { running: ['circleDashed', 'info'], succeeded: ['checkCircle', 'ok'], failed: ['xCircle', 'err'], timeout: ['timer', 'err'], cancelled: ['minusCircle', 'neutral'], interrupted: ['pauseCircle', 'warn'] };
  const [i, tone] = /** @type {any} */ (m)[s] || ['circleDashed', 'neutral'];
  return h('span', { class: `${tone}-fg none`, title: s }, icon(i, { size: 15, label: s }));
}
