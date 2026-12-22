// @ts-check
/** Live event stream from the core (WebSocket), with reconnect + prefix subscriptions. */
import { store } from './store.js';

/** @typedef {{ id?: string, kind: string, payload: any, source?: any, ts: number, depth?: number }} ForgeEvent */

/** @type {Set<{ prefix: string, fn: (e: ForgeEvent) => void }>} */
const subs = new Set();
let ws = /** @type {WebSocket | null} */ (null);
let attempt = 0;

export function connect() {
  ws = new WebSocket(`ws://${location.host}/ws`);
  ws.onopen = () => { attempt = 0; store.set('ws', 'open'); };
  ws.onclose = () => {
    store.set('ws', 'closed');
    const delay = Math.min(10_000, 500 * 2 ** attempt++);
    setTimeout(connect, delay);
  };
  ws.onmessage = (m) => {
    /** @type {ForgeEvent} */ let e;
    try { e = JSON.parse(m.data); } catch { return; }
    for (const s of subs) if (e.kind.startsWith(s.prefix)) { try { s.fn(e); } catch (err) { console.error(err); } }
  };
}

/** Subscribe to events whose kind starts with `prefix` ("" = all). @returns {() => void} */
export function on(/** @type {string} */ prefix, /** @type {(e: ForgeEvent) => void} */ fn) {
  const s = { prefix, fn }; subs.add(s); return () => subs.delete(s);
}
