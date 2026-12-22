// @ts-check
/**
 * Automation Studio editor — objective: build and fix workflows visually, with the
 * engine's real semantics (sequential steps, conditional skips, retries) and validation
 * before anything is saved. Mouse and keyboard are both first-class.
 */
import { h, s, replace, nextId } from '../core/dom.js';
import { icon } from '../core/icons.js';
import { current, replacePath } from '../core/router.js';
import { api, post, put } from '../core/api.js';
import { local } from '../core/store.js';
import { ago, duration, shortPath } from '../core/format.js';
import { Button, IconButton, Tabs, EmptyState, ErrorState, Skeleton, StatusBadge, Switch, Input, Kbd, Banner } from '../ui/components.js';
import { Select, toast, act, confirm } from '../ui/overlay.js';
import { R, res, refresh, visibleProjects, cfg } from '../state.js';
import { go } from '../actions.js';
import { defToGraph, graphToDef, connect, removeNode, insertNode, newStep, newId, autoLayout, chain, ACTIONS, NODE_W, NODE_H, triggerSummary, stepSummary } from '../studio/graph.js';
import { TEMPLATES } from '../studio/templates.js';

const OPS = [['eq', '= equals'], ['ne', '≠ not equal'], ['gt', '> greater'], ['gte', '≥ greater or equal'], ['lt', '< less'], ['lte', '≤ less or equal'], ['contains', 'contains'], ['matches', 'matches regex'], ['exists', 'exists'], ['not_exists', 'does not exist']];
const EVENT_KINDS = ['task.finished', 'task.started', 'project.discovered', 'project.updated', 'workspace.scan.completed', 'system.anomaly', 'system.anomaly.resolved', 'automation.run.finished', 'plugin.crashed', 'notification', 'project.*', 'plugin.*'];

/** @param {HTMLElement} root @param {any} ctx */
export default function studio(root, ctx) {
  const param = ctx.route.segments[1];
  const isNew = param === 'new';
  root.classList.add('studio-page');
  R.workflows().catch(() => {}); R.projects().catch(() => {}); R.plugins().catch(() => {});
  if (isNew) { start(root, ctx, null); return; }
  const boot = () => {
    const r = res('workflows');
    if (!r.data) { replace(root, r.status === 'error' ? ErrorState(r.error, () => R.workflows()) : Skeleton({ height: 480 })); return false; }
    const w = r.data.find((/** @type {any} */ x) => x.id === param);
    if (!w) { ctx.setHeader({ crumbs: [{ label: 'Automation Studio', href: '#/automations' }, { label: 'Not found' }] }); replace(root, EmptyState({ icon: 'workflow', title: 'Workflow not found', message: 'It may have been deleted.', actions: [Button({ label: 'All workflows', onClick: () => go('automations') })] })); return true; }
    replace(root); start(root, ctx, w); return true;
  };
  if (!boot()) { let done = false; ctx.on('workflows', () => { if (!done) done = boot(); }); }
}

/** @param {HTMLElement} root @param {any} ctx @param {any} wf */
function start(root, ctx, wf) {
  const tpl = TEMPLATES.find(t => t.id === current().query.get('template'));
  const baseDef = wf ? wf.definition : tpl ? structuredClone(tpl.def) : { name: 'Untitled workflow', trigger: { type: 'manual' }, steps: [] };
  const draftKey = 'studio.draft.' + (wf?.id || 'new');
  const st = {
    id: wf?.id || null,
    meta: { name: baseDef.name, description: baseDef.description || '', concurrency: baseDef.concurrency || { max: 1, on_busy: 'skip' }, timeout_secs: baseDef.timeout_secs ?? null, on_interrupt: baseDef.on_interrupt || 'fail' },
    graph: defToGraph(baseDef), selected: /** @type {string|null} */ (null), view: { x: 24, y: 24, z: 1 }, dirty: !wf && !!tpl,
    issues: /** @type {import('../studio/graph.js').Issue[]} */ ([]), tab: 'issues', run: /** @type {any} */ (null), savedJson: JSON.stringify(wf ? wf.definition : null),
  };

  // ---------------------------------------------------------------- header
  const saveBtn = Button({ label: 'Save', icon: 'check', size: 'sm', variant: 'primary', kbd: 'mod+s', onClick: () => save() });
  const runBtn = Button({ label: 'Run', icon: 'play', size: 'sm', onClick: () => runNow(), title: 'Save if needed, then run once' });
  const dirtyBadge = h('span', { class: 'subtle xs', role: 'status' });
  const setHeader = () => ctx.setHeader({ crumbs: [{ label: 'Automation Studio', href: '#/automations' }, { label: st.meta.name || 'Untitled' }], actions: [dirtyBadge, wf ? Button({ label: 'Executions', icon: 'clock', size: 'sm', variant: 'ghost', onClick: () => { st.tab = 'runs'; drawBottom(); } }) : null, runBtn, saveBtn].filter(Boolean) });
  setHeader();
  const markDirty = () => { st.dirty = true; dirtyBadge.textContent = 'Unsaved changes'; local.set(draftKey, { at: Date.now(), meta: st.meta, graph: st.graph }); validateSoon(); };

  // ---------------------------------------------------------------- layout
  const library = h('aside', { class: 'studio-lib', 'aria-label': 'Node library' });
  const canvas = h('div', { class: 'canvas', tabindex: '-1', 'aria-label': 'Workflow canvas. Drag nodes from the library, drag from an output port to connect.' });
  const world = h('div', { class: 'world' });
  const edgesSvg = s('svg', { class: 'edges', width: 4000, height: 2000, 'aria-hidden': 'true' });
  world.append(edgesSvg); canvas.append(world);
  const zoomLabel = h('span', { class: 'xs subtle num', style: { width: '40px', textAlign: 'center' } });
  const canvasTools = h('div', { class: 'canvas-tools' },
    IconButton({ icon: 'zoomOut', label: 'Zoom out', size: 'sm', onClick: () => zoomBy(1 / 1.2) }), zoomLabel,
    IconButton({ icon: 'zoomIn', label: 'Zoom in', size: 'sm', onClick: () => zoomBy(1.2) }),
    IconButton({ icon: 'maximize', label: 'Fit to view', size: 'sm', onClick: () => fit() }),
    IconButton({ icon: 'grid', label: 'Auto-arrange', size: 'sm', onClick: () => { st.graph = autoLayout(st.graph); markDirty(); drawCanvas(); fit(); } }));
  const inspector = h('aside', { class: 'studio-inspector', 'aria-label': 'Inspector' });
  const bottom = h('section', { class: 'studio-bottom panel', 'aria-label': 'Validation and executions' });
  const draftBanner = h('div');
  root.append(draftBanner, h('div', { class: 'studio' }, library, h('div', { class: 'canvas-wrap' }, canvas, canvasTools), inspector), bottom);

  // Unsaved draft from a previous session → offer recovery.
  const draft = local.get(draftKey, null);
  // Offer recovery for blank or existing workflows; a template is an explicit fresh start.
  if (draft && draft.at && !tpl && (!wf || draft.at > (wf.updated_at || 0))) {
    replace(draftBanner, Banner({ tone: 'info', icon: 'retry', title: 'Unsaved draft found', body: `You have changes from ${ago(draft.at)} that were never saved.`,
      actions: [Button({ label: 'Restore draft', size: 'sm', variant: 'primary', onClick: () => { st.meta = draft.meta; st.graph = draft.graph; st.dirty = true; dirtyBadge.textContent = 'Unsaved changes'; replace(draftBanner); drawAll(); validate(); } }),
        Button({ label: 'Discard', size: 'sm', variant: 'ghost', onClick: () => { local.set(draftKey, null); replace(draftBanner); } })] }));
  }

  // ---------------------------------------------------------------- library
  const libItem = (/** @type {string} */ type, /** @type {string} */ label, /** @type {string} */ ic, /** @type {string} */ hint) => {
    const b = h('button', { type: 'button', class: 'lib-item', draggable: 'true', 'aria-label': `Add ${label}` }, icon(ic), h('span', { class: 'grow col', style: { gap: 0 } }, h('span', null, label), h('span', { class: 'subtle xs' }, hint)), icon('plus', { size: 12 }));
    b.addEventListener('dragstart', (e) => { e.dataTransfer?.setData('text/x-forge-node', type); if (e.dataTransfer) e.dataTransfer.effectAllowed = 'copy'; });
    b.addEventListener('click', () => addNode(type));
    return b;
  };
  replace(library, h('div', { class: 'caps', style: { padding: '12px 12px 6px' } }, 'Flow'),
    libItem('conditions', 'Conditions', 'filter', 'Only run when the event matches'),
    h('div', { class: 'caps', style: { padding: '14px 12px 6px' } }, 'Steps'),
    Object.entries(ACTIONS).map(([k, a]) => libItem(k, a.label, a.icon, ({ exec: 'Program + args, no shell', project_task: 'A discovered task', notify: 'Toast + notification center', emit: 'Trigger other workflows', delay: 'Wait before continuing', plugin: 'Call a plugin command', scan: 'Rediscover projects', fail: 'Stop with an error' })[/** @type {'exec'} */ (k)])),
    h('div', { class: 'lib-help subtle xs' }, h('p', null, 'Drag onto the canvas or click to append.'), h('p', null, 'Connect by dragging from a node’s right port to another node.'), h('p', null, h('span', { class: 'kbd' }, 'Del'), ' removes the selected node · arrows move it.')));

  /** @param {string} type @param {{x:number,y:number}} [at] */
  function addNode(type, at) {
    if (type === 'conditions' && st.graph.nodes.some(n => n.kind === 'conditions')) { toast({ title: 'Conditions already exist', message: 'A workflow has one conditions gate; add more rules to it.', kind: 'warn' }); select('conditions'); return; }
    const taken = st.graph.nodes.filter(n => n.kind === 'step').map(n => n.data.name);
    const ord = chain(st.graph).order; const last = st.graph.nodes.find(n => n.id === ord[ord.length - 1]);
    const pos = at || { x: (last?.x ?? 0) + NODE_W + 72, y: last?.y ?? 80 };
    if (type === 'conditions') {
      const node = { id: 'conditions', kind: /** @type {'conditions'} */ ('conditions'), ...pos, data: [{ path: 'event.payload.status', op: 'eq', value: '' }] };
      st.graph = insertNode(st.graph, node, 'trigger');
    } else {
      const node = { id: newId(), kind: /** @type {'step'} */ ('step'), ...pos, data: newStep(type, taken) };
      st.graph = insertNode(st.graph, node);
    }
    markDirty(); drawCanvas();
    select(type === 'conditions' ? 'conditions' : st.graph.nodes[st.graph.nodes.length - 1].id);
  }

  // ---------------------------------------------------------------- canvas
  const applyView = () => { world.style.transform = `translate(${st.view.x}px, ${st.view.y}px) scale(${st.view.z})`; zoomLabel.textContent = `${Math.round(st.view.z * 100)}%`; };
  const zoomBy = (/** @type {number} */ f, cx = canvas.clientWidth / 2, cy = canvas.clientHeight / 2) => {
    const z = Math.min(2, Math.max(0.35, st.view.z * f)); const k = z / st.view.z;
    st.view.x = cx - (cx - st.view.x) * k; st.view.y = cy - (cy - st.view.y) * k; st.view.z = z; applyView();
  };
  const fit = () => {
    const ns = st.graph.nodes; if (!ns.length) return;
    // Include room for conditional skip paths (below nodes, and past the last node to "end").
    const branch = ns.some(n => n.kind === 'step' && n.data.when?.path) ? 1 : 0;
    const minX = Math.min(...ns.map(n => n.x)), minY = Math.min(...ns.map(n => n.y)), maxX = Math.max(...ns.map(n => n.x + NODE_W)) + branch * 90, maxY = Math.max(...ns.map(n => n.y + (nodeEls.get(n.id)?.offsetHeight || NODE_H))) + branch * 60;
    const W = canvas.clientWidth || 800, H = canvas.clientHeight || 400;
    const z = Math.min(1.2, Math.max(0.35, Math.min((W - 80) / (maxX - minX), (H - 80) / (maxY - minY + 40))));
    st.view = { z, x: (W - (maxX - minX) * z) / 2 - minX * z, y: (H - (maxY - minY) * z) / 2 - minY * z }; applyView();
  };
  /** @param {number} cx @param {number} cy */
  const toWorld = (cx, cy) => { const r = canvas.getBoundingClientRect(); return { x: (cx - r.left - st.view.x) / st.view.z, y: (cy - r.top - st.view.y) / st.view.z }; };

  /** @type {Map<string, HTMLElement>} */ const nodeEls = new Map();
  const issuesFor = (/** @type {string} */ id) => st.issues.filter(i => i.node === id);
  const lastStatus = (/** @type {any} */ n) => {
    const run = st.run || null; if (!run || n.kind !== 'step') return null;
    const att = run.steps.filter((/** @type {any} */ x) => x.name === n.data.name); return att.length ? att[att.length - 1].status : null;
  };

  function nodeEl(/** @type {import('../studio/graph.js').GNode} */ n) {
    const issues = issuesFor(n.id);
    const status = lastStatus(n);
    const title = n.kind === 'trigger' ? 'Trigger' : n.kind === 'conditions' ? 'Conditions' : n.data.name;
    const kindLabel = n.kind === 'step' ? /** @type {any} */ (ACTIONS)[n.data.action.type]?.label || n.data.action.type : n.kind === 'trigger' ? n.data.type : `${n.data.length} rule${n.data.length === 1 ? '' : 's'} · all must match`;
    const summary = n.kind === 'trigger' ? triggerSummary(n.data) : n.kind === 'conditions' ? n.data.map((/** @type {any} */ c) => `${c.path} ${c.op} ${c.value ?? ''}`).join(' AND ') : stepSummary(n.data);
    const ic = n.kind === 'trigger' ? ({ manual: 'play', interval: 'timer', cron: 'calendar', event: 'zap' })[/** @type {'manual'} */ (n.data.type)] || 'zap' : n.kind === 'conditions' ? 'filter' : /** @type {any} */ (ACTIONS)[n.data.action.type]?.icon || 'circleDashed';
    const el = h('div', { class: ['node', `node-${n.kind}`, st.selected === n.id && 'selected', issues.length && 'has-issue'].filter(Boolean).join(' '), tabindex: '0', role: 'button',
      'aria-label': `${n.kind === 'step' ? 'Step' : ''} ${title}: ${summary}${issues.length ? `. ${issues.length} problem(s)` : ''}`, 'data-id': n.id, 'data-status': status || null,
      style: { left: n.x + 'px', top: n.y + 'px', width: NODE_W + 'px' } },
      n.kind !== 'trigger' ? h('span', { class: 'port in', 'aria-hidden': 'true' }) : null,
      h('div', { class: 'node-head' }, h('span', { class: 'node-ico' }, icon(ic)), h('span', { class: 'node-title ellipsis' }, title), h('span', { class: 'spacer' }),
        status ? h('span', { class: 'node-status' }, StatusBadge(status)) : issues.length ? h('span', { class: 'err-fg', title: issues.map(i => i.message).join('\n') }, icon('alertCircle', { size: 14, label: 'has problems' })) : null),
      h('div', { class: 'node-kind' }, kindLabel),
      h('div', { class: 'node-sum mono ellipsis', title: summary }, summary || '—'),
      n.kind === 'step' ? h('div', { class: 'node-badges' },
        n.data.when?.path ? h('span', { class: 'nb branch', title: 'Conditional branch: skipped unless the condition holds' }, icon('split', { size: 11 }), 'if ', n.data.when.path) : null,
        n.data.retry?.max_attempts > 1 ? h('span', { class: 'nb' }, icon('retry', { size: 11 }), `×${n.data.retry.max_attempts}`) : null,
        n.data.timeout_secs ? h('span', { class: 'nb' }, icon('timer', { size: 11 }), `${n.data.timeout_secs}s`) : null,
        n.data.continue_on_error ? h('span', { class: 'nb' }, 'continue on error') : null,
        n.data.idempotent ? h('span', { class: 'nb', title: 'Safe to resume after a crash' }, 'idempotent') : null) : null,
      h('span', { class: 'port out', 'aria-hidden': 'true', title: 'Drag to connect' }));
    // Drag node.
    el.addEventListener('pointerdown', (e) => {
      if (/** @type {HTMLElement} */ (e.target).classList.contains('port')) return;
      e.stopPropagation(); select(n.id, false);
      const start = { x: e.clientX, y: e.clientY, nx: n.x, ny: n.y }; let moved = false;
      el.setPointerCapture(e.pointerId);
      const move = (/** @type {PointerEvent} */ ev) => {
        const dx = (ev.clientX - start.x) / st.view.z, dy = (ev.clientY - start.y) / st.view.z;
        if (!moved && Math.abs(dx) + Math.abs(dy) < 3) return;
        moved = true; n.x = Math.round((start.nx + dx) / 8) * 8; n.y = Math.round((start.ny + dy) / 8) * 8;
        el.style.left = n.x + 'px'; el.style.top = n.y + 'px'; drawEdges();
      };
      const up = () => { el.removeEventListener('pointermove', move); el.removeEventListener('pointerup', up); if (moved) markDirty(); };
      el.addEventListener('pointermove', move); el.addEventListener('pointerup', up);
    });
    // Drag from output port to connect.
    el.querySelector('.port.out')?.addEventListener('pointerdown', (/** @type {any} */ e) => {
      e.stopPropagation(); e.preventDefault();
      const temp = s('path', { class: 'edge temp' }); edgesSvg.append(temp);
      const from = { x: n.x + NODE_W, y: n.y + NODE_H / 2 };
      const move = (/** @type {PointerEvent} */ ev) => { const p = toWorld(ev.clientX, ev.clientY); temp.setAttribute('d', curve(from, p)); document.querySelectorAll('.node.drop-target').forEach(x => x.classList.remove('drop-target')); /** @type {HTMLElement|null} */ (document.elementFromPoint(ev.clientX, ev.clientY))?.closest('.node')?.classList.add('drop-target'); };
      const up = (/** @type {PointerEvent} */ ev) => {
        window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up); temp.remove();
        document.querySelectorAll('.node.drop-target').forEach(x => x.classList.remove('drop-target'));
        const target = /** @type {HTMLElement|null} */ (document.elementFromPoint(ev.clientX, ev.clientY))?.closest('.node');
        if (target && target.getAttribute('data-id') !== n.id) link(n.id, /** @type {string} */ (target.getAttribute('data-id')));
      };
      window.addEventListener('pointermove', move); window.addEventListener('pointerup', up);
    });
    el.addEventListener('keydown', (e) => {
      const step = e.shiftKey ? 32 : 8;
      const d = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] }[e.key];
      if (d) { e.preventDefault(); n.x += d[0]; n.y += d[1]; el.style.left = n.x + 'px'; el.style.top = n.y + 'px'; drawEdges(); markDirty(); return; }
      if ((e.key === 'Delete' || e.key === 'Backspace') && n.kind !== 'trigger') { e.preventDefault(); removeSelected(); }
      if (e.key === 'Enter') { e.preventDefault(); select(n.id); /** @type {HTMLElement|null} */ (inspector.querySelector('input, button, textarea'))?.focus(); }
    });
    el.addEventListener('focus', () => { if (st.selected !== n.id) select(n.id, false); });
    return el;
  }

  /** @param {{x:number,y:number}} a @param {{x:number,y:number}} b */
  const curve = (a, b) => { const dx = Math.max(40, Math.abs(b.x - a.x) / 2); return `M${a.x},${a.y} C${a.x + dx},${a.y} ${b.x - dx},${b.y} ${b.x},${b.y}`; };

  function drawEdges() {
    replace(edgesSvg, s('defs', null, s('marker', { id: 'arrow', viewBox: '0 0 10 10', refX: 9, refY: 5, markerWidth: 7, markerHeight: 7, orient: 'auto-start-reverse' }, s('path', { d: 'M0,0 L10,5 L0,10 z', fill: 'var(--fg-subtle)' }))));
    const byId = new Map(st.graph.nodes.map(n => [n.id, n]));
    for (const e of st.graph.edges) {
      const a = byId.get(e.from), b = byId.get(e.to); if (!a || !b) continue;
      const p1 = { x: a.x + NODE_W, y: a.y + NODE_H / 2 }, p2 = { x: b.x - 2, y: b.y + NODE_H / 2 };
      const path = s('path', { class: 'edge', d: curve(p1, p2), 'marker-end': 'url(#arrow)' });
      const hit = s('path', { class: 'edge-hit', d: curve(p1, p2) });
      hit.addEventListener('click', async () => {
        if (await confirm({ title: 'Remove connection?', message: `Disconnect “${label(a)}” → “${label(b)}”. Downstream nodes stay on the canvas until reconnected.`, confirmLabel: 'Disconnect' })) {
          st.graph = { ...st.graph, edges: st.graph.edges.filter(x => !(x.from === e.from && x.to === e.to)) }; markDirty(); drawCanvas();
        }
      });
      edgesSvg.append(path, hit);
      // Conditional branch: a step with `when` is skipped when false → draw the skip path around it.
      if (b.kind === 'step' && b.data.when?.path) {
        const next = byId.get(st.graph.edges.find(x => x.from === b.id)?.to || '');
        // Skip path goes to the following step, or past the node to the end of the workflow.
        const q1 = { x: a.x + NODE_W, y: a.y + NODE_H / 2 + 8 };
        const q2 = next ? { x: next.x - 2, y: next.y + NODE_H / 2 + 8 } : { x: b.x + NODE_W + 56, y: b.y + NODE_H / 2 + 8 };
        // Route below the rendered node height (badges make nodes taller than NODE_H).
        const tallest = Math.max(...[a, b, next].filter(Boolean).map(n => (nodeEls.get(/** @type {any} */ (n).id)?.offsetHeight || NODE_H) + /** @type {any} */ (n).y));
        const lowY = tallest + 40;
        edgesSvg.append(s('path', { class: 'edge skip', d: `M${q1.x},${q1.y} C${q1.x + 50},${lowY} ${q2.x - 50},${lowY} ${q2.x},${q2.y}`, 'marker-end': next ? 'url(#arrow)' : null }),
          s('text', { class: 'edge-label', x: (q1.x + q2.x) / 2, y: lowY - 10, 'text-anchor': 'middle' }, `else: skip “${b.data.name}”`));
        if (!next) edgesSvg.append(s('circle', { cx: q2.x, cy: q2.y, r: 5, class: 'edge-end' }), s('text', { class: 'edge-label', x: q2.x + 10, y: q2.y + 4 }, 'end'));
      }
    }
  }
  const label = (/** @type {any} */ n) => (n.kind === 'step' ? n.data.name : n.kind === 'trigger' ? 'Trigger' : 'Conditions');

  function drawCanvas() {
    for (const el of nodeEls.values()) el.remove(); nodeEls.clear();
    for (const n of st.graph.nodes) { const el = nodeEl(n); nodeEls.set(n.id, el); world.append(el); }
    drawEdges(); applyView();
    if (!st.graph.nodes.some(n => n.kind === 'step')) world.append(h('div', { class: 'canvas-hint', style: { left: (st.graph.nodes[0]?.x || 40) + NODE_W + 80 + 'px', top: (st.graph.nodes[0]?.y || 80) + 'px' } }, icon('plus'), 'Drag a step from the library, or click one to append it.'));
    else world.querySelector('.canvas-hint')?.remove();
  }

  /** @param {string} from @param {string} to */
  function link(from, to) {
    const r = connect(st.graph, from, to);
    if (r.error) { toast({ title: 'Cannot connect', message: r.error, kind: 'warn' }); return; }
    st.graph = r.graph; markDirty(); drawCanvas(); select(from, false);
  }

  function removeSelected() {
    const n = st.graph.nodes.find(x => x.id === st.selected); if (!n || n.kind === 'trigger') return;
    const before = structuredClone(st.graph);
    st.graph = removeNode(st.graph, n.id); st.selected = null; markDirty(); drawCanvas(); drawInspector();
    toast({ title: `Removed ${label(n)}`, message: 'Neighbouring steps were reconnected.', timeout: 6000,
      action: { label: 'Undo', onClick: () => { st.graph = before; markDirty(); drawCanvas(); select(n.id); } } });
  }

  // Pan / zoom / drop.
  canvas.addEventListener('pointerdown', (e) => {
    if (/** @type {HTMLElement} */ (e.target).closest('.node, .edge-hit')) return;
    select(null);
    const start = { x: e.clientX, y: e.clientY, vx: st.view.x, vy: st.view.y };
    canvas.setPointerCapture(e.pointerId); canvas.classList.add('panning');
    const move = (/** @type {PointerEvent} */ ev) => { st.view.x = start.vx + ev.clientX - start.x; st.view.y = start.vy + ev.clientY - start.y; applyView(); };
    const up = () => { canvas.removeEventListener('pointermove', move); canvas.removeEventListener('pointerup', up); canvas.classList.remove('panning'); };
    canvas.addEventListener('pointermove', move); canvas.addEventListener('pointerup', up);
  });
  canvas.addEventListener('wheel', (e) => {
    e.preventDefault();
    if (e.ctrlKey || e.metaKey) { const r = canvas.getBoundingClientRect(); zoomBy(e.deltaY < 0 ? 1.1 : 1 / 1.1, e.clientX - r.left, e.clientY - r.top); }
    else { st.view.x -= e.deltaX; st.view.y -= e.deltaY; applyView(); }
  }, { passive: false });
  canvas.addEventListener('dragover', (e) => { if (e.dataTransfer?.types.includes('text/x-forge-node')) { e.preventDefault(); canvas.classList.add('drop'); } });
  canvas.addEventListener('dragleave', () => canvas.classList.remove('drop'));
  canvas.addEventListener('drop', (e) => {
    canvas.classList.remove('drop');
    const type = e.dataTransfer?.getData('text/x-forge-node'); if (!type) return;
    e.preventDefault(); const p = toWorld(e.clientX, e.clientY);
    addNode(type, { x: Math.round((p.x - NODE_W / 2) / 8) * 8, y: Math.round((p.y - NODE_H / 2) / 8) * 8 });
  });

  /** @param {string|null} id @param {boolean} [focus] */
  function select(id, focus = true) {
    st.selected = id;
    for (const [nid, el] of nodeEls) el.classList.toggle('selected', nid === id);
    drawInspector();
    if (focus && id) nodeEls.get(id)?.focus({ preventScroll: true });
  }

  // ---------------------------------------------------------------- inspector
  /** Update the selected node's data in place, then redraw just that node + edges. @param {(d: any) => void} mut */
  function updateNode(mut) {
    const n = st.graph.nodes.find(x => x.id === st.selected); if (!n) return;
    mut(n.data);
    if (n.kind === 'step' && n.id.startsWith('step:') && n.data.name) { /* keep id stable while editing */ }
    const old = nodeEls.get(n.id); const el = nodeEl(n); old?.replaceWith(el); nodeEls.set(n.id, el); el.classList.add('selected');
    drawEdges(); markDirty();
  }

  function drawInspector() {
    const n = st.graph.nodes.find(x => x.id === st.selected);
    const issues = n ? issuesFor(n.id) : st.issues.filter(i => !i.node);
    const head = (/** @type {string} */ t, /** @type {string} */ sub, /** @type {any[]} */ actions = []) => h('div', { class: 'insp-head' }, h('div', { class: 'grow col', style: { gap: 0 } }, h('h2', null, t), h('span', { class: 'subtle xs' }, sub)), ...actions);
    const problems = issues.length ? h('div', { class: 'insp-issues', role: 'alert' }, issues.map(i => h('div', { class: 'error' }, icon('alertCircle', { size: 12 }), i.message))) : null;
    if (!n) {
      replace(inspector, head('Workflow', st.id ? `Saved · id ${st.id.slice(0, 8)}` : 'Not saved yet'), problems, h('div', { class: 'insp-body' },
        Input({ label: 'Name', value: st.meta.name, onInput: (v) => { st.meta.name = v; markDirty(); setHeader(); } }),
        field('Description', h('textarea', { class: 'input', rows: 2, style: { fontFamily: 'var(--font-sans)', fontSize: 'var(--text-sm)' }, oninput: (/** @type {any} */ e) => { st.meta.description = e.target.value; markDirty(); } }, st.meta.description)),
        h('div', { class: 'form-grid', style: { gridTemplateColumns: '1fr 1fr' } },
          Input({ label: 'Max concurrent runs', type: 'number', value: st.meta.concurrency.max, onChange: (v) => { st.meta.concurrency.max = Math.max(1, Math.min(16, Number(v) || 1)); markDirty(); } }),
          field('When busy', Select({ label: 'When busy', value: st.meta.concurrency.on_busy, options: [{ value: 'skip', label: 'Skip new trigger' }, { value: 'queue', label: 'Queue it' }], onChange: (v) => { st.meta.concurrency.on_busy = v; markDirty(); } }))),
        Input({ label: 'Whole-run timeout (seconds)', type: 'number', value: st.meta.timeout_secs ?? '', placeholder: 'No limit', onChange: (v) => { st.meta.timeout_secs = v ? Number(v) : null; markDirty(); } }),
        field('After a crash or shutdown', Select({ label: 'After a crash or shutdown', value: st.meta.on_interrupt, options: [{ value: 'fail', label: 'Mark interrupted, wait for me' }, { value: 'resume', label: 'Resume automatically (idempotent steps only)' }], onChange: (v) => { st.meta.on_interrupt = v; markDirty(); } }),
          'Resumption continues from the last checkpoint; a step not marked idempotent is never replayed automatically.'),
        h('div', { class: 'subtle xs' }, 'Select a node to edit it. ', Kbd('mod+s'), ' saves.')));
      return;
    }
    const nextSel = () => {
      const opts = st.graph.nodes.filter(x => x.id !== n.id && x.kind !== 'trigger');
      const cur = st.graph.edges.find(e => e.from === n.id)?.to || '';
      return field('Next step', Select({ label: 'Next step', value: cur, options: [{ value: '', label: '— end of workflow —' }, ...opts.map(o => ({ value: o.id, label: label(o) }))],
        onChange: (v) => { if (!v) { st.graph = { ...st.graph, edges: st.graph.edges.filter(e => e.from !== n.id) }; markDirty(); drawCanvas(); } else link(n.id, v); } }), 'Keyboard alternative to dragging a connection.');
    };
    if (n.kind === 'trigger') {
      const t = n.data;
      replace(inspector, head('Trigger', 'What starts this workflow'), problems, h('div', { class: 'insp-body' },
        field('Type', Select({ label: 'Trigger type', value: t.type, options: [{ value: 'manual', label: 'Manual' }, { value: 'event', label: 'On event' }, { value: 'interval', label: 'Every N seconds' }, { value: 'cron', label: 'Cron schedule' }],
          onChange: (v) => { updateNode(d => { for (const k of Object.keys(d)) delete d[k]; Object.assign(d, v === 'event' ? { type: v, pattern: 'task.finished' } : v === 'interval' ? { type: v, every_secs: 300 } : v === 'cron' ? { type: v, expr: '0 * * * *' } : { type: v }); }); drawInspector(); } })),
        t.type === 'event' ? [Input({ label: 'Event pattern', value: t.pattern, mono: true, attrs: { list: 'ev-kinds' }, hint: '“*” matches one segment, “**” the rest — e.g. project.*, plugin.my-plugin.**', onInput: (v) => updateNode(d => { d.pattern = v; }) }),
          h('datalist', { id: 'ev-kinds' }, EVENT_KINDS.map(k => h('option', { value: k })))] : null,
        t.type === 'interval' ? Input({ label: 'Interval (seconds, ≥ 5)', type: 'number', value: t.every_secs, onInput: (v) => updateNode(d => { d.every_secs = Number(v); }) }) : null,
        t.type === 'cron' ? Input({ label: 'Cron expression', value: t.expr, mono: true, hint: 'minute hour day month weekday — local time. “0 2 * * *” = 02:00 daily.', onInput: (v) => updateNode(d => { d.expr = v; }) }) : null,
        t.type === 'manual' ? h('p', { class: 'subtle sm' }, 'Runs when you press Run, from the palette, or via the API.') : null,
        nextSel(),
        h('p', { class: 'subtle xs' }, 'Loop protection: a workflow never re-triggers from events it caused, chains stop at the configured depth, and automatic triggers are rate-limited.')));
      return;
    }
    if (n.kind === 'conditions') {
      replace(inspector, head('Conditions', 'All rules must match the triggering event', [IconButton({ icon: 'trash', label: 'Remove conditions', size: 'sm', variant: 'danger', onClick: removeSelected })]), problems,
        h('div', { class: 'insp-body' }, conditionList(n.data, () => updateNode(() => {}), () => { drawInspector(); }), nextSel()));
      return;
    }
    const d = n.data; const a = d.action;
    const projects = visibleProjects();
    const allowed = cfg()?.exec?.allowed_programs || [];
    const dl = nextId('dl'); const dlp = nextId('dlp');
    /** @type {any[]} */ let fields = [];
    if (a.type === 'exec') fields = [
      Input({ label: 'Program', value: a.program, mono: true, attrs: { list: dlp }, hint: 'A single allowlisted executable (no shell). Cannot be templated.', onInput: (v) => updateNode(x => { x.action.program = v.trim(); }) }),
      h('datalist', { id: dlp }, allowed.map((/** @type {string} */ p) => h('option', { value: p }))),
      field('Arguments (one per line)', h('textarea', { class: 'input', rows: 3, spellcheck: 'false', oninput: (/** @type {any} */ e) => updateNode(x => { x.action.args = e.target.value.split('\n').filter((/** @type {string} */ l) => l.length); }) }, (a.args || []).join('\n')), 'Each line is one argument, passed literally. Templates like {{steps.fetch.output}} are substituted inside the argument.'),
      Input({ label: 'Working directory', value: a.cwd, mono: true, attrs: { list: dl }, hint: 'Must be inside a workspace or project.', onInput: (v) => updateNode(x => { x.action.cwd = v; }) }),
      h('datalist', { id: dl }, projects.map(p => h('option', { value: p.path }, p.name)))];
    else if (a.type === 'project_task') {
      const p = projects.find(x => x.id === a.project_id);
      fields = [field('Project', Select({ label: 'Project', value: String(a.project_id ?? ''), options: [{ value: '', label: 'Choose…' }, ...projects.map(x => ({ value: String(x.id), label: x.name, hint: shortPath(x.path) }))], onChange: (v) => { updateNode(x => { x.action.project_id = v ? Number(v) : null; x.action.task_id = ''; }); drawInspector(); } })),
        field('Task', Select({ label: 'Task', value: a.task_id || '', options: [{ value: '', label: p ? 'Choose…' : 'Choose a project first' }, ...(p?.tasks || []).map((/** @type {any} */ t) => ({ value: t.id, label: t.label }))], onChange: (v) => updateNode(x => { x.action.task_id = v; }) }))];
    } else if (a.type === 'notify') fields = [
      Input({ label: 'Title', value: a.title, onInput: (v) => updateNode(x => { x.action.title = v; }) }),
      Input({ label: 'Message', value: a.message, onInput: (v) => updateNode(x => { x.action.message = v; }), hint: 'Templates: {{event.payload.x}}, {{steps.NAME.output}}, {{run.id}}' }),
      field('Level', Select({ label: 'Level', value: a.level || 'info', options: [{ value: 'info', label: 'Info' }, { value: 'warning', label: 'Warning' }, { value: 'error', label: 'Error' }], onChange: (v) => updateNode(x => { x.action.level = v; }) }))];
    else if (a.type === 'emit') fields = [Input({ label: 'Event kind', value: a.kind, mono: true, hint: 'Other workflows can trigger on it. Loop-safe.', onInput: (v) => updateNode(x => { x.action.kind = v; }) }), jsonField('Payload (JSON)', a.payload, (v) => updateNode(x => { x.action.payload = v; }))];
    else if (a.type === 'delay') fields = [Input({ label: 'Delay (ms)', type: 'number', value: a.ms, onInput: (v) => updateNode(x => { x.action.ms = Number(v); }) })];
    else if (a.type === 'plugin') {
      const ps = (res('plugins').data || []);
      const pl = ps.find((/** @type {any} */ x) => x.name === a.plugin);
      fields = [field('Plugin', Select({ label: 'Plugin', value: a.plugin || '', options: [{ value: '', label: ps.length ? 'Choose…' : 'No plugins installed' }, ...ps.map((/** @type {any} */ x) => ({ value: x.name, label: x.name, hint: x.running ? 'running' : x.status }))], onChange: (v) => { updateNode(x => { x.action.plugin = v; x.action.command = ''; }); drawInspector(); } })),
        field('Command', Select({ label: 'Command', value: a.command || '', options: [{ value: '', label: 'Choose…' }, ...(pl?.manifest.commands || []).map((/** @type {any} */ c) => ({ value: c.id, label: c.title }))], onChange: (v) => updateNode(x => { x.action.command = v; }) })),
        jsonField('Params (JSON)', a.params, (v) => updateNode(x => { x.action.params = v; }))];
    } else if (a.type === 'fail') fields = [Input({ label: 'Error message', value: a.message, onInput: (v) => updateNode(x => { x.action.message = v; }) })];
    else if (a.type === 'scan') fields = [h('p', { class: 'subtle sm' }, 'Rescans every workspace root. Only one scan runs at a time.')];
    const when = d.when;
    replace(inspector, head(d.name, /** @type {any} */ (ACTIONS)[a.type]?.label || a.type, [IconButton({ icon: 'trash', label: `Delete step ${d.name}`, size: 'sm', variant: 'danger', onClick: removeSelected })]), problems,
      h('div', { class: 'insp-body' },
        Input({ label: 'Step name', value: d.name, mono: true, hint: 'Letters, digits, _ and -. Referenced as {{steps.NAME.output}}.', onInput: (v) => updateNode(x => { x.name = v.trim(); }) }),
        field('Action', Select({ label: 'Action', value: a.type, options: Object.entries(ACTIONS).map(([k, v]) => ({ value: k, label: v.label })), onChange: (v) => { const fresh = newStep(v, []).action; updateNode(x => { x.action = fresh; }); drawInspector(); } })),
        fields,
        h('div', { class: 'insp-section' }, h('div', { class: 'row' }, icon('split', { size: 14 }), h('span', { class: 'grow', style: { fontWeight: 500 } }, 'Conditional branch'),
          Switch({ label: 'Enable conditional branch', hideLabel: true, checked: !!when, onChange: (v) => { updateNode(x => { x.when = v ? { path: 'steps.previous.ok', op: 'eq', value: false } : null; }); drawInspector(); } })),
          when ? [h('p', { class: 'subtle xs' }, 'Runs only when this holds; otherwise the step is skipped and the workflow continues.'), conditionRow(when, () => updateNode(() => {}), null)] : h('p', { class: 'subtle xs' }, 'Always runs.')),
        h('div', { class: 'insp-section' }, h('div', { style: { fontWeight: 500 } }, 'Reliability'),
          h('div', { class: 'form-grid', style: { gridTemplateColumns: '1fr 1fr' } },
            Input({ label: 'Attempts', type: 'number', value: d.retry.max_attempts, onInput: (v) => updateNode(x => { x.retry.max_attempts = Number(v); }) }),
            Input({ label: 'Backoff (ms)', type: 'number', value: d.retry.backoff_ms, onInput: (v) => updateNode(x => { x.retry.backoff_ms = Number(v); }) }),
            Input({ label: 'Backoff multiplier', type: 'number', value: d.retry.multiplier, attrs: { step: '0.5' }, onInput: (v) => updateNode(x => { x.retry.multiplier = Number(v); }) }),
            Input({ label: 'Timeout (s)', type: 'number', value: d.timeout_secs ?? '', placeholder: 'None', onInput: (v) => updateNode(x => { x.timeout_secs = v ? Number(v) : null; }) })),
          Switch({ label: 'Continue on error', hint: 'A failure does not stop the run; later steps can branch on steps.NAME.ok', checked: d.continue_on_error, onChange: (v) => updateNode(x => { x.continue_on_error = v; }) }),
          Switch({ label: 'Idempotent', hint: 'Safe to replay after a crash (enables automatic resume)', checked: d.idempotent, onChange: (v) => updateNode(x => { x.idempotent = v; }) })),
        nextSel()));
  }

  /** @param {string} lbl @param {Node} control @param {string} [hint] */
  function field(lbl, control, hint) { return h('div', { class: 'field' }, h('span', { class: 'field-label' }, lbl), control, hint ? h('span', { class: 'hint' }, hint) : null); }
  /** @param {string} lbl @param {any} value @param {(v: any) => void} apply */
  function jsonField(lbl, value, apply) {
    const err = h('div');
    const ta = h('textarea', { class: 'input', rows: 4, spellcheck: 'false' }, JSON.stringify(value ?? {}, null, 2));
    ta.addEventListener('input', () => { try { const v = JSON.parse(ta.value || '{}'); ta.removeAttribute('aria-invalid'); replace(err); apply(v); } catch (e) { ta.setAttribute('aria-invalid', 'true'); replace(err, h('div', { class: 'error' }, icon('alertCircle', { size: 12 }), 'Invalid JSON — not applied')); } });
    return h('div', { class: 'field' }, h('span', { class: 'field-label' }, lbl), ta, err);
  }
  /** @param {any} c @param {() => void} changed @param {(() => void) | null} remove */
  function conditionRow(c, changed, remove) {
    const parseVal = (/** @type {string} */ v) => { try { return JSON.parse(v); } catch { return v; } };
    return h('div', { class: 'cond-row' },
      h('input', { class: 'input mono', value: c.path, 'aria-label': 'Field path', placeholder: 'event.payload.status', oninput: (/** @type {any} */ e) => { c.path = e.target.value; changed(); } }),
      Select({ label: 'Operator', value: c.op, options: OPS.map(([v, l]) => ({ value: v, label: l })), onChange: (v) => { c.op = v; changed(); } }),
      ['exists', 'not_exists'].includes(c.op) ? h('span') : h('input', { class: 'input mono', value: typeof c.value === 'string' ? c.value : JSON.stringify(c.value ?? ''), 'aria-label': 'Value (JSON or text)', placeholder: 'value', oninput: (/** @type {any} */ e) => { c.value = parseVal(e.target.value); changed(); } }),
      remove ? IconButton({ icon: 'x', label: 'Remove rule', size: 'sm', onClick: remove }) : null);
  }
  /** @param {any[]} list @param {() => void} changed @param {() => void} redraw */
  function conditionList(list, changed, redraw) {
    return h('div', { class: 'col gap-3' }, list.map((c, i) => conditionRow(c, changed, () => { list.splice(i, 1); changed(); redraw(); })),
      Button({ label: 'Add rule', icon: 'plus', size: 'sm', onClick: () => { list.push({ path: '', op: 'eq', value: '' }); changed(); redraw(); } }),
      h('p', { class: 'subtle xs' }, 'Paths read the triggering event: event.kind, event.payload.status, event.depth …'));
  }

  // ---------------------------------------------------------------- validation / save / run
  let vt = 0;
  const validateSoon = () => { clearTimeout(vt); vt = window.setTimeout(validate, 250); };
  function validate() {
    st.issues = graphToDef(st.graph, st.meta).issues;
    for (const [id, el] of nodeEls) el.classList.toggle('has-issue', st.issues.some(i => i.node === id));
    if (st.tab === 'issues') drawBottom();
    return st.issues;
  }
  async function save() {
    const { def, issues } = graphToDef(st.graph, st.meta);
    st.issues = issues; drawCanvas(); st.tab = 'issues'; drawBottom(); drawInspector();
    if (issues.length) { toast({ title: `Fix ${issues.length} problem${issues.length === 1 ? '' : 's'} before saving`, message: issues[0].message, kind: 'warn' }); if (issues[0].node) select(issues[0].node); throw new Error('invalid'); }
    try {
      const w = /** @type {any} */ (st.id ? await put(`/workflows/${st.id}`, def) : await post('/workflows', def));
      const wasNew = !st.id;
      st.id = w.id; st.dirty = false; dirtyBadge.textContent = `Saved · v${w.version}`; local.set(draftKey, null);
      if (wasNew) { replacePath(`automations/${w.id}`); }
      toast({ title: 'Workflow saved', message: `${w.name} · v${w.version}`, kind: 'ok' });
      refresh('workflows'); setHeader(); drawInspector();
      return w;
    } catch (e) {
      if (/** @type {Error} */ (e).message !== 'invalid') { st.issues = [{ message: `Server rejected the workflow: ${/** @type {Error} */ (e).message}` }]; drawBottom(); toast({ title: 'Save failed', message: /** @type {Error} */ (e).message, kind: 'err' }); }
      throw e;
    }
  }
  async function runNow() {
    if (st.dirty || !st.id) await save();
    const r = /** @type {any} */ (await act('Run', () => post(`/workflows/${st.id}/run`, { params: {} })));
    toast({ title: 'Run started', message: 'Step status is shown on the canvas.', kind: 'ok', action: { label: 'Open run', onClick: () => go(`automations/run/${r.run_id}`) } });
    watchRun(r.run_id);
  }
  /** @param {string} id */
  async function watchRun(id) {
    for (let i = 0; i < 1200; i++) {
      try { st.run = await api(`/runs/${id}`); } catch { break; }
      drawCanvas(); if (st.tab === 'runs') drawBottom();
      if (!['queued', 'running'].includes(st.run.status)) { refresh('runs'); refresh('workflows'); break; }
      await new Promise(r => setTimeout(r, 600));
      if (!canvas.isConnected) break;
    }
  }

  // ---------------------------------------------------------------- bottom panel
  function drawBottom() {
    const tabs = Tabs({ label: 'Studio panels', value: st.tab, onChange: (t) => { st.tab = t; drawBottom(); }, tabs: [{ id: 'issues', label: 'Validation', count: st.issues.length }, { id: 'runs', label: 'Executions' }, { id: 'json', label: 'Definition (JSON)' }] });
    let body;
    if (st.tab === 'issues') body = st.issues.length
      ? h('div', { class: 'list' }, st.issues.map(i => h('button', { type: 'button', class: 'list-row', onclick: () => i.node && select(i.node) }, h('span', { class: 'err-fg' }, icon('alertCircle', { label: 'problem' })),
        h('span', { class: 'primary grow', style: { whiteSpace: 'normal' } }, i.message), i.node ? h('span', { class: 'secondary' }, label(st.graph.nodes.find(n => n.id === i.node) || { kind: 'trigger' })) : null)))
      : h('div', { class: 'row ok-fg', style: { padding: '14px 16px' } }, icon('checkCircle'), h('span', { style: { color: 'var(--fg-muted)' } }, 'No problems found — this workflow is ready to save.'));
    else if (st.tab === 'runs') body = runsPanel();
    else {
      const ta = h('textarea', { class: 'input', rows: 14, spellcheck: 'false', 'aria-label': 'Workflow definition JSON' }, JSON.stringify(graphToDef(st.graph, st.meta).def, null, 2));
      body = h('div', { class: 'col gap-2', style: { padding: '12px 16px' } }, ta, h('div', { class: 'row' },
        Button({ label: 'Apply JSON to canvas', icon: 'code', size: 'sm', onClick: () => {
          const d = JSON.parse(ta.value);
          st.meta = { name: d.name || '', description: d.description || '', concurrency: d.concurrency || { max: 1, on_busy: 'skip' }, timeout_secs: d.timeout_secs ?? null, on_interrupt: d.on_interrupt || 'fail' };
          st.graph = defToGraph(d); markDirty(); drawAll(); toast({ title: 'Applied', kind: 'ok' });
        } }), h('span', { class: 'subtle xs' }, 'Exactly what the engine receives (validated again by the server on save).')));
    }
    replace(bottom, h('div', { style: { padding: '0 16px' } }, tabs), h('div', { class: 'studio-bottom-body' }, body));
  }
  function runsPanel() {
    if (!st.id) return EmptyState({ compact: true, icon: 'clock', title: 'Save the workflow to run it' });
    const box = h('div', null, Skeleton({ lines: 3 }));
    api(`/runs?workflow_id=${encodeURIComponent(st.id)}&limit=20`).then((/** @type {any} */ runs) => {
      replace(box, runs.length ? h('div', { class: 'list' }, runs.map((/** @type {any} */ r) => h('div', { class: 'list-row' }, StatusBadge(r.status),
        h('span', { class: 'primary grow ellipsis' }, `${r.trigger.type}${r.trigger.kind ? ' · ' + r.trigger.kind : ''} · step ${Math.min(r.current_step, r.total_steps)}/${r.total_steps}`, r.error ? h('span', { class: 'err-fg xs' }, ` — ${r.error}`) : null),
        h('span', { class: 'secondary' }, r.started_at ? duration((r.finished_at || Date.now()) - r.started_at) : '', ' · ', ago(r.created_at)),
        Button({ label: 'Show on canvas', size: 'sm', variant: 'ghost', onClick: async () => { st.run = await api(`/runs/${r.id}`); drawCanvas(); } }),
        ['failed', 'interrupted'].includes(r.status) ? Button({ label: 'Resume', icon: 'retry', size: 'sm', onClick: async () => { const n = /** @type {any} */ (await act('Resume', () => post(`/runs/${r.id}/resume`))); watchRun(n.run_id); drawBottom(); } }) : null,
        Button({ label: 'Details', size: 'sm', icon: 'chevronRight', onClick: () => go(`automations/run/${r.id}`) }))))
        : EmptyState({ compact: true, icon: 'clock', title: 'No executions yet', message: 'Press Run to execute this workflow once.' }));
    }).catch(e => replace(box, ErrorState(e, drawBottom)));
    return box;
  }

  // ---------------------------------------------------------------- keyboard + lifecycle
  const onKey = (/** @type {KeyboardEvent} */ e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') { e.preventDefault(); save().catch(() => {}); }
  };
  document.addEventListener('keydown', onKey);
  ctx.onCleanup(() => document.removeEventListener('keydown', onKey));
  const unload = (/** @type {BeforeUnloadEvent} */ e) => { if (st.dirty) { e.preventDefault(); } };
  window.addEventListener('beforeunload', unload);
  ctx.onCleanup(() => { window.removeEventListener('beforeunload', unload); if (st.dirty) toast({ title: 'Unsaved workflow kept as a draft', message: 'Open it again to restore your changes.', kind: 'info' }); });

  function drawAll() { setHeader(); drawCanvas(); drawInspector(); drawBottom(); }
  drawAll(); validate();
  if (st.dirty) dirtyBadge.textContent = 'Unsaved changes';
  requestAnimationFrame(() => fit());
  if (wf?.last_run) api(`/runs/${wf.last_run.id}`).then((r) => { st.run = r; drawCanvas(); }).catch(() => {});
}
