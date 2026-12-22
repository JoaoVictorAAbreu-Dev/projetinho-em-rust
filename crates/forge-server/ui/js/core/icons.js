// @ts-check
/**
 * FORGE icon set — 24px grid, 1.75 stroke, round joins. Drawn for this product
 * (consistent geometry across the set); rendered as inline SVG so they inherit color.
 */
import { s } from './dom.js';

/** @type {Record<string, string[]>} path data per icon */
const P = {
  overview: ['M4 13h6V4H4z', 'M14 20h6v-9h-6z', 'M14 7h6V4h-6z', 'M4 20h6v-3H4z'],
  projects: ['M3.5 7.5A1.5 1.5 0 0 1 5 6h4l2 2h8a1.5 1.5 0 0 1 1.5 1.5v8A1.5 1.5 0 0 1 19 19H5a1.5 1.5 0 0 1-1.5-1.5z'],
  terminal: ['M4 5h16v14H4z', 'm8 9 3 3-3 3', 'M13 15h3'],
  workflow: ['M5 4h4v4H5z', 'M15 16h4v4h-4z', 'M7 8v3a2 2 0 0 0 2 2h6a2 2 0 0 1 2 2v1'],
  activity: ['M3 12h4l3-7 4 14 3-7h4'],
  plugin: ['M9 3v4', 'M15 3v4', 'M6 7h12v4a6 6 0 0 1-12 0z', 'M12 17v4'],
  settings: ['M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z', 'M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z'],
  search: ['M11 18a7 7 0 1 0 0-14 7 7 0 0 0 0 14z', 'm20 20-4-4'],
  bell: ['M6 16V11a6 6 0 1 1 12 0v5l1.5 2h-15z', 'M10 21h4'],
  command: ['M9 6v12', 'M15 6v12', 'M6 9h12', 'M6 15h12', 'M9 6a3 3 0 1 0-3 3', 'M15 6a3 3 0 1 1 3 3', 'M9 18a3 3 0 1 1-3-3', 'M15 18a3 3 0 1 0 3-3'],
  sidebar: ['M4 5h16v14H4z', 'M9 5v14'],
  plus: ['M12 5v14', 'M5 12h14'],
  x: ['M6 6l12 12', 'M18 6 6 18'],
  check: ['m5 12.5 4.5 4.5L19 7.5'],
  chevronDown: ['m6 9 6 6 6-6'],
  chevronRight: ['m9 6 6 6-6 6'],
  chevronUp: ['m6 15 6-6 6 6'],
  arrowUp: ['M12 19V5', 'm6 11 6-6 6 6'],
  arrowDown: ['M12 5v14', 'm6 13 6 6 6-6'],
  sort: ['m8 9 4-4 4 4', 'm8 15 4 4 4-4'],
  play: ['M7 5v14l12-7z'],
  stop: ['M6 6h12v12H6z'],
  refresh: ['M20 11a8 8 0 0 0-14.7-4.3L4 8', 'M4 4v4h4', 'M4 13a8 8 0 0 0 14.7 4.3L20 16', 'M20 20v-4h-4'],
  retry: ['M4 12a8 8 0 1 0 2.3-5.7L4 8.5', 'M4 4v4.5h4.5'],
  cpu: ['M7 7h10v10H7z', 'M10 10h4v4h-4z', 'M10 3v4', 'M14 3v4', 'M10 17v4', 'M14 17v4', 'M3 10h4', 'M3 14h4', 'M17 10h4', 'M17 14h4'],
  memory: ['M4 7h16v10H4z', 'M8 11v2', 'M12 11v2', 'M16 11v2', 'M7 17v3', 'M17 17v3'],
  disk: ['M4 6h16v12H4z', 'M4 13h16', 'M16 16h.01'],
  network: ['M7 4v13', 'm4 14 3 3 3-3', 'M17 20V7', 'm14 10 3-3 3 3'],
  process: ['M4 6h16', 'M4 12h10', 'M4 18h6'],
  git: ['M6 3v12', 'M18 9a3 3 0 1 0 0-6 3 3 0 0 0 0 6z', 'M6 21a3 3 0 1 0 0-6 3 3 0 0 0 0 6z', 'M18 9a9 9 0 0 1-9 9'],
  branch: ['M6 3v12', 'M18 9a3 3 0 1 0 0-6 3 3 0 0 0 0 6z', 'M6 21a3 3 0 1 0 0-6 3 3 0 0 0 0 6z', 'M18 9a9 9 0 0 1-9 9'],
  commit: ['M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z', 'M3 12h6', 'M15 12h6'],
  clock: ['M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18z', 'M12 7v5l3 2'],
  alert: ['M12 4 2.5 20h19z', 'M12 10v4', 'M12 17h.01'],
  alertCircle: ['M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18z', 'M12 8v4', 'M12 16h.01'],
  info: ['M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18z', 'M12 11v5', 'M12 8h.01'],
  checkCircle: ['M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18z', 'm8 12 3 3 5-6'],
  xCircle: ['M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18z', 'm9 9 6 6', 'm15 9-6 6'],
  minusCircle: ['M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18z', 'M8 12h8'],
  pauseCircle: ['M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18z', 'M10 9v6', 'M14 9v6'],
  circleDashed: ['M10.1 3.2a9 9 0 0 1 3.8 0', 'M17.6 5a9 9 0 0 1 2.4 3', 'M20.8 13.9a9 9 0 0 1-1.6 3.6', 'M15.4 20.3a9 9 0 0 1-6.8 0', 'M4.8 17.5a9 9 0 0 1-1.6-3.6', 'M4 8a9 9 0 0 1 2.4-3'],
  shield: ['M12 3 4.5 6v6c0 4.2 3.2 7.8 7.5 9 4.3-1.2 7.5-4.8 7.5-9V6z'],
  lock: ['M6 11h12v9H6z', 'M8.5 11V8a3.5 3.5 0 0 1 7 0v3'],
  folder: ['M3.5 7.5A1.5 1.5 0 0 1 5 6h4l2 2h8a1.5 1.5 0 0 1 1.5 1.5v8A1.5 1.5 0 0 1 19 19H5a1.5 1.5 0 0 1-1.5-1.5z'],
  file: ['M7 3h7l4 4v14H7z', 'M14 3v4h4'],
  star: ['m12 4 2.4 5 5.4.6-4 3.7 1.1 5.4-4.9-2.8-4.9 2.8 1.1-5.4-4-3.7 5.4-.6z'],
  tag: ['M3.5 12.5V4h8.5l8.5 8.5-8 8z', 'M8 8h.01'],
  copy: ['M9 9h11v11H9z', 'M5 15H4V4h11v1'],
  trash: ['M4 7h16', 'M10 11v6', 'M14 11v6', 'M6 7l1 13h10l1-13', 'M9 7V4h6v3'],
  edit: ['M4 20h4L19 9l-4-4L4 16z', 'm13.5 6.5 4 4'],
  more: ['M5 12h.01', 'M12 12h.01', 'M19 12h.01'],
  download: ['M12 4v11', 'm7 11 5 5 5-5', 'M5 20h14'],
  upload: ['M12 20V9', 'm7 13 5-5 5 5', 'M5 4h14'],
  zap: ['M13 3 5 14h6l-1 7 8-11h-6z'],
  calendar: ['M4 6h16v14H4z', 'M4 10h16', 'M8 3v4', 'M16 3v4'],
  filter: ['M4 5h16l-6 7.5V19l-4 1.5v-8z'],
  grid: ['M4 4h7v7H4z', 'M13 4h7v7h-7z', 'M4 13h7v7H4z', 'M13 13h7v7h-7z'],
  list: ['M8 6h12', 'M8 12h12', 'M8 18h12', 'M4 6h.01', 'M4 12h.01', 'M4 18h.01'],
  layers: ['m12 3 9 5-9 5-9-5z', 'm3 13 9 5 9-5'],
  sun: ['M12 16a4 4 0 1 0 0-8 4 4 0 0 0 0 8z', 'M12 2v2', 'M12 20v2', 'm4.9 4.9 1.4 1.4', 'm17.7 17.7 1.4 1.4', 'M2 12h2', 'M20 12h2', 'm4.9 19.1 1.4-1.4', 'm17.7 6.3 1.4-1.4'],
  moon: ['M20 14.5A8 8 0 1 1 9.5 4a6.5 6.5 0 0 0 10.5 10.5z'],
  keyboard: ['M3 6h18v12H3z', 'M7 10h.01', 'M11 10h.01', 'M15 10h.01', 'M7 14h10'],
  database: ['M12 8c4.4 0 8-1.3 8-3s-3.6-3-8-3-8 1.3-8 3 3.6 3 8 3z', 'M4 5v14c0 1.7 3.6 3 8 3s8-1.3 8-3V5', 'M4 12c0 1.7 3.6 3 8 3s8-1.3 8-3'],
  stethoscope: ['M6 3v6a4 4 0 0 0 8 0V3', 'M10 13v2a5 5 0 0 0 10 0v-2', 'M20 13a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3z'],
  link: ['M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1', 'M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1'],
  move: ['M12 3v18', 'M3 12h18', 'm9 6 3-3 3 3', 'm9 18 3 3 3-3', 'm6 9-3 3 3 3', 'm18 9 3 3-3 3'],
  maximize: ['M4 9V4h5', 'M20 9V4h-5', 'M4 15v5h5', 'M20 15v5h-5'],
  zoomIn: ['M11 18a7 7 0 1 0 0-14 7 7 0 0 0 0 14z', 'm20 20-4-4', 'M11 8v6', 'M8 11h6'],
  zoomOut: ['M11 18a7 7 0 1 0 0-14 7 7 0 0 0 0 14z', 'm20 20-4-4', 'M8 11h6'],
  code: ['m8 7-5 5 5 5', 'm16 7 5 5-5 5'],
  send: ['M4 12 20 4l-5 16-3-7z', 'M12 13 20 4'],
  timer: ['M12 21a8 8 0 1 0 0-16 8 8 0 0 0 0 16z', 'M12 9v4', 'M10 2h4'],
  hash: ['M5 9h14', 'M5 15h14', 'M10 4 8 20', 'M16 4l-2 16'],
  bolt: ['M13 3 5 14h6l-1 7 8-11h-6z'],
  split: ['M6 4v5a4 4 0 0 0 4 4h4a4 4 0 0 1 4 4v3', 'M18 4v5', 'm15 7 3-3 3 3'],
  package: ['m12 3 8 4.5v9L12 21l-8-4.5v-9z', 'M4 7.5 12 12l8-4.5', 'M12 12v9'],
  flame: ['M12 21c4 0 7-2.8 7-6.8 0-4.2-3.5-6.4-4.5-10.2-2.2 1.3-3.4 3.4-3.4 5.6-1.2-.7-2-2-2.2-3.4C6.4 8.7 5 11.2 5 14.2 5 18.2 8 21 12 21z'],
};

/**
 * @param {string} name
 * @param {{ size?: number, class?: string, label?: string }} [o]
 * @returns {SVGElement}
 */
export function icon(name, o = {}) {
  const paths = P[name] || P.circleDashed;
  const el = s('svg', {
    class: ['ico', o.class].filter(Boolean).join(' '), viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
    'stroke-width': 1.75, 'stroke-linecap': 'round', 'stroke-linejoin': 'round',
    'aria-hidden': o.label ? null : 'true', role: o.label ? 'img' : null, 'aria-label': o.label || null,
    // Inline style (not attributes) so an explicit size wins over the .ico default.
    style: o.size ? { width: o.size + 'px', height: o.size + 'px' } : null,
  }, paths.map(d => s('path', { d })));
  if (name === 'play') el.setAttribute('fill', 'currentColor');
  return el;
}

/** The FORGE mark: an anvil-shaped glyph with a spark (the product's single brand flourish). */
export function brandMark() {
  return s('svg', { class: 'brand-mark', viewBox: '0 0 24 24', 'aria-hidden': 'true' },
    s('path', { d: 'M3 8.5h13.5c0 2.6-2 4.5-4.6 4.5H10l1.5 3.5h3V19h-9v-2.5h3L10 13H8.2C5.3 13 3 10.9 3 8.5z', fill: 'currentColor' }),
    s('path', { d: 'M18.5 4.5 20 3M20.5 7.5h1.5M19 6l1.8-.8', stroke: 'currentColor', 'stroke-width': 1.6, 'stroke-linecap': 'round' }));
}

export const ICON_NAMES = Object.keys(P);
