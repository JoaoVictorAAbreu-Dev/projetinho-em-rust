// @ts-check
/** Sortable, keyboard-navigable data table. */
import { h, replace } from '../core/dom.js';
import { icon } from '../core/icons.js';
import { contextMenu } from './overlay.js';

/** @typedef {import('../core/dom.js').Child} Child */
/**
 * @template T
 * @typedef {{ key: string, label: string, render?: (row: T) => Child, sort?: (row: T) => any, align?: 'right', width?: string, title?: (row: T) => string }} Column
 */

/**
 * @template T
 * @param {{ columns: Column<T>[], rows: T[], rowKey: (row: T) => string|number, onRow?: (row: T) => void,
 *   sort?: { key: string, dir: 'asc'|'desc' }, onSort?: (s: { key: string, dir: 'asc'|'desc' }) => void,
 *   empty?: Child, label: string, menu?: (row: T) => any[], selected?: string|number|null, maxHeight?: string }} o
 */
export function Table(o) {
  let sort = o.sort || null;
  const tbody = h('tbody');
  const thead = h('thead');
  const table = h('table', { class: 'table', 'aria-label': o.label }, thead, tbody);
  const wrap = h('div', { class: 'table-wrap', style: o.maxHeight ? { maxHeight: o.maxHeight } : null }, table);

  const sorted = () => {
    if (!sort) return o.rows;
    const col = o.columns.find(c => c.key === sort?.key);
    if (!col?.sort) return o.rows;
    const f = col.sort; const d = sort.dir === 'asc' ? 1 : -1;
    return [...o.rows].sort((a, b) => { const x = f(a), y = f(b); return (x == null ? 1 : y == null ? -1 : x < y ? -1 : x > y ? 1 : 0) * d; });
  };

  const drawHead = () => replace(thead, h('tr', null, o.columns.map(c => {
    const active = sort?.key === c.key;
    const th = h('th', { scope: 'col', class: c.align === 'right' ? 'right' : null, style: c.width ? { width: c.width } : null,
      'aria-sort': active ? (sort?.dir === 'asc' ? 'ascending' : 'descending') : null });
    if (!c.sort) { th.append(c.label); return th; }
    th.append(h('button', { type: 'button', onclick: () => {
      sort = { key: c.key, dir: active && sort?.dir === 'desc' ? 'asc' : 'desc' };
      o.onSort?.(sort); drawHead(); drawBody();
    } }, c.label, icon(active ? (sort?.dir === 'asc' ? 'arrowUp' : 'arrowDown') : 'sort')));
    return th;
  })));

  const drawBody = () => {
    const rows = sorted();
    if (!rows.length) { replace(tbody, h('tr', null, h('td', { colspan: String(o.columns.length), style: { height: 'auto', whiteSpace: 'normal' } }, o.empty || 'No rows'))); return; }
    replace(tbody, rows.map(r => {
      const key = o.rowKey(r);
      const tr = h('tr', { class: o.onRow ? 'clickable' : null, tabindex: o.onRow ? '-1' : null, 'aria-selected': o.selected != null ? String(o.selected === key) : null, 'data-key': String(key) },
        o.columns.map(c => h('td', { class: c.align === 'right' ? 'right' : null, title: c.title ? c.title(r) : null }, c.render ? c.render(r) : /** @type {any} */ (r)[c.key])));
      if (o.onRow) {
        tr.addEventListener('click', (e) => { if (!/** @type {HTMLElement} */ (e.target).closest('button, a, [role=switch]')) o.onRow?.(r); });
        tr.addEventListener('keydown', (e) => {
          if (e.target !== tr) return;
          if (e.key === 'Enter') { e.preventDefault(); o.onRow?.(r); }
          else if (e.key === 'ArrowDown' || e.key === 'j') { e.preventDefault(); /** @type {HTMLElement | null} */ (tr.nextElementSibling)?.focus(); }
          else if (e.key === 'ArrowUp' || e.key === 'k') { e.preventDefault(); /** @type {HTMLElement | null} */ (tr.previousElementSibling)?.focus(); }
        });
      }
      if (o.menu) contextMenu(tr, () => o.menu?.(r) || []);
      return tr;
    }));
    // Roving tabindex: the first row is reachable with Tab, arrows move within.
    const first = /** @type {HTMLElement | null} */ (tbody.querySelector('tr[tabindex]'));
    if (first) first.tabIndex = 0;
  };
  drawHead(); drawBody();
  return wrap;
}
