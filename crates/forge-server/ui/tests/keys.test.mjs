import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseChord, isChord, matches, label, specFromEvent, conflicts } from '../js/core/keys.js';

const ev = (o) => ({ key: '', code: '', ctrlKey: false, metaKey: false, shiftKey: false, altKey: false, ...o });

test('parse and classify specs', () => {
  assert.deepEqual(parseChord('mod+shift+n'), { mod: true, shift: true, alt: false, key: 'n' });
  assert.ok(isChord('mod+k')); assert.ok(!isChord('g p')); assert.ok(!isChord('/'));
});

test('matching respects platform modifier and physical keys', () => {
  assert.ok(matches(ev({ key: 'k', code: 'KeyK', ctrlKey: true }), 'mod+k', false));
  assert.ok(!matches(ev({ key: 'k', code: 'KeyK', metaKey: true }), 'mod+k', false));
  assert.ok(matches(ev({ key: 'k', code: 'KeyK', metaKey: true }), 'mod+k', true));
  assert.ok(matches(ev({ key: 'N', code: 'KeyN', ctrlKey: true, shiftKey: true }), 'mod+shift+n', false));
  assert.ok(matches(ev({ key: '<', code: 'Comma', ctrlKey: true, shiftKey: false }), 'mod+,', false));
  assert.ok(!matches(ev({ key: 'k', code: 'KeyK', ctrlKey: true, shiftKey: true }), 'mod+k', false));
});

test('labels and recording', () => {
  assert.equal(label('mod+shift+n', false), 'Ctrl+Shift+N');
  assert.equal(label('mod+shift+n', true), '⌘⇧N');
  assert.equal(label('g p', false), 'G then P');
  assert.equal(specFromEvent(ev({ key: 'P', code: 'KeyP', ctrlKey: true }), false), 'mod+p');
  assert.equal(specFromEvent(ev({ key: 'Shift', code: 'ShiftLeft', shiftKey: true }), false), '');
});

test('conflict detection', () => {
  assert.deepEqual(conflicts({ a: 'mod+k', b: 'g p', c: 'Mod+K' }), [['a', 'c']]);
});
