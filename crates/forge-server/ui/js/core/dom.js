// @ts-check
/**
 * DOM construction. This module is also the UI's XSS boundary: every string child
 * becomes a Text node (textContent semantics). There is no innerHTML anywhere in the
 * frontend — project names, commit messages, process names and plugin output are
 * untrusted input.
 */

/** @typedef {Node | string | number | boolean | null | undefined | Array<any>} Child */
/** @typedef {Record<string, any>} Attrs */

const SVG_NS = 'http://www.w3.org/2000/svg';

/**
 * @param {Element} el
 * @param {Attrs | null | undefined} attrs
 */
function applyAttrs(el, attrs) {
  if (!attrs) return;
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === 'class') el.setAttribute('class', Array.isArray(v) ? v.filter(Boolean).join(' ') : String(v));
    else if (k === 'style' && typeof v === 'object') Object.assign(/** @type {HTMLElement} */ (el).style, v);
    else if (k === 'dataset' && typeof v === 'object') Object.assign(/** @type {HTMLElement} */ (el).dataset, v);
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k === 'value' && 'value' in el) /** @type {any} */ (el).value = v;
    else if (k === 'checked' && 'checked' in el) /** @type {any} */ (el).checked = !!v;
    else if (k === 'ref' && typeof v === 'function') v(el);
    else el.setAttribute(k, v === true ? '' : String(v));
  }
}

/** @param {Node} el @param {Child[]} kids */
export function append(el, ...kids) {
  for (const k of kids.flat(Infinity)) {
    if (k == null || k === false || k === true) continue;
    el.appendChild(k instanceof Node ? k : document.createTextNode(String(k)));
  }
  return el;
}

/**
 * Create an HTML element.
 * @template {keyof HTMLElementTagNameMap} K
 * @param {K} tag @param {Attrs | null} [attrs] @param {...Child} kids
 * @returns {HTMLElementTagNameMap[K]}
 */
export function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  applyAttrs(el, attrs);
  append(el, kids);
  return el;
}

/**
 * Create an SVG element.
 * @param {string} tag @param {Attrs | null} [attrs] @param {...Child} kids
 * @returns {SVGElement}
 */
export function s(tag, attrs, ...kids) {
  const el = /** @type {SVGElement} */ (document.createElementNS(SVG_NS, tag));
  applyAttrs(el, attrs);
  append(el, kids);
  return el;
}

/** @template {Node} T @param {T} el @returns {T} */
export function clear(el) { while (el.firstChild) el.removeChild(el.firstChild); return el; }

/** @param {Node} el @param {...Child} kids */
export function replace(el, ...kids) { clear(el); return append(el, ...kids); }

/** @param {string} sel @param {ParentNode} [root] @returns {HTMLElement | null} */
export const $ = (sel, root = document) => root.querySelector(sel);
/** @param {string} sel @param {ParentNode} [root] @returns {HTMLElement[]} */
export const $$ = (sel, root = document) => /** @type {HTMLElement[]} */ ([...root.querySelectorAll(sel)]);

let uid = 0;
/** @param {string} [prefix] */
export const nextId = (prefix = 'f') => `${prefix}-${++uid}`;

/** Visually hidden live region announcements for screen readers. */
export function announce(/** @type {string} */ msg) {
  const r = document.getElementById('sr-live');
  if (r) { r.textContent = ''; setTimeout(() => { r.textContent = msg; }, 30); }
}
