// @ts-check
/** Calendar heatmap (weeks × weekdays), e.g. commit activity. */
import { h, s } from '../core/dom.js';
import { showTip, hideTip } from './tooltip.js';
import { date } from '../core/format.js';

/** @param {{ days: [number, number][], label: string, unit: string, cell?: number }} o  days: [utcDayStartMs, count] ascending */
export function CalendarHeatmap(o) {
  const cell = o.cell || 11, gap = 3;
  const max = Math.max(1, ...o.days.map(d => d[1]));
  // Quantize into 5 levels relative to max; 0 stays distinct.
  const level = (/** @type {number} */ c) => (c === 0 ? 0 : Math.min(4, Math.ceil((c / max) * 4)));
  const first = o.days.length ? new Date(o.days[0][0]) : new Date();
  const startDow = (first.getUTCDay() + 6) % 7; // Monday = 0
  const cols = Math.ceil((o.days.length + startDow) / 7);
  const W = cols * (cell + gap) + 26, H = 7 * (cell + gap) + 16;
  const svg = s('svg', { viewBox: `0 0 ${W} ${H}`, width: W, height: H, role: 'img', class: 'heatmap',
    'aria-label': `${o.label}: ${o.days.reduce((a, d) => a + d[1], 0)} ${o.unit} over ${o.days.length} days; busiest day ${max} ${o.unit}.` });
  ['Mon', '', 'Wed', '', 'Fri', '', ''].forEach((d, i) => d && svg.append(s('text', { x: 0, y: 16 + i * (cell + gap) + cell - 2, class: 'axis-text' }, d)));
  let lastMonth = -1, lastLabelCol = -9;
  o.days.forEach(([t, c], i) => {
    const k = i + startDow, col = Math.floor(k / 7), row = k % 7;
    const x = 26 + col * (cell + gap), y = 16 + row * (cell + gap);
    const m = new Date(t).getUTCMonth();
    if (row === 0 && m !== lastMonth && col - lastLabelCol >= 3) { lastMonth = m; lastLabelCol = col; svg.append(s('text', { x, y: 10, class: 'axis-text' }, new Date(t).toLocaleDateString([], { month: 'short', timeZone: 'UTC' }))); }
    const rect = s('rect', { x, y, width: cell, height: cell, rx: 2, class: `hm-cell l${level(c)}` });
    rect.addEventListener('pointermove', (e) => showTip(e.clientX, e.clientY, [h('div', { class: 'tip-title' }, new Date(t).toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' })), h('div', null, `${c} ${o.unit}`)]));
    rect.addEventListener('pointerleave', hideTip);
    svg.append(rect);
  });
  const legend = h('div', { class: 'hm-legend', 'aria-hidden': 'true' }, 'Less', [0, 1, 2, 3, 4].map(l => h('i', { class: `l${l}` })), 'More');
  return h('div', { class: 'heatmap-wrap' }, h('div', { class: 'heatmap-scroll' }, svg), legend, o.days.length ? h('div', { class: 'subtle xs' }, `${date(o.days[0][0])} – ${date(o.days[o.days.length - 1][0])}`) : null);
}
