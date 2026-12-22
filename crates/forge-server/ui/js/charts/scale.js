// @ts-check
/** Pure scale/tick math for charts (unit-tested). */

/** Linear scale. @param {[number, number]} domain @param {[number, number]} range */
export function linear(domain, range) {
  const [d0, d1] = domain, [r0, r1] = range;
  const k = d1 === d0 ? 0 : (r1 - r0) / (d1 - d0);
  const f = (/** @type {number} */ v) => r0 + (v - d0) * k;
  f.invert = (/** @type {number} */ px) => (k === 0 ? d0 : d0 + (px - r0) / k);
  return f;
}

/** "Nice" step for ~count ticks over [0, max]. @param {number} span @param {number} count */
export function niceStep(span, count) {
  if (!(span > 0)) return 1;
  const raw = span / Math.max(1, count);
  const mag = 10 ** Math.floor(Math.log10(raw));
  const norm = raw / mag;
  return (norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 2.5 ? 2.5 : norm <= 5 ? 5 : 10) * mag;
}

/** Ticks from 0 to a nice max ≥ max. `integer` forces whole-number steps (counts).
 * @param {number} max @param {number} [count] @param {boolean} [integer] @returns {{ max: number, ticks: number[] }} */
export function niceTicks(max, count = 4, integer = false) {
  if (!(max > 0)) return { max: 1, ticks: [0, 1] };
  const step = integer ? Math.max(1, Math.ceil(niceStep(max, count))) : niceStep(max, count);
  const top = Math.ceil(max / step - 1e-9) * step;
  const ticks = [];
  for (let v = 0; v <= top + step * 1e-6; v += step) ticks.push(+v.toFixed(10));
  return { max: top, ticks };
}

/** Byte-aware nice max (powers of 1024 boundaries read better for memory/throughput). @param {number} max */
export function niceBytesTicks(max, count = 4) {
  if (!(max > 0)) return { max: 1024, ticks: [0, 512, 1024] };
  const unit = 1024 ** Math.max(0, Math.floor(Math.log(max) / Math.log(1024)));
  const r = niceTicks(max / unit, count);
  return { max: r.max * unit, ticks: r.ticks.map(t => t * unit) };
}

const STEPS = [1e3, 5e3, 15e3, 30e3, 60e3, 120e3, 300e3, 600e3, 900e3, 1800e3, 3600e3, 7200e3, 10800e3, 21600e3, 43200e3, 86400e3, 172800e3, 604800e3];
/** Time ticks aligned to round boundaries (local time for ≥ 1 day). @param {number} t0 @param {number} t1 @param {number} count */
export function timeTicks(t0, t1, count = 5) {
  const span = t1 - t0;
  if (!(span > 0)) return [t0];
  const step = STEPS.find(s => span / s <= count) || STEPS[STEPS.length - 1];
  const offset = step >= 86400e3 ? new Date(t0).getTimezoneOffset() * 60e3 : 0;
  const out = [];
  for (let t = Math.ceil((t0 - offset) / step) * step + offset; t <= t1; t += step) out.push(t);
  return out;
}

/** Label precision for time ticks: sub-minute steps need seconds, or adjacent labels repeat
 * (e.g. 15 s ticks all reading "09:15"). @param {number} span @param {number} step
 * @returns {'date'|'minutes'|'seconds'} */
export function tickFormat(span, step) {
  if (span > 2 * 86400e3) return 'date';
  return step < 60e3 ? 'seconds' : 'minutes';
}

/** Split points into runs where the gap between consecutive timestamps exceeds
 * `factor` × the median interval (so missing data is not drawn as a straight line).
 * @template {{t: number}} P @param {P[]} pts @param {number} [factor] @returns {P[][]} */
export function segments(pts, factor = 3.5) {
  if (pts.length < 3) return pts.length ? [pts] : [];
  const gaps = pts.slice(1).map((p, i) => p.t - pts[i].t).sort((a, b) => a - b);
  const med = gaps[Math.floor(gaps.length / 2)] || 1;
  const out = [[pts[0]]];
  for (let i = 1; i < pts.length; i++) {
    if (pts[i].t - pts[i - 1].t > med * factor) out.push([]);
    out[out.length - 1].push(pts[i]);
  }
  return out;
}

/** Index of the point nearest to t (points sorted by t). @param {{t:number}[]} pts @param {number} t */
export function nearest(pts, t) {
  let lo = 0, hi = pts.length - 1;
  if (hi < 0) return -1;
  while (hi - lo > 1) { const m = (lo + hi) >> 1; if (pts[m].t < t) lo = m; else hi = m; }
  return Math.abs(pts[lo].t - t) <= Math.abs(pts[hi].t - t) ? lo : hi;
}
