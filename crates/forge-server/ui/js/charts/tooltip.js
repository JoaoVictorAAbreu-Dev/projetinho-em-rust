// @ts-check
/** Shared chart tooltip (one element, positioned near the pointer/focus point). */
import { h, replace } from '../core/dom.js';

let el = /** @type {HTMLElement | null} */ (null);

/** @param {number} x @param {number} y @param {import('../core/dom.js').Child} content */
export function showTip(x, y, content) {
  if (!el) { el = h('div', { class: 'chart-tip', role: 'presentation' }); document.body.append(el); }
  replace(el, content);
  el.style.display = 'block';
  const r = el.getBoundingClientRect();
  let left = x + 14, top = y - r.height / 2;
  if (left + r.width > innerWidth - 8) left = x - r.width - 14;
  top = Math.max(8, Math.min(innerHeight - r.height - 8, top));
  el.style.left = left + 'px'; el.style.top = top + 'px';
}
export function hideTip() { if (el) el.style.display = 'none'; }

/** Tooltip row: swatch · label · value. @param {string} color @param {string} label @param {string} value */
export const tipRow = (color, label, value) => h('div', { class: 'tip-row' }, h('i', { style: { background: color } }), h('span', { class: 'tip-label' }, label), h('b', null, value));
