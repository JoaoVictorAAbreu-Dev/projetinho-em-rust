import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bytes, duration, ago, splitArgs, fuzzy, healthTone, shortPath } from '../js/core/format.js';

test('bytes uses binary units and sensible precision', () => {
  assert.equal(bytes(0), '0 B');
  assert.equal(bytes(1536), '1.5 KB');
  assert.equal(bytes(5 * 1024 ** 3), '5.0 GB');
  assert.equal(bytes(150 * 1024 ** 2), '150 MB');
  assert.equal(bytes(null), '–');
});

test('duration and relative time', () => {
  assert.equal(duration(0.4), '<1ms');
  assert.equal(duration(850), '850ms');
  assert.equal(duration(2345), '2.35s');
  assert.equal(duration(125_000), '2m 5s');
  assert.equal(ago(1000, 1000), 'just now');
  assert.equal(ago(0), 'never');
  assert.equal(ago(1000, 1000 + 3 * 3600e3), '3h ago');
});

test('splitArgs tokenizes like a shell but stays literal (no expansion)', () => {
  assert.deepEqual(splitArgs('git log --oneline -n 5'), ['git', 'log', '--oneline', '-n', '5']);
  assert.deepEqual(splitArgs(`echo "a b" 'c d' e\\ f`), ['echo', 'a b', 'c d', 'e f']);
  assert.deepEqual(splitArgs('echo ""'), ['echo', '']);
  assert.deepEqual(splitArgs('echo $(rm -rf /); ls | wc'), ['echo', '$(rm', '-rf', '/);', 'ls', '|', 'wc']);
  assert.throws(() => splitArgs('echo "unterminated'), /unterminated/);
});

test('fuzzy prefers contiguous and word-start matches', () => {
  assert.equal(fuzzy('xyz', 'projects').score, 0);
  assert.ok(fuzzy('proj', 'Go to Projects').score > fuzzy('pjs', 'Go to Projects').score);
  assert.ok(fuzzy('set', 'Settings').score > fuzzy('set', 'Reset layout').score);
  assert.deepEqual(fuzzy('gp', 'git push').idx, [0, 4]);
});

test('tones and paths', () => {
  assert.equal(healthTone(92), 'ok'); assert.equal(healthTone(60), 'warn'); assert.equal(healthTone(20), 'err');
  assert.equal(shortPath('/home/ana/dev/x'), '~/dev/x');
});

import { sameData } from '../js/core/store.js';
test('store treats structurally equal payloads as unchanged', () => {
  assert.ok(sameData({ a: [1, { b: 2 }] }, { a: [1, { b: 2 }] }));
  assert.ok(!sameData({ a: 1 }, { a: 2 }));
});
