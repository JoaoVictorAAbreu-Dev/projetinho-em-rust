// @ts-check
/** Tiny inline trend line (no axes; values summarized in aria-label). */
import { s } from '../core/dom.js';

/** @param {number[]} values @param {{ color?: string, max?: number, height?: number, width?: number, label: string, area?: boolean }} o */
export function Sparkline(values, o) {
  const W = o.width || 120, H = o.height || 28;
  const svg = s('svg', { class: 'sparkline', viewBox: `0 0 ${W} ${H}`, preserveAspectRatio: 'none', role: 'img',
    'aria-label': values.length ? `${o.label}: latest ${values[values.length - 1].toFixed(1)}, min ${Math.min(...values).toFixed(1)}, max ${Math.max(...values).toFixed(1)}` : `${o.label}: no data` });
  if (values.length < 2) return svg;
  const max = o.max ?? Math.max(...values, 1e-9), min = 0;
  const pts = values.map((v, i) => [(i / (values.length - 1)) * W, H - 1 - ((v - min) / (max - min || 1)) * (H - 3)]);
  const d = pts.map(([x, y], i) => `${i ? 'L' : 'M'}${x.toFixed(1)},${y.toFixed(1)}`).join('');
  const color = o.color || 'var(--accent)';
  if (o.area !== false) svg.append(s('path', { d: `${d}L${W},${H}L0,${H}Z`, fill: color, opacity: 0.12 }));
  svg.append(s('path', { d, fill: 'none', stroke: color, 'stroke-width': 1.5, 'vector-effect': 'non-scaling-stroke', 'stroke-linejoin': 'round' }));
  return svg;
}
