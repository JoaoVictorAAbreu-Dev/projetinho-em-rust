// End-to-end UI test: real `forge` binary + headless Chromium driven over the DevTools
// protocol (Node's built-in WebSocket; no browser-automation dependency).
//
//   node tests/e2e/run.mjs            (from crates/forge-server/ui)
//   FORGE_BIN=…/forge CHROME=…/chrome E2E_SHOTS=/tmp/shots node tests/e2e/run.mjs
//
// It creates a throwaway FORGE_HOME with real git repositories, starts the daemon, then
// visits every route and exercises the main interactions, failing on any uncaught
// exception, console error, broken route, horizontal overflow or unlabeled control.
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, '../../../../..');
const BIN = process.env.FORGE_BIN || join(repo, 'target/debug/forge');
const CHROME = process.env.CHROME || findChrome();
const SHOTS = process.env.E2E_SHOTS || '';
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const results = [];
let failures = 0;

function findChrome() {
  for (const c of ['google-chrome', 'chromium', 'chromium-browser']) { try { return execFileSync('which', [c]).toString().trim(); } catch { /* next */ } }
  const pw = join(homedir(), '.cache/ms-playwright');
  if (existsSync(pw)) for (const d of readdirSync(pw).filter(d => d.startsWith('chromium-')).sort().reverse()) { const p = join(pw, d, 'chrome-linux/chrome'); if (existsSync(p)) return p; }
  throw new Error('No Chromium found; set CHROME=/path/to/chrome');
}

// ------------------------------------------------------------------ environment
const tmp = mkdtempSync(join(tmpdir(), 'forge-e2e-'));
const home = join(tmp, 'data'), ws = join(tmp, 'ws');
mkdirSync(home, { recursive: true });
const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { env: { ...process.env, GIT_AUTHOR_NAME: 'e2e', GIT_AUTHOR_EMAIL: 'e2e@x', GIT_COMMITTER_NAME: 'e2e', GIT_COMMITTER_EMAIL: 'e2e@x' } });
function repoWith(name, files) {
  const d = join(ws, name); mkdirSync(d, { recursive: true });
  for (const [f, c] of Object.entries(files)) { mkdirSync(dirname(join(d, f)), { recursive: true }); writeFileSync(join(d, f), c); }
  git(d, 'init', '-q', '-b', 'main'); git(d, 'add', '-A'); git(d, 'commit', '-q', '-m', `init ${name}`);
  return d;
}
repoWith('alpha-api', { 'Cargo.toml': '[package]\nname="alpha"\nversion="0.1.0"\n[dependencies]\naxum="0.8"\n', 'src/main.rs': 'fn main() { /* TODO: wire routes */ }\n', 'README.md': '# alpha', Makefile: 'hello:\n\t@echo hello-from-make\n' });
// alpha-api tracks a local bare remote and is one commit ahead (exercises fetch/pull/push from the UI).
const remote = join(tmp, 'alpha-remote.git');
execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote]);
{ const a = join(ws, 'alpha-api'); git(a, 'remote', 'add', 'origin', remote); git(a, 'push', '-q', '-u', 'origin', 'main'); writeFileSync(join(a, 'CHANGELOG.md'), '# changes\n'); git(a, 'add', '-A'); git(a, 'commit', '-q', '-m', 'add changelog'); }
const web = repoWith('beta-web', { 'package.json': '{"scripts":{"build":"vite build"},"dependencies":{"react":"18","vite":"5"}}', 'src/App.tsx': 'export const App = () => null; // TODO tests\n', 'README.md': '# beta' });
writeFileSync(join(web, 'src/new.ts'), 'export {}\n'); // an uncommitted change
mkdirSync(join(ws, 'gamma-scripts'), { recursive: true }); writeFileSync(join(ws, 'gamma-scripts/requirements.txt'), 'flask\n'); writeFileSync(join(ws, 'gamma-scripts/app.py'), 'print(1)\n');
writeFileSync(join(home, 'config.toml'), `schema_version = 2\n[workspace]\nroots = [${JSON.stringify(ws)}]\nscan_depth = 3\n[plugins]\ncatalog_dirs = [${JSON.stringify(join(repo, 'plugins'))}]\n[ui]\ntheme = "dark"\n`);

const daemon = spawn(BIN, ['serve', '--port', '0'], { env: { ...process.env, FORGE_HOME: home, FORGE_LOG: 'warn' }, stdio: ['ignore', 'pipe', 'pipe'] });
let serverJson;
for (let i = 0; i < 100 && !serverJson; i++) { await sleep(100); try { serverJson = JSON.parse(readFileSync(join(home, 'run/server.json'), 'utf8')); } catch { /* not yet */ } }
if (!serverJson) throw new Error('forge did not start');
const base = `http://127.0.0.1:${serverJson.port}`;
const apiCall = async (path, init = {}) => (await fetch(base + '/api' + path, { ...init, headers: { Authorization: `Bearer ${serverJson.token}`, 'Content-Type': 'application/json', ...(init.headers || {}) } })).json();
await apiCall('/scan', { method: 'POST' });

// ------------------------------------------------------------------ browser
const port = 9300 + Math.floor(Math.random() * 500);
const profile = join(tmp, 'chrome');
const chrome = spawn(CHROME, ['--headless=new', '--no-sandbox', '--disable-gpu', `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, '--window-size=1440,900', 'about:blank'], { stdio: 'ignore' });
let pageWs;
for (let i = 0; i < 80 && !pageWs; i++) { await sleep(150); try { const l = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json(); pageWs = l.find(t => t.type === 'page')?.webSocketDebuggerUrl; } catch { /* starting */ } }
const sock = new WebSocket(pageWs);
await new Promise((r, j) => { sock.onopen = r; sock.onerror = j; });
let seq = 0; const pending = new Map(); const errors = [];
sock.onmessage = (m) => {
  const msg = JSON.parse(m.data);
  if (msg.id && pending.has(msg.id)) { const { res, rej } = pending.get(msg.id); pending.delete(msg.id); msg.error ? rej(new Error(msg.error.message)) : res(msg.result); return; }
  if (msg.method === 'Runtime.exceptionThrown') errors.push('exception: ' + (msg.params.exceptionDetails.exception?.description || msg.params.exceptionDetails.text));
  if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') errors.push('console.error: ' + msg.params.args.map(a => a.value ?? a.description).join(' '));
  if (msg.method === 'Log.entryAdded' && msg.params.entry.level === 'error' && !/favicon/.test(msg.params.entry.url || '')) errors.push('log: ' + msg.params.entry.text + ' ' + (msg.params.entry.url || ''));
};
const cdp = (method, params = {}) => new Promise((res, rej) => { const id = ++seq; pending.set(id, { res, rej }); sock.send(JSON.stringify({ id, method, params })); });
await cdp('Page.enable'); await cdp('Runtime.enable'); await cdp('Log.enable');
const evaluate = async (expr) => { const r = await cdp('Runtime.evaluate', { expression: `(async () => { ${expr} })()`, awaitPromise: true, returnByValue: true }); if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text); return r.result.value; };
const waitFor = async (cond, ms = 6000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await evaluate(`return !!(${cond})`).catch(() => false)) return true; await sleep(100); } throw new Error(`timed out waiting for: ${cond}`); };
const key = async (k, mods = {}) => {
  const modifiers = (mods.ctrl ? 2 : 0) | (mods.shift ? 8 : 0) | (mods.alt ? 1 : 0);
  const code = mods.code || (k.length === 1 && /[a-z]/i.test(k) ? 'Key' + k.toUpperCase() : k === ',' ? 'Comma' : k);
  const text = !mods.ctrl && k.length === 1 ? k : undefined;
  await cdp('Input.dispatchKeyEvent', { type: 'keyDown', key: k, code, modifiers, text, windowsVirtualKeyCode: k.length === 1 ? k.toUpperCase().charCodeAt(0) : ({ Enter: 13, Escape: 27, ArrowDown: 40, ArrowUp: 38 })[k] || 0 });
  await cdp('Input.dispatchKeyEvent', { type: 'keyUp', key: k, code, modifiers });
};
const type = async (text) => { for (const ch of text) await cdp('Input.insertText', { text: ch }); };
const shot = async (name, w = 1440, h = 900) => {
  if (!SHOTS) return;
  await cdp('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: false });
  await sleep(400);
  const { data } = await cdp('Page.captureScreenshot', { format: 'png' });
  mkdirSync(SHOTS, { recursive: true }); writeFileSync(join(SHOTS, name + '.png'), Buffer.from(data, 'base64'));
};
async function check(name, fn, o = {}) {
  const before = errors.length;
  try {
    await fn();
    // Tests that deliberately send invalid requests may expect specific HTTP errors in the browser log.
    const unexpected = errors.slice(before).filter(e => !(o.expectStatus && o.expectStatus.some(s => e.includes(`status of ${s}`))));
    if (unexpected.length) throw new Error(unexpected.join(' | '));
    results.push(['ok', name]);
  }
  catch (e) { failures++; results.push(['FAIL', name, e.message.split('\n')[0]]); }
}
const go = async (route) => { await evaluate(`location.hash = ${JSON.stringify('#/' + route)}; return true`); await sleep(500); };

// ------------------------------------------------------------------ tests
await cdp('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
await cdp('Page.navigate', { url: `${base}/auth?token=${serverJson.token}` });
await check('app boots and connects to the live stream', async () => { await waitFor(`document.querySelector('.sidebar') && document.querySelector('.dot.live')`, 10000); });

const ids = (await apiCall('/projects')).map(p => p.id);
const routes = ['overview', 'projects', 'projects?view=table', 'projects?tab=insights', `projects/${ids[0]}`, `projects/${ids[0]}/git`, `projects/${ids[0]}/tasks`, `projects/${ids[0]}/runs`, `projects/${ids[0]}/settings`,
  'commands', 'automations', 'automations?tab=executions', 'automations?tab=analytics', 'automations/new', 'automations/new?template=nightly-tests', 'system', 'system?range=1h',
  'plugins', 'plugins?tab=catalog', 'search?q=TODO', ...['general', 'appearance', 'workspaces', 'automation', 'plugins', 'notifications', 'shortcuts', 'data', 'diagnostics'].map(s => `settings/${s}`)];
for (const r of routes) {
  await check(`route #/${r} renders without errors`, async () => {
    await go(r);
    await waitFor(`document.querySelector('.page') && !document.querySelector('.page > .empty.error') && document.querySelector('.crumbs .current')`);
    const crashed = await evaluate(`return [...document.querySelectorAll('.empty .e-title')].map(e => e.textContent).filter(t => /crashed|does not exist|Could not load/.test(t))`);
    if (crashed.length) throw new Error(crashed.join(', '));
    const overflow = await evaluate(`return document.querySelector('.content').scrollWidth - document.querySelector('.content').clientWidth`);
    if (overflow > 2) throw new Error(`horizontal overflow ${overflow}px`);
  });
}

await check('relaunching without a route reopens the last screen', async () => {
  await go('system?range=1h'); await sleep(800);
  if ((await apiCall('/ui-state')).route !== '#/system?range=1h') throw new Error('last route not persisted by the core');
  // A relaunch binds a new port, i.e. a new origin with empty browser storage: only core state survives.
  await evaluate(`localStorage.clear(); return true`);
  await cdp('Page.navigate', { url: `${base}/` });
  await waitFor(`location.hash === '#/system?range=1h' && document.querySelector('.sidebar a[aria-current=page]')?.textContent.includes('System')`, 10000);
});
await check('every button and link has an accessible name', async () => {
  for (const r of ['overview', 'projects', 'commands', 'automations/new', 'system', 'plugins', 'settings/shortcuts']) {
    await go(r); await sleep(300);
    const bad = await evaluate(`return [...document.querySelectorAll('button, a[href], [role=button], [role=switch], input:not([type=hidden]), [role=combobox]')]
      .filter(el => el.offsetParent !== null)
      .filter(el => !(el.getAttribute('aria-label') || el.getAttribute('aria-labelledby') || el.textContent.trim() || el.getAttribute('title') || (el.id && document.querySelector('label[for="' + el.id + '"]')) || el.getAttribute('placeholder')))
      .map(el => el.outerHTML.slice(0, 120))`);
    if (bad.length) throw new Error(`${r}: ${bad.length} unlabeled: ${bad[0]}`);
  }
});

await check('Ctrl+K opens the palette; typing and Enter navigates', async () => {
  await go('overview');
  await key('k', { ctrl: true }); await waitFor(`document.querySelector('.palette input')`);
  await type('system'); await sleep(150); await key('Enter');
  await waitFor(`location.hash === '#/system'`);
});
await check('Ctrl+P opens project search scoped to projects', async () => {
  await key('p', { ctrl: true }); await waitFor(`document.querySelector('.palette-scope')`);
  await type('alpha'); await sleep(150);
  const first = await evaluate(`return document.querySelector('.palette-item[aria-selected=true]')?.textContent`);
  if (!/alpha-api/.test(first)) throw new Error('first result: ' + first);
  await key('Enter'); await waitFor(`/^#\\/projects\\/\\d+$/.test(location.hash)`);
});
await check('Ctrl+, opens settings', async () => { await key(',', { ctrl: true }); await waitFor(`location.hash.startsWith('#/settings')`); });
await check('Ctrl+Shift+N opens "Add workspace"; Escape closes it', async () => {
  await key('N', { ctrl: true, shift: true, code: 'KeyN' }); await waitFor(`document.querySelector('[role=dialog] #ws-path')`);
  await key('Escape'); await waitFor(`!document.querySelector('[role=dialog]')`);
});
await check('sequence shortcut "g p" navigates to projects', async () => { await go('overview'); await key('g'); await key('p'); await waitFor(`location.hash === '#/projects'`); });
await check('Ctrl+B collapses the sidebar and persists it', async () => {
  const before = await evaluate(`return document.querySelector('.app').dataset.collapsed`);
  await key('b', { ctrl: true }); await sleep(300);
  const after = await evaluate(`return document.querySelector('.app').dataset.collapsed`);
  if (before === after) throw new Error('not toggled');
  await key('b', { ctrl: true });
});
await check('theme toggle switches and persists to config', async () => {
  await key('L', { ctrl: true, shift: true, code: 'KeyL' }); await sleep(600);
  const t = await evaluate(`return document.documentElement.dataset.theme`);
  const cfg = await apiCall('/config');
  if (t !== 'light' || cfg.config.ui.theme !== 'light') throw new Error(`theme ${t}, saved ${cfg.config.ui.theme}`);
  await shot('projects-light');
  await key('L', { ctrl: true, shift: true, code: 'KeyL' }); await sleep(500);
});
await check('project filter narrows results without losing focus', async () => {
  await go('projects'); await waitFor(`document.querySelector('#project-filter')`);
  await evaluate(`document.querySelector('#project-filter').focus(); return true`); await type('beta'); await sleep(400);
  const n = await evaluate(`return document.querySelectorAll('.project-card').length`);
  const focused = await evaluate(`return document.activeElement?.id`);
  if (n !== 1 || focused !== 'project-filter') throw new Error(`cards ${n}, focus ${focused}`);
});
await check('git view shows the uncommitted file of beta-web', async () => {
  const beta = (await apiCall('/projects')).find(p => p.name === 'beta-web');
  await go(`projects/${beta.id}/git`); await waitFor(`[...document.querySelectorAll('td')].some(td => td.textContent.includes('src/new.ts'))`);
});
await check('git tab pushes the unpushed commit to the upstream through the Command Center', async () => {
  const alpha = (await apiCall('/projects')).find(p => p.name === 'alpha-api');
  await go(`projects/${alpha.id}/git`);
  await waitFor(`[...document.querySelectorAll('button')].some(b => b.textContent.trim() === 'Push 1' && !b.disabled)`, 8000);
  await evaluate(`[...document.querySelectorAll('button')].find(b => b.textContent.trim() === 'Push 1').click()`);
  await waitFor(`[...document.querySelectorAll('.dialog button')].some(b => b.textContent.trim() === 'Push')`);
  await evaluate(`[...document.querySelectorAll('.dialog button')].find(b => b.textContent.trim() === 'Push').click()`);
  await waitFor(`location.hash.startsWith('#/commands/')`);
  for (let i = 0; i < 60; i++) { if (execFileSync('git', ['-C', remote, 'log', '--oneline']).toString().includes('add changelog')) break; await sleep(150); }
  if (!execFileSync('git', ['-C', remote, 'log', '--oneline']).toString().includes('add changelog')) throw new Error('commit did not reach the remote');
  // the project is re-analysed after the push: no longer ahead
  for (let i = 0; i < 40; i++) { const p = (await apiCall('/projects')).find(x => x.name === 'alpha-api'); if (p.git.ahead === 0) return; await sleep(150); }
  throw new Error('project still reports unpushed commits');
});
await check('a folder without git can be initialized from its Git tab', async () => {
  const gamma = (await apiCall('/projects')).find(p => p.name === 'gamma-scripts');
  await go(`projects/${gamma.id}/git`);
  await waitFor(`[...document.querySelectorAll('button')].some(b => b.textContent.trim() === 'Initialize repository')`);
  await evaluate(`[...document.querySelectorAll('button')].find(b => b.textContent.trim() === 'Initialize repository').click()`);
  await waitFor(`location.hash.startsWith('#/commands/')`);
  for (let i = 0; i < 40; i++) { const p = (await apiCall('/projects')).find(x => x.name === 'gamma-scripts'); if (p.is_git) return; await sleep(150); }
  throw new Error('gamma-scripts was not re-analysed as a git repository');
});
await check('Command Center runs a real command and streams its output', async () => {
  const alpha = (await apiCall('/projects')).find(p => p.name === 'alpha-api');
  await go(`commands?project=${alpha.id}`); await waitFor(`document.querySelector('#cc-input')`);
  await evaluate(`const i = document.querySelector('#cc-input'); i.focus(); i.value = 'git log --oneline'; return true`); await key('Enter');
  await waitFor(`document.querySelector('.terminal')?.textContent.includes('init alpha-api')`, 10000);
  await shot('command-center');
});
await check('Command Center rejects a non-allowlisted program with guidance', async () => {
  await evaluate(`const i = document.querySelector('#cc-input'); i.value = 'curl example.com'; return true`); await evaluate(`document.querySelector('#cc-input').focus(); return true`); await key('Enter');
  await waitFor(`document.body.textContent.includes('Program not allowed')`);
}, { expectStatus: [403] });
await check('Studio: template → save → run → run succeeds with step overlay', async () => {
  await go('automations/new?template=new-projects'); await waitFor(`document.querySelectorAll('.node').length === 2`);
  await key('s', { ctrl: true }); await waitFor(`/^#\\/automations\\/[0-9a-f]{32}$/.test(location.hash)`, 8000);
  const wfs = await apiCall('/workflows'); if (!wfs.some(w => w.name === 'Announce new projects')) throw new Error('not saved');
  await shot('studio');
  await evaluate(`[...document.querySelectorAll('.topbar .btn')].find(b => b.textContent.trim() === 'Run').click(); return true`);
  await waitFor(`document.querySelector('.node[data-status="succeeded"]')`, 10000);
});
await check('Studio validation blocks saving an incomplete exec step', async () => {
  await go('automations/new'); await waitFor(`document.querySelector('.lib-item')`);
  await evaluate(`[...document.querySelectorAll('.lib-item')].find(b => b.textContent.includes('Run command')).click(); return true`);
  await key('s', { ctrl: true }); await sleep(500);
  const issues = await evaluate(`return document.querySelector('.studio-bottom').textContent`);
  if (!/Program is required/.test(issues)) throw new Error('no validation message');
  if ((await evaluate(`return location.hash`)) !== '#/automations/new') throw new Error('navigated away');
});
await check('analytics reflect the executed run', async () => {
  await go('automations?tab=analytics'); await waitFor(`document.querySelector('.metric .v')`);
  const txt = await evaluate(`return document.querySelector('.grid.g-metrics').textContent`);
  if (!/Executions\s*1/.test(txt)) throw new Error(txt.slice(0, 120));
});
await check('plugin catalog lists bundled plugins and installs one', async () => {
  await go('plugins?tab=catalog'); await waitFor(`document.querySelectorAll('.plugin-card').length >= 2`);
  await evaluate(`[...document.querySelectorAll('.plugin-card')].find(c => c.textContent.includes('event-stats')).querySelector('.btn.primary').click(); return true`);
  await waitFor(`document.querySelector('[role=dialog]')?.textContent.includes('events:subscribe')`, 8000);
  await key('Escape');
  const ps = await apiCall('/plugins'); if (!ps.some(p => p.name === 'event-stats')) throw new Error('not installed');
});
await check('installed plugin can be enabled and disabled from its card', async () => {
  await go('plugins');
  const card = `[...document.querySelectorAll('.plugin-card')].find(c => c.textContent.includes('event-stats'))`;
  const btn = (label) => `${card}?.querySelector && [...${card}.querySelectorAll('button')].find(b => b.textContent.trim() === '${label}')`;
  await waitFor(btn('Review & enable'));
  await evaluate(`${btn('Review & enable')}.click()`);
  await waitFor(`[...document.querySelectorAll('.dialog button')].some(b => b.textContent.trim() === 'Enable')`);
  await evaluate(`[...document.querySelectorAll('.dialog button')].find(b => b.textContent.trim() === 'Enable').click()`);
  await waitFor(btn('Disable'), 10000);
  for (let i = 0; i < 40; i++) { if ((await apiCall('/plugins')).find(p => p.name === 'event-stats')?.enabled) break; await sleep(150); }
  if (!(await apiCall('/plugins')).find(p => p.name === 'event-stats')?.enabled) throw new Error('plugin not enabled');
  await evaluate(`${btn('Disable')}.click()`);
  await waitFor(btn('Review & enable'), 10000);
  if ((await apiCall('/plugins')).find(p => p.name === 'event-stats')?.enabled) throw new Error('plugin still enabled');
});
await check('settings save persists and invalid values are rejected in place', async () => {
  await go('settings/general'); await waitFor(`document.querySelector('.panel-foot .btn.primary')`);
  await evaluate(`const i = [...document.querySelectorAll('.field')].find(f => f.textContent.includes('Sample interval while watching')).querySelector('input'); i.value = '10'; i.dispatchEvent(new Event('input')); return true`);
  await evaluate(`document.querySelector('.panel-foot .btn.primary').click(); return true`);
  await waitFor(`document.body.textContent.includes('Not saved')`);
  const cfg = await apiCall('/config'); if (cfg.config.monitor.sample_interval_ms !== 2000) throw new Error('invalid value was persisted');
}, { expectStatus: [400] });
await check('system view renders live charts with data', async () => {
  await go('system'); await sleep(4500);
  const paths = await evaluate(`return document.querySelectorAll('.ts-chart path').length`);
  if (paths < 4) throw new Error('charts empty: ' + paths);
  await shot('system');
});
await check('dashboard lists active processes and links into a filtered process table', async () => {
  await go('overview');
  await waitFor(`[...document.querySelectorAll('.panel h2')].some(e => e.textContent === 'Active processes') && document.querySelector('a.list-row[href^="#/system?proc="]')`, 15000);
  const name = await evaluate(`const a = document.querySelector('a.list-row[href^="#/system?proc="]'); a.click(); return decodeURIComponent(a.getAttribute('href').split('proc=')[1])`);
  await waitFor(`location.hash.startsWith('#/system') && document.querySelector('input[aria-label="Filter processes"]')?.value === ${JSON.stringify(name)}`);
  const ok = await evaluate(`return [...document.querySelectorAll('table[aria-label="Top processes"] tbody tr')].every(r => r.textContent.toLowerCase().includes(${JSON.stringify(name.toLowerCase())}))`);
  if (!ok) throw new Error('process table not filtered to ' + name);
});
await check('time axes never repeat a label', async () => {
  await go('overview'); await sleep(2500);
  const dup = await evaluate(`return [...document.querySelectorAll('.ts-chart svg')].map(svg => [...svg.querySelectorAll('g.axis text')].filter(t => /:/.test(t.textContent)).map(t => t.textContent)).find(l => new Set(l).size !== l.length) || null`);
  if (dup) throw new Error('duplicate tick labels: ' + dup.join(', '));
});
await check('runs-per-day chart drills into that day\'s executions', async () => {
  await go('overview');
  await waitFor(`document.querySelector('svg[aria-label^="Workflow runs per day"] rect[data-i]')`, 8000);
  await evaluate(`const r = [...document.querySelectorAll('svg[aria-label^="Workflow runs per day"] rect[data-i]')].pop(); r.dispatchEvent(new MouseEvent('click', { bubbles: true }))`);
  await waitFor(`location.hash.includes('tab=executions') && location.hash.includes('day=') && [...document.querySelectorAll('button')].some(b => b.textContent.startsWith('Day:'))`);
  const rows = await evaluate(`return document.querySelectorAll('table[aria-label="Workflow executions"] tbody tr').length`);
  if (rows < 1) throw new Error('expected today\'s run in the day-filtered list');
});
await check('content area has no horizontal overflow at desktop width', async () => {
  for (const r of ['overview', 'system', 'automations?tab=executions', 'plugins', 'commands']) {
    await go(r); await sleep(1200);
    const o = await evaluate(`const c = document.querySelector('main.content'); return c.scrollWidth - c.clientWidth`);
    if (o > 1) throw new Error(`#/${r} overflows its content area by ${o}px`);
  }
});
await check('layout adapts to a narrow window without overflow', async () => {
  await cdp('Emulation.setDeviceMetricsOverride', { width: 860, height: 800, deviceScaleFactor: 1, mobile: false });
  for (const r of ['overview', 'projects', 'system', 'automations/new']) {
    await go(r); await sleep(400);
    const o = await evaluate(`return document.documentElement.scrollWidth - document.documentElement.clientWidth`);
    if (o > 2) throw new Error(`${r}: page overflows by ${o}px`);
  }
  await go('projects'); await sleep(500); await shot('narrow-projects', 860, 800);
  await cdp('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
});
await check('widening the window again leaves no overflow', async () => {
  await cdp('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  await go('overview'); await sleep(1500);
  const o = await evaluate(`const c = document.querySelector('main.content'); return [c.scrollWidth - c.clientWidth, [...c.querySelectorAll('*')].filter(e => e.getBoundingClientRect().right > c.getBoundingClientRect().right + 1).slice(0, 5).map(e => e.tagName + '.' + (e.className.baseVal ?? e.className) + ' ' + Math.round(e.getBoundingClientRect().right))]`);
  if (o[0] > 1) throw new Error(`overview overflows by ${o[0]}px: ${o[1].join(' | ')}`);
  const d = await evaluate(`const e = document.documentElement; return [e.scrollWidth - e.clientWidth, [...document.body.querySelectorAll('*')].filter(x => x.getBoundingClientRect().right > e.clientWidth + 1).slice(0, 6).map(x => x.tagName + '.' + (x.className.baseVal ?? x.className) + ' ' + Math.round(x.getBoundingClientRect().right))]`);
  if (d[0] > 1) throw new Error(`document overflows by ${d[0]}px: ${d[1].join(' | ')}`);
});
if (SHOTS) { await go('overview'); await sleep(1500); await evaluate(`const c = document.querySelector('main.content'); c.scrollTop = c.scrollHeight`); await shot('overview-lower'); }
if (SHOTS) for (const [r, n] of [['overview', 'overview'], ['projects', 'projects'], ['projects?tab=insights', 'project-insights'], ['automations?tab=analytics', 'automation-analytics'], ['plugins', 'plugins'], ['settings/shortcuts', 'settings-shortcuts'], ['automations/new?template=nightly-tests', 'studio-branch'], ['system', 'system-full'], ['projects/1/git', 'project-git'], ['commands', 'commands']]) { await go(r); await sleep(1500); await shot(n); }

// ------------------------------------------------------------------ report
sock.close(); chrome.kill('SIGKILL'); daemon.kill('SIGINT');
await sleep(300);
try { rmSync(tmp, { recursive: true, force: true }); } catch { /* best effort */ }
for (const [s, n, m] of results) console.log(`${s === 'ok' ? '✔' : '✘'} ${n}${m ? `\n    → ${m}` : ''}`);
console.log(`\n${results.length - failures} passed, ${failures} failed`);
process.exit(failures ? 1 : 0);
