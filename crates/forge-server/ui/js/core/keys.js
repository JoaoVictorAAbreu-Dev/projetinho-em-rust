// @ts-check
/**
 * Keyboard shortcuts: chords ("mod+shift+n") and sequences ("g p"). `mod` is ⌘ on
 * macOS and Ctrl elsewhere. Pure parsing/matching functions are unit-tested.
 */

export const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform || '');

/** @typedef {{ mod: boolean, shift: boolean, alt: boolean, key: string }} Chord */

/** @param {string} spec @returns {Chord} */
export function parseChord(spec) {
  const parts = spec.toLowerCase().split('+').map(p => p.trim());
  const key = parts.pop() || '';
  return { mod: parts.includes('mod') || parts.includes('ctrl') || parts.includes('cmd'), shift: parts.includes('shift'), alt: parts.includes('alt'), key: key === 'space' ? ' ' : key };
}

/** Is this spec a modifier chord (vs. a plain-key sequence)? @param {string} spec */
export const isChord = (spec) => /\+/.test(spec) && !/\s/.test(spec.trim());

/** @param {KeyboardEvent} e */
function eventKey(e) {
  // With Shift held, e.key may be "<" for ","; use the physical key code for letters/digits/punctuation.
  if (/^Key[A-Z]$/.test(e.code)) return e.code.slice(3).toLowerCase();
  if (/^Digit\d$/.test(e.code)) return e.code.slice(5);
  const map = { Comma: ',', Period: '.', Slash: '/', Semicolon: ';', BracketLeft: '[', BracketRight: ']', Backslash: '\\', Minus: '-', Equal: '=' };
  return /** @type {Record<string,string>} */ (map)[e.code] || e.key.toLowerCase();
}

/** @param {KeyboardEvent} e @param {string} spec @param {boolean} [mac] */
export function matches(e, spec, mac = isMac) {
  const c = parseChord(spec);
  const mod = mac ? e.metaKey : e.ctrlKey;
  return eventKey(e) === c.key && mod === c.mod && e.shiftKey === c.shift && e.altKey === c.alt && (mac ? !e.ctrlKey : !e.metaKey);
}

/** Convert a keydown into a spec string (used by the shortcut recorder). @param {KeyboardEvent} e */
export function specFromEvent(e, mac = isMac) {
  if (['Control', 'Shift', 'Alt', 'Meta'].includes(e.key)) return '';
  const parts = [];
  if (mac ? e.metaKey : e.ctrlKey) parts.push('mod');
  if (e.shiftKey) parts.push('shift');
  if (e.altKey) parts.push('alt');
  parts.push(eventKey(e) === ' ' ? 'space' : eventKey(e));
  return parts.join('+');
}

/** Human label for a spec. @param {string} spec @param {boolean} [mac] */
export function label(spec, mac = isMac) {
  if (!spec) return '';
  if (spec === 'enter') return '↵';
  if (!isChord(spec)) return spec.split(/\s+/).map(k => k.toUpperCase()).join(' then ');
  const c = parseChord(spec);
  const k = c.key.length === 1 ? c.key.toUpperCase() : c.key[0].toUpperCase() + c.key.slice(1);
  if (mac) return `${c.mod ? '⌘' : ''}${c.alt ? '⌥' : ''}${c.shift ? '⇧' : ''}${k}`;
  return [c.mod && 'Ctrl', c.alt && 'Alt', c.shift && 'Shift', k].filter(Boolean).join('+');
}

/** Find duplicate bindings. @param {Record<string,string>} bindings @returns {string[][]} */
export function conflicts(bindings) {
  /** @type {Record<string, string[]>} */ const by = {};
  for (const [a, s] of Object.entries(bindings)) { const k = s.trim().toLowerCase(); (by[k] ||= []).push(a); }
  return Object.values(by).filter(v => v.length > 1);
}

/**
 * Install the global handler.
 * @param {{ bindings: () => Record<string,string>, run: (action: string) => boolean | void, blocked: () => boolean }} o
 */
export function install(o) {
  /** @type {string[]} */ let seq = []; let timer = 0;
  document.addEventListener('keydown', (e) => {
    const t = /** @type {HTMLElement} */ (e.target);
    const typing = t && (/^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName) || t.isContentEditable);
    const b = o.bindings();
    for (const [action, spec] of Object.entries(b)) {
      if (isChord(spec) && matches(e, spec)) {
        if (o.run(action) !== false) { e.preventDefault(); e.stopPropagation(); }
        return;
      }
    }
    if (typing || e.ctrlKey || e.metaKey || e.altKey || o.blocked()) return;
    if (e.key.length !== 1 && e.key !== '/') return;
    seq.push(e.key.toLowerCase()); clearTimeout(timer);
    timer = window.setTimeout(() => { seq = []; }, 900);
    const typed = seq.join(' ');
    for (const [action, spec] of Object.entries(b)) {
      if (!isChord(spec) && spec.trim().toLowerCase() === typed) { seq = []; if (o.run(action) !== false) e.preventDefault(); return; }
    }
    if (!Object.values(b).some(spec => !isChord(spec) && spec.toLowerCase().startsWith(typed))) seq = [];
  }, true);
}
