// @ts-check
/** Global command palette (combobox pattern). Scopes: "all" or "projects". */
import { h, replace, nextId } from '../core/dom.js';
import { icon } from '../core/icons.js';
import { fuzzy } from '../core/format.js';
import { label as keyLabel } from '../core/keys.js';

/** @typedef {{ id: string, label: string, sub?: string, group: string, icon?: string, kbd?: string, run: () => any, keywords?: string }} Command */

let openClose = /** @type {null | (() => void)} */ (null);
export const paletteOpen = () => !!openClose;

/** Render text with matched characters highlighted (safe: built from text nodes). @param {string} text @param {number[]} idx */
function highlight(text, idx) {
  if (!idx.length) return text;
  const set = new Set(idx); const out = []; let buf = '', inMark = false;
  for (let i = 0; i < text.length; i++) {
    const m = set.has(i);
    if (m !== inMark) { if (buf) out.push(inMark ? h('mark', null, buf) : buf); buf = ''; inMark = m; }
    buf += text[i];
  }
  if (buf) out.push(inMark ? h('mark', null, buf) : buf);
  return out;
}

/**
 * @param {{ commands: () => Command[], scope?: 'all'|'projects', placeholder?: string, dynamic?: (q: string) => Command[] }} o
 */
export function openPalette(o) {
  if (openClose) { openClose(); }
  const prev = /** @type {HTMLElement | null} */ (document.activeElement);
  const all = o.commands().filter(c => o.scope !== 'projects' || c.group === 'Projects');
  const listId = nextId('pal');
  const input = h('input', { type: 'text', role: 'combobox', 'aria-expanded': 'true', 'aria-controls': listId, 'aria-autocomplete': 'list', autocomplete: 'off', spellcheck: 'false',
    'aria-label': o.scope === 'projects' ? 'Search projects' : 'Command palette', placeholder: o.placeholder || (o.scope === 'projects' ? 'Search projects by name, path, language…' : 'Type a command or search…') });
  const list = h('div', { class: 'palette-list', id: listId, role: 'listbox' });
  const count = h('span', { class: 'sr-only', 'aria-live': 'polite' });
  /** @type {Command[]} */ let items = []; let sel = 0;
  const draw = () => {
    const q = input.value;
    const scored = all.map(c => { const lab = fuzzy(q, c.label); const sub = fuzzy(q, (c.sub || '') + ' ' + (c.keywords || '')); return { c, score: Math.max(lab.score * 1.2, sub.score * 0.6), idx: lab.score ? lab.idx : [] }; })
      .filter(x => x.score > 0).sort((a, b) => b.score - a.score).slice(0, 60);
    const extra = q.trim() && o.dynamic ? o.dynamic(q.trim()) : [];
    items = [...scored.map(x => x.c), ...extra];
    const marks = new Map(scored.map(x => [x.c, x.idx]));
    sel = Math.min(sel, Math.max(0, items.length - 1));
    replace(list);
    if (!items.length) { list.append(h('div', { class: 'empty compact' }, h('div', { class: 'e-msg' }, `No results for “${q}”`))); }
    let group = '';
    const groups = q.trim() ? null : [...new Set(items.map(c => c.group))];
    const ordered = groups ? groups.flatMap(g => items.filter(c => c.group === g)) : items;
    items = ordered;
    ordered.forEach((c, i) => {
      if (!q.trim() && c.group !== group) { group = c.group; list.append(h('div', { class: 'palette-group caps', role: 'presentation' }, group)); }
      const el = h('div', { class: 'palette-item', role: 'option', id: `${listId}-${i}`, 'aria-selected': String(i === sel) },
        icon(c.icon || 'chevronRight'), h('span', { class: 'ellipsis' }, highlight(c.label, marks.get(c) || [])),
        c.sub ? h('span', { class: 'sub grow' }, c.sub) : h('span', { class: 'grow' }),
        q.trim() ? h('span', { class: 'badge outline' }, c.group) : null, c.kbd ? h('kbd', { class: 'kbd' }, keyLabel(c.kbd)) : null);
      el.addEventListener('mousemove', () => { if (sel !== i) { sel = i; syncSel(); } });
      el.addEventListener('click', () => runAt(i));
      list.append(el);
    });
    input.setAttribute('aria-activedescendant', items.length ? `${listId}-${sel}` : '');
    count.textContent = `${items.length} result${items.length === 1 ? '' : 's'}`;
  };
  const syncSel = () => {
    list.querySelectorAll('.palette-item').forEach((el, i) => el.setAttribute('aria-selected', String(i === sel)));
    input.setAttribute('aria-activedescendant', `${listId}-${sel}`);
    document.getElementById(`${listId}-${sel}`)?.scrollIntoView({ block: 'nearest' });
  };
  const runAt = (/** @type {number} */ i) => { const c = items[i]; close(false); c?.run(); };
  input.addEventListener('input', () => { sel = 0; draw(); });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown') { e.preventDefault(); sel = Math.min(items.length - 1, sel + 1); syncSel(); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); sel = Math.max(0, sel - 1); syncSel(); }
    else if (e.key === 'Enter') { e.preventDefault(); runAt(sel); }
    else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(true); }
    else if (e.key === 'Tab') e.preventDefault();
  });
  const box = h('div', { class: 'palette', role: 'dialog', 'aria-modal': 'true', 'aria-label': input.getAttribute('aria-label') },
    h('div', { class: 'palette-input' }, icon(o.scope === 'projects' ? 'projects' : 'search'), input, o.scope === 'projects' ? h('span', { class: 'badge palette-scope' }, 'Projects') : null),
    list, count,
    h('div', { class: 'palette-foot' }, h('span', null, h('kbd', { class: 'kbd' }, '↑↓'), ' navigate'), h('span', null, h('kbd', { class: 'kbd' }, '↵'), ' open'), h('span', null, h('kbd', { class: 'kbd' }, 'esc'), ' close')));
  const ov = h('div', { class: 'overlay', style: { paddingTop: '14vh' } }, box);
  ov.addEventListener('mousedown', (e) => { if (e.target === ov) close(true); });
  /** @param {boolean} restore */
  function close(restore) { ov.remove(); openClose = null; if (restore) prev?.focus?.(); }
  openClose = () => close(false);
  document.body.append(ov);
  draw(); input.focus();
}
