import { test } from 'node:test';
import assert from 'node:assert/strict';
import { linear, niceTicks, niceBytesTicks, timeTicks, tickFormat, segments, nearest } from '../js/charts/scale.js';

test('linear scale and inverse', () => {
  const s = linear([0, 100], [0, 200]);
  assert.equal(s(50), 100); assert.equal(s.invert(100), 50);
  assert.equal(linear([5, 5], [0, 10])(5), 0);
});

test('nice ticks cover the max with round steps', () => {
  assert.deepEqual(niceTicks(87, 4), { max: 100, ticks: [0, 25, 50, 75, 100] });
  assert.deepEqual(niceTicks(0).ticks, [0, 1]);
  const b = niceBytesTicks(3.2 * 1024 ** 3);
  assert.ok(b.max >= 3.2 * 1024 ** 3 && b.max % 1024 ** 3 === 0);
});

test('time ticks are aligned and inside the range', () => {
  const t0 = Date.UTC(2026, 0, 1, 10, 7), t1 = t0 + 60 * 60e3;
  const ticks = timeTicks(t0, t1, 5);
  assert.ok(ticks.length >= 2 && ticks.length <= 6);
  assert.ok(ticks.every(t => t >= t0 && t <= t1 && t % (15 * 60e3) === 0));
});

test('segments break lines at data gaps; nearest is binary search', () => {
  const pts = [0, 2, 4, 6, 30, 32, 34].map(t => ({ t, v: 1 }));
  assert.deepEqual(segments(pts).map(s => s.length), [4, 3]);
  assert.equal(nearest(pts, 5.2), 3);
  assert.equal(nearest(pts, 1000), 6);
  assert.equal(nearest([], 1), -1);
});

test('count axes use whole-number steps; byte axes stay binary-aligned when pinned', () => {
  assert.deepEqual(niceTicks(1, 3, true).ticks, [0, 1]);
  assert.deepEqual(niceTicks(7, 3, true).ticks, [0, 3, 6, 9]);
  const ram = 13.1 * 1024 ** 3;
  const t = niceBytesTicks(ram);
  assert.ok(t.ticks.every(v => v % (1024 ** 3) === 0), 'ticks land on whole GiB');
});

test('sub-minute tick steps are labeled with seconds so labels never repeat', () => {
  const t0 = Date.UTC(2026, 0, 1, 9, 15, 3), t1 = t0 + 120e3;
  const ticks = timeTicks(t0, t1, 5);
  assert.equal(tickFormat(t1 - t0, ticks[1] - ticks[0]), 'seconds');
  assert.equal(tickFormat(3600e3, 900e3), 'minutes');
  assert.equal(tickFormat(7 * 86400e3, 86400e3), 'date');
});
