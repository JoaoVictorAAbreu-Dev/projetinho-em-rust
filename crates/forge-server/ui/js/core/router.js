// @ts-check
/** Hash router: `#/projects/12/git?view=table` → { path, segments, params, query }. */

/** @typedef {{ path: string, segments: string[], query: URLSearchParams }} Route */

/** @returns {Route} */
export function current() {
  const raw = location.hash.replace(/^#\/?/, '');
  const [p, q = ''] = raw.split('?');
  const segments = p.split('/').filter(Boolean).map(decodeURIComponent);
  return { path: segments.join('/'), segments, query: new URLSearchParams(q) };
}

/** @param {string} path @param {{ replace?: boolean, query?: Record<string, string> }} [o] */
export function navigate(path, o = {}) {
  const q = o.query ? '?' + new URLSearchParams(o.query).toString() : '';
  const url = '#/' + path.replace(/^\/+/, '') + q;
  if (o.replace) history.replaceState(null, '', url); else if (location.hash !== url) location.hash = url;
  if (o.replace) window.dispatchEvent(new HashChangeEvent('hashchange'));
}

/** Build an href for links. @param {...(string|number)} parts */
export const href = (...parts) => '#/' + parts.map(p => encodeURIComponent(String(p))).join('/');

/** Update query params without a history entry. @param {Record<string, string | null>} patch */
export function setQuery(patch) {
  const r = current();
  for (const [k, v] of Object.entries(patch)) { if (v == null || v === '') r.query.delete(k); else r.query.set(k, v); }
  const q = r.query.toString();
  history.replaceState(null, '', '#/' + r.segments.map(encodeURIComponent).join('/') + (q ? '?' + q : ''));
}

/** Update the path without triggering navigation (in-view selection keeps local state). @param {string} path */
export function replacePath(path) { history.replaceState(null, '', '#/' + path.replace(/^\/+/, '')); }
