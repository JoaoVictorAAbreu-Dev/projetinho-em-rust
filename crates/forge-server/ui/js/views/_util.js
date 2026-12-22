// @ts-check
/** Helpers shared by views. */
import { h, replace } from '../core/dom.js';

/**
 * A region that re-renders when any of `keys` change in the store.
 * Rendering errors are contained to the region (local error boundary).
 * @param {any} ctx @param {string[]} keys @param {() => any} render @param {Record<string, any>} [attrs]
 */
export function region(ctx, keys, render, attrs) {
  const el = h('div', { class: 'region', ...(attrs || {}) });
  const draw = () => {
    try { replace(el, render()); }
    catch (e) { console.error(e); replace(el, h('div', { class: 'banner err', role: 'alert' }, 'This section failed to render: ' + /** @type {Error} */ (e).message)); }
  };
  draw();
  if (keys.length) ctx.on(keys, draw);
  return Object.assign(el, { redraw: draw });
}

/** Debounce. @param {(...a: any[]) => void} fn @param {number} ms */
export function debounce(fn, ms) { let t = 0; return (/** @type {any[]} */ ...a) => { clearTimeout(t); t = window.setTimeout(() => fn(...a), ms); }; }

/** Language → stable chart color (GitHub-like hues where well known, palette otherwise). */
const LANG = { Rust: '#dea584', TypeScript: '#3178c6', JavaScript: '#e6c840', Python: '#4b8bbe', Go: '#00add8', Java: '#b07219', Kotlin: '#a97bff', Ruby: '#cc342d', PHP: '#777bb4',
  C: '#8a8a8a', 'C++': '#f34b7d', 'C#': '#3fa34d', Swift: '#f05138', Dart: '#00b4ab', Shell: '#89e051', HTML: '#e34c26', CSS: '#7d5bbe', Vue: '#41b883', Svelte: '#ff3e00', SQL: '#e38c00', Lua: '#6c7fd8', Zig: '#ec915c', Elixir: '#8e6bb8' };
const PAL = ['var(--c1)', 'var(--c2)', 'var(--c3)', 'var(--c4)', 'var(--c5)', 'var(--c6)'];
/** @param {string} name @param {number} [i] */
export const langColor = (name, i = 0) => /** @type {any} */ (LANG)[name] || PAL[i % PAL.length];
export const series = (/** @type {number} */ i) => PAL[i % PAL.length];
