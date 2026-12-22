// @ts-check
/** Column chart (time buckets, optionally stacked) and horizontal bar list (rankings). */
import { h, s, replace } from '../core/dom.js';
import { linear, niceTicks } from './scale.js';
import { showTip, hideTip, tipRow } from './tooltip.js';

/**
 * @param {{ buckets: { label: string, short?: string, values: Record<string, number> }[], series: { key: string, name: string, color: string }[],
 *   height?: number, yFormat?: (v: number) => string, label: string, onSelect?: (i: number) => void }} o
 */
export function ColumnChart(o) {
  const H = o.height || 170; const PAD = { l: 34, r: 6, t: 8, b: 22 };
  const fmt = o.yFormat || ((v) => String(Math.round(v)));
  const root = h('div', { class: 'ts-chart', style: { height: H + 'px' } });
  const svg = s('svg', { class: 'chart-svg', role: 'img', 'aria-label': o.label });
  root.append(svg);
  const legend = h('div', { class: 'chart-legend', 'aria-hidden': 'true' }, o.series.map(sr => h('span', null, h('i', { style: { background: sr.color } }), sr.name)));
  // Accessible data table alternative (visually hidden).
  const table = h('table', { class: 'sr-only' }, h('caption', null, o.label), h('tr', null, h('th', null, 'Period'), o.series.map(sr => h('th', null, sr.name))),
    o.buckets.map(b => h('tr', null, h('td', null, b.label), o.series.map(sr => h('td', null, fmt(b.values[sr.key] || 0))))));
  let hover = -1;
  const draw = () => {
    const W = Math.max(160, root.clientWidth || 500);
    svg.setAttribute('viewBox', `0 0 ${W} ${H}`); svg.setAttribute('width', String(W)); svg.setAttribute('height', String(H));
    replace(svg);
    const totals = o.buckets.map(b => o.series.reduce((a, sr) => a + (b.values[sr.key] || 0), 0));
    const integer = o.buckets.every(b => Object.values(b.values).every(v => Number.isInteger(v)));
    const yt = niceTicks(Math.max(...totals, 0) || 1, 3, integer);
    const y = linear([0, yt.max], [H - PAD.b, PAD.t]);
    const n = o.buckets.length; const bw = (W - PAD.l - PAD.r) / Math.max(1, n); const gap = Math.min(6, bw * 0.28);
    for (const v of yt.ticks) {
      svg.append(s('line', { x1: PAD.l, x2: W - PAD.r, y1: y(v), y2: y(v), class: 'grid' }));
      svg.append(s('text', { x: PAD.l - 6, y: y(v) + 3.5, 'text-anchor': 'end', class: 'axis-text' }, fmt(v)));
    }
    const every = Math.ceil(n / Math.max(1, Math.floor((W - PAD.l) / 72)));
    o.buckets.forEach((b, i) => {
      const x0 = PAD.l + i * bw + gap / 2; let acc = 0;
      const g = s('g', { class: 'col-group', opacity: hover >= 0 && hover !== i ? 0.45 : 1 });
      for (const sr of o.series) {
        const v = b.values[sr.key] || 0; if (!v) continue;
        g.append(s('rect', { x: x0, y: y(acc + v), width: Math.max(1, bw - gap), height: Math.max(1, y(acc) - y(acc + v)), fill: sr.color, rx: 1.5 }));
        acc += v;
      }
      if (!acc) g.append(s('rect', { x: x0, y: H - PAD.b - 1, width: Math.max(1, bw - gap), height: 1, fill: 'var(--line-strong)' }));
      g.append(s('rect', { x: PAD.l + i * bw, y: PAD.t, width: bw, height: H - PAD.t - PAD.b, fill: 'transparent', 'data-i': i }));
      if (i % every === 0) svg.append(s('text', { x: x0 + (bw - gap) / 2, y: H - 6, 'text-anchor': 'middle', class: 'axis-text' }, b.short || b.label));
      svg.append(g);
    });
  };
  svg.addEventListener('pointermove', (e) => {
    const i = Number(/** @type {Element} */ (e.target).getAttribute?.('data-i'));
    if (!Number.isFinite(i) || /** @type {Element} */ (e.target).getAttribute('data-i') == null) return;
    if (hover !== i) { hover = i; draw(); }
    const b = o.buckets[i];
    showTip(e.clientX, e.clientY, [h('div', { class: 'tip-title' }, b.label), ...o.series.map(sr => tipRow(sr.color, sr.name, fmt(b.values[sr.key] || 0)))]);
  });
  svg.addEventListener('pointerleave', () => { hover = -1; hideTip(); draw(); });
  svg.addEventListener('click', (e) => { const a = /** @type {Element} */ (e.target).getAttribute?.('data-i'); if (a != null) o.onSelect?.(Number(a)); });
  new ResizeObserver(draw).observe(root);
  requestAnimationFrame(draw);
  return h('div', { class: 'chart-wrap' }, root, legend, table);
}

/**
 * Horizontal bar ranking (HTML; each row is focusable and announces its value).
 * @param {{ items: { label: string, value: number, sub?: string, color?: string, onClick?: () => void }[], format: (v: number) => string, label: string, max?: number }} o
 */
export function BarList(o) {
  const max = o.max ?? Math.max(...o.items.map(i => i.value), 0);
  return h('ol', { class: 'bar-list', 'aria-label': o.label }, o.items.map(it => {
    const p = max ? (it.value / max) * 100 : 0;
    const row = h(it.onClick ? 'button' : 'div', { class: 'bar-row', type: it.onClick ? 'button' : null, onclick: it.onClick, title: `${it.label}: ${o.format(it.value)}` },
      h('span', { class: 'bar-fill', style: { width: p + '%', background: it.color || 'var(--accent-soft)' } }),
      h('span', { class: 'bar-label ellipsis' }, it.label, it.sub ? h('span', { class: 'subtle' }, '  ' + it.sub) : null),
      h('span', { class: 'bar-value num' }, o.format(it.value)));
    return h('li', null, row);
  }));
}
