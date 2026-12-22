// @ts-check
/** Donut chart with interactive legend (hover/focus highlights the segment). */
import { h, s, replace } from '../core/dom.js';
import { showTip, hideTip, tipRow } from './tooltip.js';

/**
 * @param {{ items: { label: string, value: number, color: string }[], format: (v: number) => string, center?: { value: string, label: string }, label: string, size?: number }} o
 */
export function Donut(o) {
  const size = o.size || 150; const r = size / 2 - 8; const C = 2 * Math.PI * r;
  const total = o.items.reduce((a, b) => a + b.value, 0);
  const svg = s('svg', { viewBox: `0 0 ${size} ${size}`, width: size, height: size, role: 'img', 'aria-label': `${o.label}: ` + o.items.map(i => `${i.label} ${o.format(i.value)}`).join(', ') });
  let active = -1;
  const draw = () => {
    replace(svg);
    svg.append(s('circle', { cx: size / 2, cy: size / 2, r, fill: 'none', stroke: 'var(--bg-active)', 'stroke-width': 14 }));
    let off = 0;
    o.items.forEach((it, i) => {
      const len = total ? (it.value / total) * C : 0;
      const seg = s('circle', { cx: size / 2, cy: size / 2, r, fill: 'none', stroke: it.color, 'stroke-width': active === i ? 17 : 14,
        'stroke-dasharray': `${Math.max(0, len - 1.5)} ${C}`, 'stroke-dashoffset': String(-off), transform: `rotate(-90 ${size / 2} ${size / 2})`,
        opacity: active >= 0 && active !== i ? 0.35 : 1, style: 'transition: opacity var(--dur-2), stroke-width var(--dur-2)' });
      seg.addEventListener('pointermove', (e) => { if (active !== i) { active = i; draw(); legendSync(); } showTip(e.clientX, e.clientY, [tipRow(it.color, it.label, `${o.format(it.value)} · ${total ? Math.round((it.value / total) * 100) : 0}%`)]); });
      seg.addEventListener('pointerleave', () => { active = -1; hideTip(); draw(); legendSync(); });
      svg.append(seg);
      off += len;
    });
    if (o.center) {
      svg.append(s('text', { x: size / 2, y: size / 2 + 2, 'text-anchor': 'middle', class: 'donut-value' }, active >= 0 ? o.format(o.items[active].value) : o.center.value));
      svg.append(s('text', { x: size / 2, y: size / 2 + 18, 'text-anchor': 'middle', class: 'donut-label' }, active >= 0 ? o.items[active].label : o.center.label));
    }
  };
  const legend = h('ul', { class: 'donut-legend' }, o.items.map((it, i) => {
    const li = h('li', { tabindex: '0', 'data-i': i },
      h('i', { style: { background: it.color } }), h('span', { class: 'grow ellipsis' }, it.label),
      h('b', { class: 'num' }, o.format(it.value)), h('span', { class: 'subtle num' }, total ? `${Math.round((it.value / total) * 100)}%` : ''));
    for (const [ev, v] of [['mouseenter', i], ['focus', i], ['mouseleave', -1], ['blur', -1]]) li.addEventListener(/** @type {string} */ (ev), () => { active = /** @type {number} */ (v); draw(); legendSync(); });
    return li;
  }));
  const legendSync = () => legend.querySelectorAll('li').forEach((li, i) => li.classList.toggle('dim', active >= 0 && active !== i));
  draw();
  return h('div', { class: 'donut' }, svg, legend);
}
