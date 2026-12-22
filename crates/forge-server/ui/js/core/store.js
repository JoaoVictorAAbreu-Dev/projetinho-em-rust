// @ts-check
/**
 * Minimal observable store + async resources. Views subscribe to keys; resources
 * dedupe concurrent loads and expose {status, data, error} so every view can render
 * loading, error and empty states consistently.
 */

/** @typedef {{ status: 'idle'|'loading'|'ready'|'error', data: any, error: Error | null, at: number }} ResourceState */

/** @param {Record<string, any>} initial */
export function createStore(initial) {
  /** @type {Record<string, any>} */ const state = { ...initial };
  /** @type {Map<string, Set<Function>>} */ const subs = new Map();
  const notify = (/** @type {string} */ k) => { for (const fn of [...(subs.get(k) || []), ...(subs.get('*') || [])]) { try { fn(state[k], k); } catch (e) { console.error(e); } } };
  return {
    /** @param {string} k */ get: (k) => state[k],
    /** @param {string} k @param {any} v */
    set(k, v) { if (state[k] === v) return; state[k] = v; notify(k); },
    /** @param {string} k @param {(v: any) => any} fn */
    update(k, fn) { state[k] = fn(state[k]); notify(k); },
    /** @param {string | string[]} keys @param {(v: any, k: string) => void} fn @returns {() => void} */
    on(keys, fn) {
      const ks = Array.isArray(keys) ? keys : [keys];
      for (const k of ks) { if (!subs.has(k)) subs.set(k, new Set()); subs.get(k)?.add(fn); }
      return () => ks.forEach(k => subs.get(k)?.delete(fn));
    },
  };
}

export const store = createStore({});

/** @type {Map<string, { loader: () => Promise<any>, inflight: Promise<any> | null }>} */
const resources = new Map();

/**
 * Register (idempotently) and load a resource. `force` bypasses the freshness window.
 * @param {string} key @param {() => Promise<any>} loader @param {{ force?: boolean, maxAge?: number }} [o]
 * @returns {Promise<any>}
 */
export function load(key, loader, o = {}) {
  let r = resources.get(key);
  if (!r) { r = { loader, inflight: null }; resources.set(key, r); }
  r.loader = loader;
  /** @type {ResourceState | undefined} */ const cur = store.get(key);
  if (!o.force && cur?.status === 'ready' && Date.now() - cur.at < (o.maxAge ?? 4000)) return Promise.resolve(cur.data);
  if (r.inflight) return r.inflight;
  if (!cur || cur.status !== 'ready') store.set(key, { status: 'loading', data: cur?.data ?? null, error: null, at: cur?.at || 0 });
  const p = loader().then(
    (data) => {
      // Unchanged data → refresh the timestamp silently. Avoids no-op redraws that would
      // reset inputs, scroll positions and expanded sections in views polling this key.
      const prev = store.get(key);
      if (prev?.status === 'ready' && sameData(prev.data, data)) { prev.at = Date.now(); return data; }
      store.set(key, { status: 'ready', data, error: null, at: Date.now() }); return data;
    },
    (error) => { store.set(key, { status: 'error', data: cur?.data ?? null, error, at: Date.now() }); throw error; },
  ).finally(() => { if (r) r.inflight = null; });
  r.inflight = p;
  return p;
}

/** Structural equality for JSON-shaped API payloads. @param {any} a @param {any} b */
export function sameData(a, b) {
  if (a === b) return true;
  try { return JSON.stringify(a) === JSON.stringify(b); } catch { return false; }
}

/** Re-run a registered resource loader (no-op if never loaded). @param {string} key */
export function refresh(key) {
  const r = resources.get(key);
  return r ? load(key, r.loader, { force: true }).catch(() => {}) : Promise.resolve();
}

/** @param {string} key @returns {ResourceState} */
export const res = (key) => store.get(key) || { status: 'idle', data: null, error: null, at: 0 };

/** Persisted per-device UI preferences (never required for correctness). */
export const local = {
  /** @param {string} k @param {any} d */
  get(k, d) { try { const v = localStorage.getItem('forge.' + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  /** @param {string} k @param {any} v */
  set(k, v) { try { localStorage.setItem('forge.' + k, JSON.stringify(v)); } catch { /* storage unavailable */ } },
};
