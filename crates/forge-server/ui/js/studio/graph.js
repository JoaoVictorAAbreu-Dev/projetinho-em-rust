// @ts-check
/**
 * Automation Studio graph model ⇄ engine WorkflowDef. Pure functions (unit-tested).
 *
 * Engine semantics this model encodes honestly:
 *  - one trigger; optional workflow-level conditions (AND) evaluated before any step;
 *  - steps run sequentially; a step's `when` condition makes it a *conditional branch*:
 *    when false the step is skipped and execution continues with the next step;
 *  - `continue_on_error` makes a failing step fall through instead of stopping the run.
 * The canvas therefore allows exactly one outgoing and one incoming edge per node; it does
 * not pretend the engine can run parallel or arbitrary DAG branches.
 */

export const NODE_W = 232;
export const NODE_H = 72;
const GAP_X = 72;

/** @typedef {'trigger'|'conditions'|'step'} NodeKind */
/** @typedef {{ id: string, kind: NodeKind, x: number, y: number, data: any }} GNode */
/** @typedef {{ from: string, to: string }} GEdge */
/** @typedef {{ nodes: GNode[], edges: GEdge[] }} Graph */
/** @typedef {{ node?: string, field?: string, message: string }} Issue */

export const ACTIONS = {
  exec: { label: 'Run command', icon: 'terminal', fields: ['program', 'args', 'cwd'] },
  project_task: { label: 'Project task', icon: 'projects', fields: ['project_id', 'task_id'] },
  notify: { label: 'Notify', icon: 'bell', fields: ['title', 'message', 'level'] },
  emit: { label: 'Emit event', icon: 'zap', fields: ['kind', 'payload'] },
  delay: { label: 'Delay', icon: 'timer', fields: ['ms'] },
  plugin: { label: 'Plugin command', icon: 'plugin', fields: ['plugin', 'command', 'params'] },
  scan: { label: 'Scan workspace', icon: 'refresh', fields: [] },
  fail: { label: 'Fail run', icon: 'xCircle', fields: ['message'] },
};

let seq = 0;
export const newId = (/** @type {string} */ p = 'n') => `${p}${Date.now().toString(36)}${(++seq).toString(36)}`;

/** Default data for a new step of the given action type. @param {string} type @param {string[]} taken */
export function newStep(type, taken) {
  let base = type.replace(/[^a-z0-9]+/gi, '_'), name = base, i = 2;
  while (taken.includes(name)) name = `${base}_${i++}`;
  /** @type {Record<string, any>} */
  const action = { type };
  if (type === 'exec') Object.assign(action, { program: '', args: [], cwd: '' });
  if (type === 'project_task') Object.assign(action, { project_id: null, task_id: '' });
  if (type === 'notify') Object.assign(action, { title: '', message: '', level: 'info' });
  if (type === 'emit') Object.assign(action, { kind: '', payload: {} });
  if (type === 'delay') Object.assign(action, { ms: 1000 });
  if (type === 'plugin') Object.assign(action, { plugin: '', command: '', params: {} });
  if (type === 'fail') Object.assign(action, { message: '' });
  return { name, action, retry: { max_attempts: 1, backoff_ms: 500, multiplier: 2, max_backoff_ms: 30000 }, timeout_secs: null, continue_on_error: false, idempotent: false, when: null };
}

/** Lay nodes out left-to-right following the chain. @param {Graph} g @returns {Graph} */
export function autoLayout(g) {
  const order = chain(g).order;
  const rest = g.nodes.filter(n => !order.includes(n.id));
  const pos = new Map();
  [...order, ...rest.map(n => n.id)].forEach((id, i) => pos.set(id, { x: 40 + i * (NODE_W + GAP_X), y: rest.some(r => r.id === id) ? 220 : 80 }));
  return { ...g, nodes: g.nodes.map(n => ({ ...n, ...pos.get(n.id) })) };
}

/** @param {any} def @returns {Graph} */
export function defToGraph(def) {
  /** @type {GNode[]} */ const nodes = [{ id: 'trigger', kind: 'trigger', x: 0, y: 0, data: structuredClone(def.trigger || { type: 'manual' }) }];
  if (def.conditions?.length) nodes.push({ id: 'conditions', kind: 'conditions', x: 0, y: 0, data: structuredClone(def.conditions) });
  for (const st of def.steps || []) nodes.push({ id: 'step:' + st.name, kind: 'step', x: 0, y: 0, data: normalizeStep(structuredClone(st)) });
  /** @type {GEdge[]} */ const edges = [];
  for (let i = 1; i < nodes.length; i++) edges.push({ from: nodes[i - 1].id, to: nodes[i].id });
  const saved = def.layout?.nodes;
  if (saved && nodes.every(n => saved[n.id])) return { nodes: nodes.map(n => ({ ...n, x: saved[n.id].x, y: saved[n.id].y })), edges };
  return autoLayout({ nodes, edges });
}

/** Fill defaults the engine applies, so the inspector shows the effective values. @param {any} st */
function normalizeStep(st) {
  st.retry = { max_attempts: 1, backoff_ms: 500, multiplier: 2, max_backoff_ms: 30000, ...(st.retry || {}) };
  st.timeout_secs ??= null; st.continue_on_error ??= false; st.idempotent ??= false; st.when ??= null;
  return st;
}

/** Follow edges from the trigger. @param {Graph} g @returns {{ order: string[], cycle: boolean }} */
export function chain(g) {
  const out = new Map(g.edges.map(e => [e.from, e.to]));
  const order = []; const seen = new Set(); let cur = g.nodes.find(n => n.kind === 'trigger')?.id; let cycle = false;
  while (cur) { if (seen.has(cur)) { cycle = true; break; } seen.add(cur); order.push(cur); cur = out.get(cur); }
  return { order, cycle };
}

/** Connect a → b with sequential semantics: replaces a's outgoing and b's incoming edge.
 * Rejects self-loops, edges into the trigger and edges that would create a cycle.
 * @param {Graph} g @param {string} from @param {string} to @returns {{ graph: Graph, error?: string }} */
export function connect(g, from, to) {
  if (from === to) return { graph: g, error: 'A node cannot connect to itself' };
  const target = g.nodes.find(n => n.id === to);
  if (!target) return { graph: g, error: 'Unknown node' };
  if (target.kind === 'trigger') return { graph: g, error: 'The trigger starts the workflow; nothing can connect into it' };
  if (target.kind === 'conditions' && g.nodes.find(n => n.id === from)?.kind !== 'trigger') return { graph: g, error: 'Workflow conditions must come directly after the trigger' };
  const edges = g.edges.filter(e => e.from !== from && e.to !== to);
  edges.push({ from, to });
  const out = new Map(edges.map(e => [e.from, e.to]));
  let cur = to; const seen = new Set([from]);
  while (cur) { if (seen.has(cur)) return { graph: g, error: 'That connection would create a loop' }; seen.add(cur); cur = out.get(cur); }
  return { graph: { ...g, edges } };
}

/** Remove a node and splice its neighbours together. The trigger cannot be removed.
 * @param {Graph} g @param {string} id @returns {Graph} */
export function removeNode(g, id) {
  const n = g.nodes.find(x => x.id === id);
  if (!n || n.kind === 'trigger') return g;
  const pred = g.edges.find(e => e.to === id)?.from; const succ = g.edges.find(e => e.from === id)?.to;
  const edges = g.edges.filter(e => e.from !== id && e.to !== id);
  if (pred && succ) edges.push({ from: pred, to: succ });
  return { nodes: g.nodes.filter(x => x.id !== id), edges };
}

/** Append a node at the end of the chain (or after `after`). @param {Graph} g @param {GNode} node @param {string} [after] */
export function insertNode(g, node, after) {
  const { order } = chain(g);
  const prev = after || order[order.length - 1];
  const next = g.edges.find(e => e.from === prev)?.to;
  let edges = g.edges.filter(e => e.from !== prev);
  if (prev) edges.push({ from: prev, to: node.id });
  if (next) edges.push({ from: node.id, to: next });
  return { nodes: [...g.nodes, node], edges };
}

const STEP_NAME = /^[A-Za-z0-9_-]+$/;

/** @param {any} t @param {string} node @param {Issue[]} issues */
function checkTrigger(t, node, issues) {
  if (t.type === 'interval' && !(t.every_secs >= 5)) issues.push({ node, field: 'every_secs', message: 'Interval must be at least 5 seconds' });
  if (t.type === 'cron' && !(typeof t.expr === 'string' && [5, 6, 7].includes(t.expr.trim().split(/\s+/).length))) issues.push({ node, field: 'expr', message: 'Cron needs 5 fields (min hour day month weekday)' });
  if (t.type === 'event' && !t.pattern) issues.push({ node, field: 'pattern', message: 'Event pattern is required (e.g. task.finished or project.*)' });
  if (t.type === 'event' && String(t.pattern || '').startsWith('automation.guard')) issues.push({ node, field: 'pattern', message: 'automation.guard.* events cannot trigger workflows' });
}

/** @param {any} st @param {string} node @param {Issue[]} issues */
function checkStep(st, node, issues) {
  const a = st.action || {};
  const need = (/** @type {string} */ f, /** @type {string} */ msg) => { if (a[f] == null || a[f] === '' ) issues.push({ node, field: f, message: msg }); };
  if (!STEP_NAME.test(st.name || '')) issues.push({ node, field: 'name', message: 'Step name may only contain letters, digits, _ and -' });
  if (a.type === 'exec') {
    need('program', 'Program is required'); need('cwd', 'Working directory is required');
    if (String(a.program || '').includes('{{')) issues.push({ node, field: 'program', message: 'The program cannot be templated (security policy)' });
    if (/\s/.test(String(a.program || '').trim())) issues.push({ node, field: 'program', message: 'Program must be a single executable name — put arguments in Arguments' });
  }
  if (a.type === 'project_task') { need('project_id', 'Choose a project'); need('task_id', 'Choose a task'); }
  if (a.type === 'notify') need('title', 'Title is required');
  if (a.type === 'emit') { need('kind', 'Event kind is required'); if (String(a.kind || '').startsWith('automation.guard')) issues.push({ node, field: 'kind', message: 'Reserved event namespace' }); }
  if (a.type === 'delay' && !(a.ms > 0 && a.ms <= 3_600_000)) issues.push({ node, field: 'ms', message: 'Delay must be between 1 ms and 1 hour' });
  if (a.type === 'plugin') { need('plugin', 'Choose a plugin'); need('command', 'Choose a command'); }
  if (a.type === 'fail') need('message', 'Message is required');
  const r = st.retry || {};
  if (!(r.max_attempts >= 1 && r.max_attempts <= 10)) issues.push({ node, field: 'max_attempts', message: 'Attempts must be 1–10' });
  if (st.when && !st.when.path) issues.push({ node, field: 'when', message: 'Branch condition needs a field path' });
}

/**
 * Convert the graph back into an engine definition and validate it.
 * @param {Graph} g @param {{ name: string, description?: string, concurrency?: any, timeout_secs?: number|null, on_interrupt?: string }} meta
 * @returns {{ def: any, issues: Issue[] }}
 */
export function graphToDef(g, meta) {
  /** @type {Issue[]} */ const issues = [];
  const triggers = g.nodes.filter(n => n.kind === 'trigger');
  if (triggers.length !== 1) issues.push({ message: 'A workflow needs exactly one trigger' });
  if (!meta.name?.trim()) issues.push({ field: 'name', message: 'Workflow name is required' });
  const { order, cycle } = chain(g);
  if (cycle) issues.push({ message: 'The workflow contains a loop' });
  for (const n of g.nodes) if (!order.includes(n.id)) issues.push({ node: n.id, message: 'Not connected to the trigger — drag from the previous node’s output to connect it' });
  const nodes = order.map(id => /** @type {GNode} */ (g.nodes.find(n => n.id === id)));
  const condIdx = nodes.findIndex(n => n.kind === 'conditions');
  if (condIdx > 1) issues.push({ node: nodes[condIdx].id, message: 'Conditions must come directly after the trigger' });
  const steps = nodes.filter(n => n.kind === 'step');
  if (!steps.length) issues.push({ message: 'Add at least one step' });
  const names = new Set();
  for (const n of steps) {
    if (names.has(n.data.name)) issues.push({ node: n.id, field: 'name', message: `Duplicate step name “${n.data.name}”` });
    names.add(n.data.name);
    checkStep(n.data, n.id, issues);
  }
  // Unconnected steps are validated too, so every problem is visible at once.
  for (const n of g.nodes) if (n.kind === 'step' && !order.includes(n.id)) checkStep(n.data, n.id, issues);
  if (triggers[0]) checkTrigger(triggers[0].data, triggers[0].id, issues);
  const conditions = nodes.find(n => n.kind === 'conditions')?.data || [];
  for (const c of conditions) if (!c.path) issues.push({ node: 'conditions', field: 'path', message: 'Each condition needs a field path' });
  /** @type {Record<string, {x:number,y:number}>} */ const layout = {};
  for (const n of g.nodes) layout[n.kind === 'step' ? 'step:' + n.data.name : n.kind] = { x: Math.round(n.x), y: Math.round(n.y) };
  const def = {
    name: meta.name?.trim(), description: meta.description || '', trigger: triggers[0]?.data || { type: 'manual' }, conditions,
    steps: steps.map(n => cleanStep(n.data)), concurrency: meta.concurrency || { max: 1, on_busy: 'skip' },
    timeout_secs: meta.timeout_secs || null, on_interrupt: meta.on_interrupt || 'fail', layout: { nodes: layout },
  };
  return { def, issues };
}

/** Drop nulls the engine would default anyway, keeping definitions tidy. @param {any} st */
function cleanStep(st) {
  /** @type {any} */ const out = { name: st.name, action: st.action, retry: st.retry };
  if (st.timeout_secs) out.timeout_secs = Number(st.timeout_secs);
  if (st.continue_on_error) out.continue_on_error = true;
  if (st.idempotent) out.idempotent = true;
  if (st.when?.path) out.when = st.when;
  return out;
}

/** One-line human summary of a trigger. @param {any} t */
export function triggerSummary(t) {
  if (!t) return '—';
  return t.type === 'manual' ? 'Run manually' : t.type === 'interval' ? `Every ${t.every_secs}s` : t.type === 'cron' ? `Cron · ${t.expr}` : `On event · ${t.pattern}`;
}

/** One-line human summary of a step. @param {any} st */
export function stepSummary(st) {
  const a = st.action || {};
  switch (a.type) {
    case 'exec': return [a.program, ...(a.args || [])].filter(Boolean).join(' ') || 'No command yet';
    case 'project_task': return a.task_id ? `${a.task_id} in project #${a.project_id}` : 'No task selected';
    case 'notify': return a.title || 'No title yet';
    case 'emit': return a.kind || 'No event kind yet';
    case 'delay': return `${a.ms} ms`;
    case 'plugin': return a.plugin ? `${a.plugin} · ${a.command}` : 'No plugin selected';
    case 'scan': return 'Rescan all workspace roots';
    case 'fail': return a.message || 'Stops the run';
    default: return a.type;
  }
}
