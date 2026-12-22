import { test } from 'node:test';
import assert from 'node:assert/strict';
import { defToGraph, graphToDef, connect, removeNode, insertNode, newStep, chain } from '../js/studio/graph.js';

const def = {
  name: 'Repo report', trigger: { type: 'event', pattern: 'task.finished' },
  conditions: [{ path: 'event.payload.status', op: 'ne', value: 'succeeded' }],
  steps: [
    { name: 'log', action: { type: 'exec', program: 'git', args: ['log', '-n', '5'], cwd: '/p' }, retry: { max_attempts: 2, backoff_ms: 200 }, idempotent: true },
    { name: 'alert', action: { type: 'notify', title: 'x' }, when: { path: 'steps.log.exit_code', op: 'eq', value: 0 } },
  ],
};

test('definition → graph → definition round-trips', () => {
  const g = defToGraph(def);
  assert.deepEqual(g.nodes.map(n => n.kind), ['trigger', 'conditions', 'step', 'step']);
  assert.deepEqual(chain(g).order, ['trigger', 'conditions', 'step:log', 'step:alert']);
  const { def: out, issues } = graphToDef(g, { name: def.name });
  assert.deepEqual(issues, []);
  assert.deepEqual(out.trigger, def.trigger);
  assert.deepEqual(out.conditions, def.conditions);
  assert.deepEqual(out.steps.map(s => s.name), ['log', 'alert']);
  assert.equal(out.steps[0].retry.max_attempts, 2);
  assert.equal(out.steps[0].idempotent, true);
  assert.deepEqual(out.steps[1].when, def.steps[1].when);
  assert.ok(out.layout.nodes['step:log'], 'layout persisted per node');
  // Saved layout is restored.
  const g2 = defToGraph({ ...out, layout: { nodes: { ...out.layout.nodes, 'step:log': { x: 999, y: 7 } } } });
  assert.equal(g2.nodes.find(n => n.id === 'step:log').x, 999);
});

test('connections follow sequential engine semantics', () => {
  let g = defToGraph(def);
  assert.match(connect(g, 'step:alert', 'trigger').error, /trigger/);
  assert.match(connect(g, 'step:alert', 'step:alert').error, /itself/);
  assert.match(connect(g, 'step:alert', 'conditions').error, /directly after the trigger|loop/);
  assert.match(connect(g, 'step:alert', 'step:log').error, /loop/);
  // Reordering: conditions → alert, alert → log.
  g = connect(g, 'conditions', 'step:alert').graph;
  g = connect(g, 'step:alert', 'step:log').graph;
  assert.deepEqual(chain(g).order, ['trigger', 'conditions', 'step:alert', 'step:log']);
});

test('validation reports per-node problems instead of silently fixing them', () => {
  let g = defToGraph(def);
  const orphan = { id: 'n1', kind: 'step', x: 0, y: 0, data: newStep('exec', ['log', 'alert']) };
  g = { ...g, nodes: [...g.nodes, orphan] };
  const { issues } = graphToDef(g, { name: '' });
  const msgs = issues.map(i => `${i.node || '-'}:${i.message}`).join('\n');
  assert.match(msgs, /-:Workflow name is required/);
  assert.match(msgs, /n1:Not connected/);
  assert.match(msgs, /n1:Program is required/);
  g.nodes.find(n => n.id === 'step:log').data.action.program = '{{event.payload.p}}';
  assert.match(graphToDef(g, { name: 'x' }).issues.map(i => i.message).join(), /cannot be templated/);
});

test('insert and remove keep the chain intact', () => {
  let g = defToGraph({ name: 'x', trigger: { type: 'manual' }, steps: [{ name: 'a', action: { type: 'scan' } }, { name: 'b', action: { type: 'scan' } }] });
  g = insertNode(g, { id: 'n9', kind: 'step', x: 0, y: 0, data: newStep('delay', ['a', 'b']) }, 'step:a');
  assert.deepEqual(chain(g).order, ['trigger', 'step:a', 'n9', 'step:b']);
  g = removeNode(g, 'n9');
  assert.deepEqual(chain(g).order, ['trigger', 'step:a', 'step:b']);
  assert.equal(removeNode(g, 'trigger'), g, 'trigger cannot be removed');
  assert.equal(newStep('exec', ['exec', 'exec_2']).name, 'exec_3');
});
