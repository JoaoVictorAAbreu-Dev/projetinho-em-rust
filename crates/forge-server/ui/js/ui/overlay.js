// @ts-check
/** Overlays: tooltip, popover/select/menu, dialog/confirm, drawer, toast. All keyboard-operable. */
import { h, nextId, replace, announce } from '../core/dom.js';
import { icon } from '../core/icons.js';
import { label as keyLabel } from '../core/keys.js';

/** @typedef {import('../core/dom.js').Child} Child */

// ------------------------------------------------------------------ tooltip
let tipEl = /** @type {HTMLElement | null} */ (null);
let tipTimer = 0;
/** Attach a tooltip (hover after delay, focus immediately). @param {HTMLElement} el @param {string} text @param {string} [kbd] */
export function tooltip(el, text, kbd) {
  if (!text) return el;
  el.dataset.tip = text;
  const show = (/** @type {number} */ delay) => {
    clearTimeout(tipTimer);
    tipTimer = window.setTimeout(() => {
      if (!el.isConnected) return;
      hideTip();
      tipEl = h('div', { class: 'tooltip', role: 'tooltip' }, text, kbd ? h('kbd', { class: 'kbd' }, keyLabel(kbd)) : null);
      document.body.append(tipEl);
      place(tipEl, el.getBoundingClientRect(), 'below');
    }, delay);
  };
  el.addEventListener('mouseenter', () => show(450));
  el.addEventListener('focus', () => { if (el.matches(':focus-visible')) show(0); });
  for (const ev of ['mouseleave', 'blur', 'mousedown', 'keydown']) el.addEventListener(ev, hideTip);
  return el;
}
export function hideTip() { clearTimeout(tipTimer); tipEl?.remove(); tipEl = null; }

/** Position a fixed element near an anchor rect, flipping to stay on screen. @param {HTMLElement} el @param {DOMRect | {left:number,top:number,right:number,bottom:number,width:number,height:number}} a @param {'below'|'right'|'point'} [pref] */
export function place(el, a, pref = 'below') {
  const r = el.getBoundingClientRect(); const vw = innerWidth, vh = innerHeight, m = 6;
  let x = pref === 'right' ? a.right + m : a.left, y = pref === 'right' ? a.top : a.bottom + m;
  if (pref === 'below' && el.classList.contains('tooltip')) x = a.left + a.width / 2 - r.width / 2;
  if (x + r.width > vw - 8) x = Math.max(8, (pref === 'right' ? a.left - r.width - m : a.right - r.width));
  if (y + r.height > vh - 8) y = Math.max(8, a.top - r.height - m);
  el.style.left = Math.max(8, x) + 'px'; el.style.top = y + 'px';
}

// ------------------------------------------------------------------ popover menus
/** @typedef {{ label: string, icon?: string, hint?: string, danger?: boolean, disabled?: boolean, checked?: boolean, onSelect?: () => any } | 'sep' | { group: string }} MenuItem */

let openMenu = /** @type {null | (() => void)} */ (null);

/**
 * Open a keyboard-navigable menu anchored to a rect.
 * @param {DOMRect | {left:number,top:number,right:number,bottom:number,width:number,height:number}} anchor @param {MenuItem[]} items
 * @param {{ label?: string, returnFocus?: HTMLElement | null, role?: 'menu'|'listbox', minWidth?: number }} [o]
 */
export function menu(anchor, items, o = {}) {
  openMenu?.();
  const role = o.role || 'menu';
  const itemRole = role === 'menu' ? 'menuitem' : 'option';
  const pop = h('div', { class: 'popover', role, 'aria-label': o.label || 'Menu', tabindex: '-1', style: o.minWidth ? { minWidth: o.minWidth + 'px' } : null });
  /** @type {{ el: HTMLElement, item: any }[]} */ const entries = [];
  for (const it of items) {
    if (it === 'sep') { pop.append(h('div', { class: 'menu-sep', role: 'separator' })); continue; }
    if ('group' in it) { pop.append(h('div', { class: 'menu-label caps' }, it.group)); continue; }
    const el = h('div', { class: ['menu-item', it.danger && 'danger'].filter(Boolean).join(' '), role: itemRole, 'aria-disabled': it.disabled ? 'true' : null,
      'aria-checked': it.checked == null ? null : String(it.checked), 'aria-selected': role === 'listbox' ? String(!!it.checked) : null, tabindex: '-1' },
      it.checked != null ? icon('check', { class: 'check' }) : it.icon ? icon(it.icon) : null,
      h('span', { class: 'grow ellipsis' }, it.label), it.hint ? h('span', { class: 'hint' }, it.hint) : null);
    if (it.checked === false) /** @type {any} */ (el.firstChild).style.visibility = 'hidden';
    el.addEventListener('click', () => { if (it.disabled) return; close(); it.onSelect?.(); });
    el.addEventListener('mousemove', () => focusAt(entries.findIndex(e => e.el === el)));
    entries.push({ el, item: it }); pop.append(el);
  }
  let idx = -1;
  const enabled = () => entries.map((e, i) => [e, i]).filter(([e]) => !/** @type {any} */ (e).item.disabled).map(([, i]) => /** @type {number} */ (i));
  const focusAt = (/** @type {number} */ i) => { if (i < 0) return; entries[idx]?.el.classList.remove('active'); idx = i; entries[i].el.classList.add('active'); entries[i].el.focus({ preventScroll: true }); entries[i].el.scrollIntoView({ block: 'nearest' }); };
  const onKey = (/** @type {KeyboardEvent} */ e) => {
    const en = enabled(); const pos = en.indexOf(idx);
    if (e.key === 'ArrowDown') { e.preventDefault(); focusAt(en[(pos + 1) % en.length]); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); focusAt(en[(pos - 1 + en.length) % en.length]); }
    else if (e.key === 'Home') { e.preventDefault(); focusAt(en[0]); }
    else if (e.key === 'End') { e.preventDefault(); focusAt(en[en.length - 1]); }
    else if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); entries[idx]?.el.click(); }
    else if (e.key === 'Escape' || e.key === 'Tab') { e.preventDefault(); e.stopPropagation(); close(); }
    else if (e.key.length === 1) { const k = e.key.toLowerCase(); const hit = en.find(i => i > idx && entries[i].item.label.toLowerCase().startsWith(k)) ?? en.find(i => entries[i].item.label.toLowerCase().startsWith(k)); if (hit != null) focusAt(hit); }
  };
  const outside = (/** @type {MouseEvent} */ e) => { if (!pop.contains(/** @type {Node} */ (e.target))) close(); };
  function close() {
    pop.remove(); document.removeEventListener('mousedown', outside, true); window.removeEventListener('blur', close);
    if (openMenu === close) openMenu = null;
    o.returnFocus?.focus();
  }
  pop.addEventListener('keydown', onKey);
  document.body.append(pop);
  place(pop, anchor);
  setTimeout(() => document.addEventListener('mousedown', outside, true), 0);
  window.addEventListener('blur', close);
  openMenu = close;
  const checked = entries.findIndex(e => e.item.checked);
  focusAt(checked >= 0 ? checked : enabled()[0] ?? -1);
  if (idx < 0) pop.focus();
  return close;
}

/** Right-click / keyboard (Shift+F10, ContextMenu key) context menu for an element.
 * @param {HTMLElement} el @param {() => MenuItem[]} items */
export function contextMenu(el, items) {
  el.addEventListener('contextmenu', (e) => { e.preventDefault(); menu({ left: e.clientX, top: e.clientY, right: e.clientX, bottom: e.clientY, width: 0, height: 0 }, items(), { returnFocus: el }); });
  el.addEventListener('keydown', (e) => { if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) { e.preventDefault(); menu(el.getBoundingClientRect(), items(), { returnFocus: el }); } });
  return el;
}

/**
 * Select (button + listbox popover). Keyboard: Enter/Space/ArrowDown open, type-ahead inside.
 * @param {{ options: {value: string, label: string, hint?: string}[], value: string, onChange: (v: string) => void, label: string, width?: string, prefix?: string, id?: string }} o
 */
export function Select(o) {
  let value = o.value;
  const valEl = h('span', { class: 'value' });
  const btn = h('button', { type: 'button', id: o.id, class: 'btn select-btn', 'aria-haspopup': 'listbox', 'aria-label': o.label, style: o.width ? { width: o.width } : null },
    valEl, icon('chevronDown', { class: 'chev' }));
  const sync = () => { const opt = o.options.find(x => x.value === value); valEl.textContent = (o.prefix ? o.prefix + ' ' : '') + (opt?.label ?? value); };
  sync();
  const open = () => menu(btn.getBoundingClientRect(), o.options.map(opt => ({ label: opt.label, hint: opt.hint, checked: opt.value === value,
    onSelect: () => { value = opt.value; sync(); o.onChange(value); } })), { label: o.label, returnFocus: btn, role: 'listbox', minWidth: btn.offsetWidth });
  btn.addEventListener('click', open);
  btn.addEventListener('keydown', (e) => { if (e.key === 'ArrowDown') { e.preventDefault(); open(); } });
  return btn;
}

// ------------------------------------------------------------------ dialogs
const FOCUSABLE = 'button:not([disabled]), [href], input:not([disabled]), select, textarea, [tabindex]:not([tabindex="-1"])';

/** @param {HTMLElement} root @param {KeyboardEvent} e */
function trapTab(root, e) {
  if (e.key !== 'Tab') return;
  const f = /** @type {HTMLElement[]} */ ([...root.querySelectorAll(FOCUSABLE)]).filter(x => x.offsetParent !== null);
  if (!f.length) return;
  const first = f[0], last = f[f.length - 1];
  if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
  else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
}

/** Is a modal surface open (used to suspend global shortcuts)? */
export const modalOpen = () => !!document.querySelector('.overlay');

/**
 * Modal dialog with focus trap, Esc to close and focus restoration.
 * Actions return true (or a promise of true) to close.
 * @param {{ title: string, body: Child, actions?: { label: string, variant?: string, onClick: () => any, icon?: string }[], size?: 'md'|'lg', onClose?: () => void, initialFocus?: string }} o
 */
export function dialog(o) {
  const prev = /** @type {HTMLElement | null} */ (document.activeElement);
  const tid = nextId('dlg');
  const errBox = h('div');
  const box = h('div', { class: ['dialog', o.size === 'lg' && 'lg'].filter(Boolean).join(' '), role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': tid });
  const ov = h('div', { class: 'overlay' }, box);
  const close = () => { ov.remove(); document.removeEventListener('keydown', onKey, true); o.onClose?.(); prev?.focus?.(); };
  const onKey = (/** @type {KeyboardEvent} */ e) => {
    if (e.key === 'Escape' && !document.querySelector('.popover')) { e.preventDefault(); e.stopPropagation(); close(); }
    else trapTab(box, e);
  };
  const actions = (o.actions || []).map(a => {
    const b = h('button', { type: 'button', class: ['btn', a.variant && a.variant !== 'secondary' && a.variant].filter(Boolean).join(' ') }, a.icon ? icon(a.icon) : null, a.label);
    b.addEventListener('click', async () => {
      replace(errBox);
      b.dataset.state = 'loading';
      try { const r = await a.onClick(); delete b.dataset.state; if (r) close(); }
      catch (e) { b.dataset.state = 'error'; setTimeout(() => delete b.dataset.state, 1200);
        replace(errBox, h('div', { class: 'banner err', role: 'alert' }, icon('alertCircle'), h('div', { class: 'b-body' }, /** @type {Error} */ (e).message))); }
    });
    return b;
  });
  box.append(
    h('div', { class: 'dialog-head' }, h('h2', { id: tid, class: 'grow' }, o.title), h('button', { type: 'button', class: 'btn ghost icon-btn sm', 'aria-label': 'Close', onclick: close }, icon('x'))),
    h('div', { class: 'dialog-body' }, errBox, o.body),
    h('div', { class: 'dialog-foot' }, h('button', { type: 'button', class: 'btn ghost', onclick: close }, actions.length ? 'Cancel' : 'Close'), actions));
  ov.addEventListener('mousedown', (e) => { if (e.target === ov) close(); });
  document.addEventListener('keydown', onKey, true);
  document.body.append(ov);
  const first = (o.initialFocus && /** @type {HTMLElement} */ (box.querySelector(o.initialFocus))) || box.querySelector('.dialog-body ' + FOCUSABLE) || actions[actions.length - 1] || box;
  setTimeout(() => /** @type {HTMLElement} */ (first).focus(), 0);
  return { close, box };
}

/** Confirmation dialog. Resolves true only if confirmed. @param {{ title: string, message: Child, confirmLabel?: string, danger?: boolean }} o @returns {Promise<boolean>} */
export function confirm(o) {
  return new Promise((resolve) => {
    let done = false;
    dialog({ title: o.title, body: h('div', null, o.message), onClose: () => { if (!done) resolve(false); },
      actions: [{ label: o.confirmLabel || 'Confirm', variant: o.danger ? 'danger' : 'primary', onClick: () => { done = true; resolve(true); return true; } }] });
  });
}

/** Side drawer. @param {{ title: Child, body: Child, actions?: Child[], onClose?: () => void, label: string }} o */
export function drawer(o) {
  const prev = /** @type {HTMLElement | null} */ (document.activeElement);
  const panel = h('aside', { class: 'drawer', role: 'dialog', 'aria-modal': 'true', 'aria-label': o.label },
    h('div', { class: 'drawer-head' }, h('h2', { class: 'grow' }, o.title), ...(o.actions || []), h('button', { type: 'button', class: 'btn ghost icon-btn sm', 'aria-label': 'Close', onclick: () => close() }, icon('x'))),
    h('div', { class: 'drawer-body' }, o.body));
  const ov = h('div', { class: 'overlay drawer-overlay' }, panel);
  const onKey = (/** @type {KeyboardEvent} */ e) => { if (e.key === 'Escape' && !document.querySelector('.popover')) { e.stopPropagation(); close(); } else trapTab(panel, e); };
  function close() { ov.remove(); document.removeEventListener('keydown', onKey, true); o.onClose?.(); prev?.focus?.(); }
  ov.addEventListener('mousedown', (e) => { if (e.target === ov) close(); });
  document.addEventListener('keydown', onKey, true);
  document.body.append(ov);
  setTimeout(() => /** @type {HTMLElement | null} */ (panel.querySelector(FOCUSABLE))?.focus(), 0);
  return { close, panel };
}

// ------------------------------------------------------------------ toasts
/** @param {{ title: string, message?: string, kind?: 'info'|'ok'|'warn'|'err', action?: { label: string, onClick: () => void }, timeout?: number }} o */
export function toast(o) {
  const root = document.getElementById('toasts'); if (!root) return;
  const kind = o.kind || 'info';
  const t = h('div', { class: `toast ${kind}`, role: kind === 'err' ? 'alert' : 'status' },
    icon({ info: 'info', ok: 'checkCircle', warn: 'alert', err: 'alertCircle' }[kind]),
    h('div', { class: 'grow' }, h('div', { class: 't-title' }, o.title), o.message ? h('div', { class: 't-msg' }, o.message) : null),
    o.action ? h('button', { type: 'button', class: 'btn sm', onclick: () => { o.action?.onClick(); t.remove(); } }, o.action.label) : null,
    h('button', { type: 'button', class: 'btn ghost icon-btn sm', 'aria-label': 'Dismiss', onclick: () => t.remove() }, icon('x')));
  root.append(t);
  while (root.children.length > 4) root.firstChild?.remove();
  announce(`${o.title}. ${o.message || ''}`);
  let left = o.timeout ?? (kind === 'err' ? 9000 : 4500);
  let timer = window.setTimeout(() => t.remove(), left);
  t.addEventListener('mouseenter', () => clearTimeout(timer));
  t.addEventListener('mouseleave', () => { timer = window.setTimeout(() => t.remove(), 2500); });
}

/** Run an action, toasting failures. @template T @param {string} what @param {() => Promise<T>} fn @param {string} [ok] @returns {Promise<T>} */
export async function act(what, fn, ok) {
  try { const r = await fn(); if (ok) toast({ title: ok, kind: 'ok' }); return r; }
  catch (e) { toast({ title: `${what} failed`, message: /** @type {Error} */ (e).message, kind: 'err' }); throw e; }
}
