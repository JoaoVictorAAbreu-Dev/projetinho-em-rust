// @ts-check
/** Pure formatting helpers (unit-tested in ui/tests). */

const UNITS = ['B', 'KB', 'MB', 'GB', 'TB'];

/** @param {number | null | undefined} b @param {number} [digits] */
export function bytes(b, digits = 1) {
  if (b == null || !Number.isFinite(b)) return '–';
  let v = Math.abs(b), i = 0;
  while (v >= 1024 && i < UNITS.length - 1) { v /= 1024; i++; }
  return `${b < 0 ? '-' : ''}${i === 0 ? Math.round(v) : v.toFixed(v >= 100 ? 0 : digits)} ${UNITS[i]}`;
}
/** @param {number | null | undefined} b */
export const rate = (b) => (b == null ? '–' : `${bytes(b)}/s`);
/** @param {number} a @param {number} b */
export const pct = (a, b) => (b ? (a * 100) / b : 0);
/** @param {number | null | undefined} v @param {number} [digits] */
export const percent = (v, digits = 0) => (v == null || !Number.isFinite(v) ? '–' : `${v.toFixed(digits)}%`);
/** @param {number} n */
export const int = (n) => (n == null ? '–' : Math.round(n).toLocaleString('en-US'));

/** Relative time, e.g. "3m ago". @param {number | null | undefined} ts @param {number} [now] */
export function ago(ts, now = Date.now()) {
  if (!ts) return 'never';
  const s = Math.round((now - ts) / 1000);
  if (s < 0) return 'in the future';
  if (s < 5) return 'just now';
  if (s < 60) return `${s}s ago`;
  const m = Math.round(s / 60); if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60); if (h < 48) return `${h}h ago`;
  const d = Math.round(h / 24); if (d < 60) return `${d}d ago`;
  const mo = Math.round(d / 30); if (mo < 24) return `${mo}mo ago`;
  return `${Math.round(mo / 12)}y ago`;
}

/** Compact duration. @param {number | null | undefined} ms */
export function duration(ms) {
  if (ms == null || !Number.isFinite(ms)) return '–';
  if (ms < 1) return '<1ms';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(ms < 10_000 ? 2 : 1)}s`;
  if (ms < 3_600_000) return `${Math.floor(ms / 60_000)}m ${Math.round((ms % 60_000) / 1000)}s`;
  return `${Math.floor(ms / 3_600_000)}h ${Math.round((ms % 3_600_000) / 60_000)}m`;
}

/** @param {number} ts @param {boolean} [seconds] */
export const clock = (ts, seconds = false) => new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: seconds ? '2-digit' : undefined });
/** @param {number} ts */
export const date = (ts) => new Date(ts).toLocaleDateString([], { month: 'short', day: 'numeric' });
/** @param {number} ts */
export const dateTime = (ts) => new Date(ts).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });

/** @param {number} n @param {string} one @param {string} [many] */
export const plural = (n, one, many) => `${n} ${n === 1 ? one : (many || one + 's')}`;
/** @param {number} v @param {number} lo @param {number} hi */
export const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

/** Health score → semantic tone. @param {number} h @returns {'ok'|'warn'|'err'} */
export const healthTone = (h) => (h >= 80 ? 'ok' : h >= 55 ? 'warn' : 'err');
/** Utilization percent → tone. @param {number} p @param {number} [warn] @param {number} [err] */
export const loadTone = (p, warn = 75, err = 90) => (p >= err ? 'err' : p >= warn ? 'warn' : 'ok');

/** Shorten an absolute path for display. @param {string} p @param {string} [home] */
export function shortPath(p, home) {
  if (!p) return '';
  if (home && p.startsWith(home)) return '~' + p.slice(home.length);
  return p.replace(/^\/home\/[^/]+/, '~');
}

/**
 * Split a command line into argv the way a user expects (quotes, escapes) — WITHOUT a
 * shell: the result is sent as discrete arguments, so `;`, `|`, `$()` stay literal.
 * @param {string} line @returns {string[]}
 */
export function splitArgs(line) {
  /** @type {string[]} */ const out = [];
  let cur = '', q = '', has = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q) {
      if (c === q) { q = ''; continue; }
      if (c === '\\' && q === '"' && i + 1 < line.length) { cur += line[++i]; continue; }
      cur += c; continue;
    }
    if (c === '"' || c === "'") { q = c; has = true; continue; }
    if (c === '\\' && i + 1 < line.length) { cur += line[++i]; has = true; continue; }
    if (/\s/.test(c)) { if (cur || has) { out.push(cur); cur = ''; has = false; } continue; }
    cur += c; has = true;
  }
  if (q) throw new Error(`unterminated ${q === '"' ? 'double' : 'single'} quote`);
  if (cur || has) out.push(cur);
  return out;
}

/** Fuzzy match score (0 = no match); returns matched indices for highlighting.
 * @param {string} query @param {string} text @returns {{score:number, idx:number[]}} */
export function fuzzy(query, text) {
  const q = query.toLowerCase().trim(); const t = text.toLowerCase();
  if (!q) return { score: 1, idx: [] };
  const at = t.indexOf(q);
  if (at >= 0) return { score: 1000 - at * 2 - (t.length - q.length) * 0.1 + (at === 0 || /[\s/·:._-]/.test(t[at - 1]) ? 200 : 0), idx: [...Array(q.length).keys()].map(i => i + at) };
  let score = 0, ti = 0, prev = -2; const idx = [];
  for (const ch of q) {
    if (ch === ' ') continue;
    const f = t.indexOf(ch, ti);
    if (f < 0) return { score: 0, idx: [] };
    score += f === prev + 1 ? 8 : (f === 0 || /[\s/·:._-]/.test(t[f - 1])) ? 6 : 1;
    idx.push(f); prev = f; ti = f + 1;
  }
  return { score, idx };
}
