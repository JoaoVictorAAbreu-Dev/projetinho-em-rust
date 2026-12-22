// @ts-check
/**
 * FORGE component library. Each factory returns a DOM element (or a small handle).
 * Conventions: async handlers drive [data-state] = loading → success | error; status is
 * always conveyed by icon + text, never color alone; every control has an accessible name.
 */
import { h, s, nextId, replace } from '../core/dom.js';
import { icon } from '../core/icons.js';
import { label as keyLabel } from '../core/keys.js';
import { healthTone } from '../core/format.js';
import { tooltip } from './overlay.js';

/** @typedef {import('../core/dom.js').Child} Child */

/**
 * Run an async action with loading/success/error feedback on a control.
 * @param {HTMLElement} el @param {() => any} fn
 */
export async function withFeedback(el, fn) {
  if (el.dataset.state === 'loading') return;
  const r = fn();
  if (!(r instanceof Promise)) return r;
  el.dataset.state = 'loading'; el.setAttribute('aria-busy', 'true');
  try {
    const v = await r;
    el.dataset.state = 'success';
    setTimeout(() => { if (el.dataset.state === 'success') delete el.dataset.state; }, 900);
    return v;
  } catch (e) {
    el.dataset.state = 'error';
    setTimeout(() => { if (el.dataset.state === 'error') delete el.dataset.state; }, 1200);
    throw e;
  } finally { el.removeAttribute('aria-busy'); }
}

/**
 * @param {{ label?: Child, icon?: string, variant?: 'primary'|'secondary'|'ghost'|'danger', size?: 'sm'|'md',
 *   onClick?: (e: MouseEvent) => any, disabled?: boolean, title?: string, kbd?: string, type?: string, attrs?: Record<string, any> }} o
 */
export function Button(o) {
  const el = h('button', {
    type: o.type || 'button', class: ['btn', o.variant && o.variant !== 'secondary' && o.variant, o.size === 'sm' && 'sm'].filter(Boolean).join(' '),
    disabled: o.disabled, ...(o.attrs || {}),
  }, o.icon ? icon(o.icon) : null, o.label, o.kbd ? Kbd(o.kbd) : null);
  if (o.title) tooltip(el, o.title, o.kbd);
  if (o.onClick) el.addEventListener('click', (e) => { withFeedback(el, () => o.onClick?.(e))?.catch?.(() => {}); });
  return el;
}

/** Icon-only button: requires an accessible label (also shown as tooltip).
 * @param {{ icon: string, label: string, onClick?: (e: MouseEvent) => any, kbd?: string, size?: 'sm'|'md', variant?: 'ghost'|'secondary'|'danger', pressed?: boolean, count?: number, disabled?: boolean, attrs?: Record<string, any> }} o */
export function IconButton(o) {
  const el = h('button', {
    type: 'button', class: ['btn', 'icon-btn', o.variant || 'ghost', o.size === 'sm' && 'sm'].filter(Boolean).join(' '),
    'aria-label': o.label, 'aria-pressed': o.pressed == null ? null : String(o.pressed), disabled: o.disabled, ...(o.attrs || {}),
  }, icon(o.icon), o.count ? h('span', { class: 'count', 'aria-hidden': 'true' }, o.count > 99 ? '99+' : o.count) : null);
  tooltip(el, o.label, o.kbd);
  if (o.onClick) el.addEventListener('click', (e) => { withFeedback(el, () => o.onClick?.(e))?.catch?.(() => {}); });
  return el;
}

/** @param {string} spec */
export const Kbd = (spec) => h('kbd', { class: 'kbd' }, keyLabel(spec));

/**
 * Text input with optional label/hint/error (field wrapper when label given).
 * @param {{ label?: string, value?: string|number, placeholder?: string, type?: string, hint?: string, error?: string,
 *   mono?: boolean, onInput?: (v: string, e: Event) => void, onChange?: (v: string) => void, onEnter?: (v: string) => void,
 *   id?: string, width?: string, autofocus?: boolean, disabled?: boolean, attrs?: Record<string, any> }} o
 */
export function Input(o) {
  const id = o.id || nextId('in');
  const input = h('input', {
    id, class: ['input', o.mono && 'mono'].filter(Boolean).join(' '), type: o.type || 'text', value: o.value ?? '', placeholder: o.placeholder,
    'aria-invalid': o.error ? 'true' : null, 'aria-describedby': o.hint || o.error ? id + '-d' : null, disabled: o.disabled,
    style: o.width ? { width: o.width } : null, autofocus: o.autofocus, spellcheck: 'false', autocomplete: 'off', ...(o.attrs || {}),
  });
  if (o.onInput) input.addEventListener('input', (e) => o.onInput?.(input.value, e));
  if (o.onChange) input.addEventListener('change', () => o.onChange?.(input.value));
  if (o.onEnter) input.addEventListener('keydown', (e) => { if (e.key === 'Enter') o.onEnter?.(input.value); });
  if (!o.label) return input;
  return h('div', { class: 'field' }, h('label', { for: id }, o.label), input,
    o.error ? h('div', { class: 'error', id: id + '-d', role: 'alert' }, icon('alertCircle', { size: 12 }), o.error) : o.hint ? h('div', { class: 'hint', id: id + '-d' }, o.hint) : null);
}

/** @param {{ placeholder?: string, value?: string, onInput: (v: string) => void, kbd?: string, label?: string, id?: string, width?: string }} o */
export function SearchField(o) {
  const input = h('input', { id: o.id, class: 'input', type: 'search', placeholder: o.placeholder || 'Search…', value: o.value || '', 'aria-label': o.label || o.placeholder || 'Search', spellcheck: 'false', autocomplete: 'off' });
  let t = 0;
  input.addEventListener('input', () => { clearTimeout(t); t = window.setTimeout(() => o.onInput(input.value), 80); });
  input.addEventListener('keydown', (e) => { if (e.key === 'Escape' && input.value) { e.stopPropagation(); input.value = ''; o.onInput(''); } });
  return h('div', { class: 'search-field', style: o.width ? { width: o.width } : null }, icon('search'), input, o.kbd ? Kbd(o.kbd) : null);
}

/** @param {{ checked: boolean, onChange: (v: boolean) => any, label: string, hideLabel?: boolean, disabled?: boolean, hint?: string }} o */
export function Switch(o) {
  const btn = h('button', { type: 'button', class: 'switch', role: 'switch', 'aria-checked': String(o.checked), 'aria-label': o.hideLabel ? o.label : null, disabled: o.disabled });
  btn.addEventListener('click', async (e) => {
    e.stopPropagation();
    const next = btn.getAttribute('aria-checked') !== 'true';
    btn.setAttribute('aria-checked', String(next));
    try { await o.onChange(next); } catch { btn.setAttribute('aria-checked', String(!next)); }
  });
  if (o.hideLabel) return btn;
  const id = nextId('sw');
  btn.setAttribute('aria-labelledby', id);
  return h('div', { class: 'switch-row' }, btn, h('div', { class: 'col', style: { gap: '0' } }, h('span', { id }, o.label), o.hint ? h('span', { class: 'subtle xs' }, o.hint) : null));
}

/** Segmented control (single choice). @param {{ options: {value: string, label: string, icon?: string}[], value: string, onChange: (v: string) => void, label: string }} o */
export function Segmented(o) {
  const el = h('div', { class: 'segmented', role: 'group', 'aria-label': o.label });
  const draw = (/** @type {string} */ v) => replace(el, o.options.map(opt => h('button', {
    type: 'button', 'aria-pressed': String(opt.value === v), onclick: () => { draw(opt.value); o.onChange(opt.value); },
  }, opt.icon ? icon(opt.icon) : null, opt.label)));
  draw(o.value);
  return el;
}

/**
 * Accessible tabs (roving focus with arrow keys).
 * @param {{ tabs: {id: string, label: string, count?: number|null}[], value: string, onChange: (id: string) => void, label: string }} o
 */
export function Tabs(o) {
  const list = h('div', { class: 'tabs', role: 'tablist', 'aria-label': o.label });
  for (const t of o.tabs) {
    const sel = t.id === o.value;
    const b = h('button', { type: 'button', class: 'tab', role: 'tab', id: 'tab-' + t.id, 'aria-selected': String(sel), tabindex: sel ? '0' : '-1', onclick: () => o.onChange(t.id) },
      t.label, t.count != null ? h('span', { class: 'count' }, t.count) : null);
    b.addEventListener('keydown', (e) => {
      const i = o.tabs.findIndex(x => x.id === t.id);
      const n = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0;
      if (n) { e.preventDefault(); const nx = o.tabs[(i + n + o.tabs.length) % o.tabs.length]; o.onChange(nx.id); setTimeout(() => document.getElementById('tab-' + nx.id)?.focus(), 0); }
    });
    list.append(b);
  }
  return list;
}

/** @param {Child} text @param {'ok'|'warn'|'err'|'info'|'accent'|'neutral'|'outline'} [tone] @param {string} [ico] */
export const Badge = (text, tone = 'neutral', ico) => h('span', { class: `badge ${tone}` }, ico ? icon(ico) : null, text);

/** @param {string} text @param {string} [color] */
export const Chip = (text, color) => h('span', { class: 'chip' }, color ? h('span', { class: 'swatch', style: { background: color } }) : null, text);

/** Status meta: icon shape differs per state so meaning survives without color. */
const STATUS = {
  succeeded: ['checkCircle', 'ok', 'Succeeded'], ok: ['checkCircle', 'ok', 'Healthy'], running: ['circleDashed', 'info', 'Running'],
  queued: ['clock', 'neutral', 'Queued'], failed: ['xCircle', 'err', 'Failed'], error: ['xCircle', 'err', 'Error'],
  timeout: ['timer', 'err', 'Timed out'], cancelled: ['minusCircle', 'neutral', 'Cancelled'], interrupted: ['pauseCircle', 'warn', 'Interrupted'],
  skipped: ['minusCircle', 'neutral', 'Skipped'], enabled: ['checkCircle', 'info', 'Enabled'], disabled: ['minusCircle', 'neutral', 'Disabled'],
  installed: ['package', 'neutral', 'Installed'], discovered: ['package', 'neutral', 'Discovered'], crashed: ['xCircle', 'err', 'Crashed'],
  quarantined: ['shield', 'err', 'Quarantined'], incompatible: ['alert', 'warn', 'Incompatible'], tampered: ['alert', 'err', 'Tampered'],
  blocked: ['lock', 'warn', 'Blocked'], restarting: ['refresh', 'warn', 'Restarting'], warning: ['alert', 'warn', 'Warning'],
  critical: ['alertCircle', 'err', 'Critical'], info: ['info', 'info', 'Info'], active: ['alertCircle', 'warn', 'Active'], resolved: ['checkCircle', 'ok', 'Resolved'],
};
/** @param {string} state @param {string} [text] */
export function Status(state, text) {
  const [ico, tone, lbl] = /** @type {any} */ (STATUS)[state] || ['circleDashed', 'neutral', state];
  const el = h('span', { class: `status ${tone}-fg`, title: text || lbl }, icon(ico, { class: state === 'running' ? 'spin-slow' : '' }), h('span', { style: { color: 'var(--fg-muted)' } }, text || lbl));
  if (tone === 'neutral') el.style.color = 'var(--fg-subtle)';
  return el;
}
/** @param {string} state */
export function StatusBadge(state) {
  const [ico, tone, lbl] = /** @type {any} */ (STATUS)[state] || ['circleDashed', 'neutral', state];
  return Badge(lbl, tone, ico);
}

/** @param {{ title: Child, sub?: Child, actions?: Child[], body?: Child, flush?: boolean, foot?: Child, id?: string, class?: string, label?: string }} o */
export function Panel(o) {
  const hid = nextId('ph');
  return h('section', { class: ['panel', o.class].filter(Boolean).join(' '), id: o.id, 'aria-labelledby': hid },
    h('header', { class: 'panel-head' }, h('div', { class: 'col', style: { gap: '0' } }, h('h2', { id: hid }, o.title), o.sub ? h('span', { class: 'sub' }, o.sub) : null),
      h('div', { class: 'spacer' }), ...(o.actions || [])),
    h('div', { class: ['panel-body', o.flush && 'flush'].filter(Boolean).join(' ') }, o.body), o.foot ? h('footer', { class: 'panel-foot' }, o.foot) : null);
}

/**
 * Metric card. Pass `spark` (an element) for a trend; `onClick` makes it a button.
 * @param {{ label: string, icon?: string, value: Child, unit?: string, sub?: Child, tone?: 'ok'|'warn'|'err'|null, spark?: Node | null, onClick?: () => void, id?: string, title?: string }} o
 */
export function MetricCard(o) {
  const el = h(o.onClick ? 'button' : 'div', { class: 'metric', 'data-tone': o.tone || null, id: o.id, type: o.onClick ? 'button' : null, onclick: o.onClick, title: o.title },
    h('div', { class: 'm-label' }, o.icon ? icon(o.icon) : null, o.label),
    h('div', { class: 'm-value' }, h('span', { class: 'v' }, o.value), o.unit ? h('span', { class: 'm-unit' }, o.unit) : null),
    h('div', { class: 'm-sub' }, o.sub ?? ''), o.spark ? h('div', { class: 'm-spark' }, o.spark) : null);
  return el;
}

/** @param {{ value: number, max?: number, tone?: 'ok'|'warn'|'err'|'neutral'|null, label: string, width?: string }} o */
export function Meter(o) {
  const p = Math.max(0, Math.min(100, (o.value / (o.max || 100)) * 100));
  return h('div', { class: ['meter', o.tone].filter(Boolean).join(' '), role: 'meter', 'aria-label': o.label, 'aria-valuenow': String(Math.round(p)), 'aria-valuemin': '0', 'aria-valuemax': '100', style: o.width ? { width: o.width } : null },
    h('i', { style: { width: p + '%' } }));
}

/** Project health ring (score + tone + accessible text). @param {number} score */
export function HealthRing(score) {
  const tone = healthTone(score); const r = 15, c = 2 * Math.PI * r;
  return h('div', { class: 'health-ring', role: 'img', 'aria-label': `Health ${score} of 100 (${tone === 'ok' ? 'good' : tone === 'warn' ? 'fair' : 'poor'})`, title: `Health ${score}/100` },
    s('svg', { viewBox: '0 0 36 36' },
      s('circle', { cx: 18, cy: 18, r, fill: 'none', stroke: 'var(--bg-active)', 'stroke-width': 3 }),
      s('circle', { cx: 18, cy: 18, r, fill: 'none', stroke: `var(--${tone})`, 'stroke-width': 3, 'stroke-linecap': 'round', 'stroke-dasharray': `${(score / 100) * c} ${c}` })),
    h('span', { class: 'v' }, score));
}

/** @param {{ icon?: string, title: string, message?: Child, actions?: Child[], compact?: boolean, error?: boolean }} o */
export const EmptyState = (o) => h('div', { class: ['empty', o.compact && 'compact', o.error && 'error'].filter(Boolean).join(' '), role: o.error ? 'alert' : null },
  h('div', { class: 'e-icon' }, icon(o.icon || (o.error ? 'alertCircle' : 'layers'))), h('div', { class: 'e-title' }, o.title),
  o.message ? h('div', { class: 'e-msg' }, o.message) : null, o.actions?.length ? h('div', { class: 'e-actions' }, o.actions) : null);

/** Standard error state with retry. @param {Error | null} err @param {() => any} [retry] */
export const ErrorState = (err, retry) => EmptyState({ error: true, title: 'Could not load this', message: err?.message || 'Unknown error',
  actions: retry ? [Button({ label: 'Retry', icon: 'refresh', onClick: retry })] : [] });

/** @param {{ lines?: number, height?: number|string }} [o] */
export function Skeleton(o = {}) {
  if (o.height) return h('div', { class: 'skeleton sk-block', style: { height: typeof o.height === 'number' ? o.height + 'px' : o.height }, 'aria-hidden': 'true' });
  return h('div', { class: 'col', 'aria-busy': 'true', 'aria-label': 'Loading' }, [...Array(o.lines || 3)].map((_, i) => h('div', { class: 'skeleton sk-line', style: { width: `${90 - i * 17}%` } })));
}

/** @param {{ tone: 'warn'|'err'|'info'|'ok', title: Child, body?: Child, actions?: Child[], icon?: string }} o */
export const Banner = (o) => h('div', { class: `banner ${o.tone}`, role: o.tone === 'err' ? 'alert' : 'status' },
  icon(o.icon || ({ warn: 'alert', err: 'alertCircle', info: 'info', ok: 'checkCircle' })[o.tone]),
  h('div', { class: 'grow col', style: { gap: '2px' } }, h('div', { class: 'b-title' }, o.title), o.body ? h('div', { class: 'b-body' }, o.body) : null),
  o.actions?.length ? h('div', { class: 'row' }, o.actions) : null);

/** Key/value definition list. @param {[string, Child][]} rows */
export const KeyValue = (rows) => h('dl', { class: 'kv' }, rows.flatMap(([k, v]) => [h('dt', null, k), h('dd', null, v ?? '–')]));

/** Page header with title, description and actions. @param {{ title: string, desc?: Child, actions?: Child[] }} o */
export const PageHead = (o) => h('div', { class: 'page-head' }, h('div', { class: 'grow' }, h('h1', { class: 'title' }, o.title), o.desc ? h('p', { class: 'desc' }, o.desc) : null), ...(o.actions || []));
