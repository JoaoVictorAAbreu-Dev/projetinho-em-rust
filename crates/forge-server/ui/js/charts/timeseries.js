// @ts-check
/**
 * Time-series chart (lines or areas, optional stacking), SVG. Features: y axis with
 * units, time axis, gap-aware lines, crosshair tooltip on hover, keyboard scrubbing
 * (←/→ when focused), screen-reader summary, live `update()` without re-creating DOM.
 */
import { h, s, replace } from '../core/dom.js';
import { linear, niceTicks, niceBytesTicks, timeTicks, tickFormat, segments, nearest } from './scale.js';
import { showTip, hideTip, tipRow } from './tooltip.js';
import { clock, date } from '../core/format.js';

/** @typedef {{ name: string, color: string, points: {t: number, v: number}[], area?: boolean, dashed?: boolean }} Series */
/**
 * @param {{ series: Series[], height?: number, yMax?: number, bytes?: boolean, yFormat: (v: number) => string, label: string,
 *   xRange?: [number, number], stacked?: boolean, compact?: boolean }} o
 */
export function TimeSeries(o) {
  const H = o.height || 180;
  const root = h('div', { class: 'ts-chart', style: { height: H + 'px' } });
  const svg = s('svg', { class: 'chart-svg', role: 'img', tabindex: '0', 'aria-label': o.label, focusable: 'true' });
  const legend = o.compact ? null : h('div', { class: 'chart-legend', 'aria-hidden': 'true' });
  root.append(svg);
  const wrap = h('div', { class: 'chart-wrap' }, root, legend);
  let state = o; let W = 600; let cursor = -1;
  const PAD = o.compact ? { l: 0, r: 0, t: 2, b: 2 } : { l: 44, r: 10, t: 10, b: 22 };

  const draw = () => {
    W = Math.max(120, root.clientWidth || 600);
    svg.setAttribute('viewBox', `0 0 ${W} ${H}`); svg.setAttribute('width', String(W)); svg.setAttribute('height', String(H));
    const series = state.series.filter(x => x.points.length);
    const all = series.flatMap(x => x.points);
    replace(svg);
    if (!all.length) { svg.append(s('text', { x: W / 2, y: H / 2, 'text-anchor': 'middle', class: 'chart-empty' }, 'No data in this range')); return; }
    const t0 = state.xRange?.[0] ?? Math.min(...all.map(p => p.t)), t1 = state.xRange?.[1] ?? Math.max(...all.map(p => p.t));
    // Stacking: cumulative values per timestamp index (series assumed aligned when stacked).
    const stackBase = series.map(() => /** @type {number[]} */ ([]));
    if (state.stacked) series.forEach((sr, i) => sr.points.forEach((p, j) => { stackBase[i][j] = i ? (stackBase[i - 1][j] ?? 0) + (series[i - 1].points[j]?.v ?? 0) : 0; }));
    const top = state.stacked ? Math.max(...series[series.length - 1].points.map((p, j) => p.v + (stackBase[series.length - 1][j] || 0)))
      : Math.max(...all.map(p => p.v));
    // Byte axes use binary-aligned ticks even when the max is pinned (e.g. installed RAM).
    const yt = state.bytes ? niceBytesTicks(state.yMax ?? top * 1.08) : niceTicks(state.yMax ?? (top * 1.08 || 1));
    const yMax = state.yMax ?? yt.max;
    const x = linear([t0, t1 === t0 ? t0 + 1 : t1], [PAD.l, W - PAD.r]);
    const y = linear([0, yMax], [H - PAD.b, PAD.t]);
    if (!o.compact) {
      const g = s('g', { class: 'axis' });
      for (const v of yt.ticks.filter(v => v <= yMax)) {
        g.append(s('line', { x1: PAD.l, x2: W - PAD.r, y1: y(v), y2: y(v), class: 'grid' }));
        g.append(s('text', { x: PAD.l - 8, y: y(v) + 3.5, 'text-anchor': 'end' }, state.yFormat(v)));
      }
      const span = t1 - t0;
      const ticks = timeTicks(t0, t1, Math.max(2, Math.floor(W / 110)));
      const fmt = tickFormat(span, ticks.length > 1 ? ticks[1] - ticks[0] : span);
      for (const t of ticks) g.append(s('text', { x: x(t), y: H - 5, 'text-anchor': 'middle' }, fmt === 'date' ? date(t) : clock(t, fmt === 'seconds')));
      svg.append(g);
    }
    series.forEach((sr, i) => {
      const base = stackBase[i];
      for (const seg of segments(sr.points.map((p, j) => ({ ...p, j })))) {
        if (seg.length === 1) { svg.append(s('circle', { cx: x(seg[0].t), cy: y(seg[0].v + (base[seg[0].j] || 0)), r: 3, fill: sr.color })); continue; }
        const line = seg.map((p, k) => `${k ? 'L' : 'M'}${x(p.t).toFixed(1)},${y(p.v + (base[p.j] || 0)).toFixed(1)}`).join('');
        if (sr.area || state.stacked) {
          const bottom = state.stacked ? seg.slice().reverse().map(p => `L${x(p.t).toFixed(1)},${y(base[p.j] || 0).toFixed(1)}`).join('') : `L${x(seg[seg.length - 1].t).toFixed(1)},${y(0)}L${x(seg[0].t).toFixed(1)},${y(0)}`;
          svg.append(s('path', { d: line + bottom + 'Z', fill: sr.color, opacity: state.stacked ? 0.55 : 0.13, stroke: 'none' }));
        }
        svg.append(s('path', { d: line, fill: 'none', stroke: sr.color, 'stroke-width': o.compact ? 1.4 : 1.6, 'stroke-linejoin': 'round', 'stroke-dasharray': sr.dashed ? '4 3' : null, 'vector-effect': 'non-scaling-stroke' }));
      }
    });
    // Crosshair.
    const ref = series.reduce((a, b) => (b.points.length > a.points.length ? b : a));
    if (cursor >= 0 && cursor < ref.points.length) {
      const t = ref.points[cursor].t;
      svg.append(s('line', { x1: x(t), x2: x(t), y1: PAD.t, y2: H - PAD.b, class: 'crosshair' }));
      series.forEach((sr, i) => { const j = nearest(sr.points, t); if (j >= 0) svg.append(s('circle', { cx: x(sr.points[j].t), cy: y(sr.points[j].v + (stackBase[i][j] || 0)), r: 3, fill: sr.color, stroke: 'var(--bg-surface)', 'stroke-width': 1.5 })); });
    }
    if (legend) replace(legend, series.map(sr => h('span', null, h('i', { style: { background: sr.color } }), sr.name)));
    const last = series.map(sr => `${sr.name} ${state.yFormat(sr.points[sr.points.length - 1].v)}`).join(', ');
    svg.setAttribute('aria-label', `${state.label}. Latest: ${last}. Use left and right arrow keys to inspect values.`);
    /** @type {any} */ (svg).__geom = { x, ref, series, t0, t1 };
  };

  const tipAt = (/** @type {number} */ idx, /** @type {number} */ cx, /** @type {number} */ cy) => {
    const g = /** @type {any} */ (svg).__geom; if (!g) return;
    cursor = idx; draw();
    const t = g.ref.points[idx]?.t; if (t == null) return;
    showTip(cx, cy, [h('div', { class: 'tip-title' }, (g.t1 - g.t0 > 2 * 86400e3 ? date(t) + ' ' : '') + clock(t, true)),
      ...g.series.map((/** @type {Series} */ sr) => { const j = nearest(sr.points, t); return tipRow(sr.color, sr.name, j >= 0 ? state.yFormat(sr.points[j].v) : '–'); })]);
  };
  svg.addEventListener('pointermove', (e) => {
    const g = /** @type {any} */ (svg).__geom; if (!g) return;
    const r = svg.getBoundingClientRect();
    tipAt(nearest(g.ref.points, g.x.invert(((e.clientX - r.left) / r.width) * W)), e.clientX, e.clientY);
  });
  svg.addEventListener('pointerleave', () => { cursor = -1; hideTip(); draw(); });
  svg.addEventListener('blur', () => { cursor = -1; hideTip(); draw(); });
  svg.addEventListener('keydown', (e) => {
    const g = /** @type {any} */ (svg).__geom; if (!g || !g.ref.points.length) return;
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight' && e.key !== 'Home' && e.key !== 'End') return;
    e.preventDefault();
    const n = g.ref.points.length;
    const i = e.key === 'Home' ? 0 : e.key === 'End' ? n - 1 : Math.max(0, Math.min(n - 1, (cursor < 0 ? n - 1 : cursor) + (e.key === 'ArrowRight' ? 1 : -1)));
    const r = svg.getBoundingClientRect();
    tipAt(i, r.left + (g.x(g.ref.points[i].t) / W) * r.width, r.top + r.height / 3);
  });
  const ro = new ResizeObserver(() => draw());
  ro.observe(root);
  requestAnimationFrame(draw);
  return {
    el: wrap,
    /** @param {Partial<typeof o>} next */
    update(next) { state = { ...state, ...next }; if (cursor >= 0 && document.activeElement !== svg) cursor = -1; draw(); },
  };
}
