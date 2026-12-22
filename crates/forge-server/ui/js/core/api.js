// @ts-check
/** Typed client for the FORGE local API (same-origin, cookie-authenticated). */

export class ApiError extends Error {
  /** @param {number} status @param {string} code @param {string} message */
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}

/** @type {(() => void) | null} */
let onUnauthorized = null;
/** @param {() => void} fn */
export function setUnauthorizedHandler(fn) { onUnauthorized = fn; }

/**
 * @template T
 * @param {string} path @param {{ method?: string, body?: any, signal?: AbortSignal }} [o]
 * @returns {Promise<T>}
 */
export async function api(path, o = {}) {
  /** @type {RequestInit} */
  const init = { method: o.method || 'GET', credentials: 'same-origin', headers: {}, signal: o.signal };
  if (o.body !== undefined) { init.headers = { 'Content-Type': 'application/json' }; init.body = JSON.stringify(o.body); }
  let r;
  try { r = await fetch('/api' + path, init); }
  catch (e) { if (/** @type {any} */ (e).name === 'AbortError') throw e; throw new ApiError(0, 'network', 'FORGE core is unreachable'); }
  const text = await r.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  if (!r.ok) {
    if (r.status === 401 && onUnauthorized) onUnauthorized();
    throw new ApiError(r.status, data?.error?.code || 'http', data?.error?.message || `HTTP ${r.status}`);
  }
  return /** @type {T} */ (data);
}

export const get = (/** @type {string} */ p) => api(p);
export const post = (/** @type {string} */ p, /** @type {any} */ body = {}) => api(p, { method: 'POST', body });
export const put = (/** @type {string} */ p, /** @type {any} */ body) => api(p, { method: 'PUT', body });
export const del = (/** @type {string} */ p) => api(p, { method: 'DELETE' });
