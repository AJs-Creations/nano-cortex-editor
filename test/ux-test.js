// UX test: drives the pro editor (demo data) with real mouse, wheel and
// keyboard input, checks UI state and the Bluetooth packets each action
// produces, and saves a screenshot per step to test-output/.
//   npm run test:ux            (macOS / Windows)
//   xvfb-run -a npm run test:ux   (Linux without a display)
const { app, BrowserWindow, nativeImage, ipcMain, clipboard } = require('electron');
const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const { spawn } = require('child_process');

const PAGE = process.env.PAGE || path.join(__dirname, '..', 'pro', 'index.html');
const OUT = process.env.OUT || path.join(__dirname, '..', 'test-output');
const MOD = process.platform === 'darwin' ? 'meta' : 'control'; // ⌘ on Mac, Ctrl elsewhere
fs.mkdirSync(OUT, { recursive: true });

const results = [];
const consoleErrors = [];
const LINKS = require('../pro/links');
const opened = [];   // outside links the page tried to open (handed to the window-open handler below, never shown)
let win, wc;
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const js = (code) => wc.executeJavaScript(code);
const frame = () => js('new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))');

function check(name, ok, detail = '') {
  results.push({ name, ok: !!ok, detail });
  console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail ? '  — ' + detail : ''));
}

// ---------------------------------------------------------------- waiting on conditions, not on the clock
// Every wait below returns as soon as its condition holds; the timeout only bounds a failure. GitHub's
// macOS VMs are several times slower than a desktop Mac and stall now and then, so the bound is generous.
const TIMEOUT = Number(process.env.UX_TIMEOUT) || 5000;
// Polls `cond` (an async function, or page JS as a string) until it is truthy; returns its last value.
async function waitFor(cond, opts = {}) {   // opts: { timeout, interval }, or the timeout alone
  const { timeout = TIMEOUT, interval = 20 } = typeof opts === 'number' ? { timeout: opts } : opts;
  const t0 = Date.now();
  for (;;) {
    const v = await (typeof cond === 'string' ? js(cond) : cond());
    if (v) return v;
    if (Date.now() - t0 > timeout) { console.log('  … waited ' + timeout + ' ms in vain for: ' + String(cond).replace(/\s+/g, ' ').slice(0, 140)); return v; }
    await sleep(interval);
  }
}
// Waits until page JS `code` returns the same value twice, `gap` ms apart (a transition has finished).
async function stable(code, { gap = 100, timeout = TIMEOUT } = {}) {
  let prev = await js(code);
  for (const t0 = Date.now(); Date.now() - t0 < timeout;) {
    await sleep(gap);
    const v = await js(code);
    if (v === prev) return v;
    prev = v;
  }
  return prev;
}
// check() once `cond` holds (or the timeout passes). For conditions that become true after an async reply.
async function checkSoon(name, cond, detail) {
  const ok = await waitFor(cond);
  check(name, ok, typeof detail === 'function' ? await detail() : (detail || ''));
}

async function box(sel) {
  // Waits for the element (a popover or dialog may still be opening on a slow machine).
  const r = await waitFor(() => js(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (!e) return null; e.scrollIntoView({block:'nearest'}); const b = e.getBoundingClientRect(); return {x: b.left + b.width/2, y: b.top + b.height/2, w: b.width, h: b.height}; })()`));
  if (!r) throw new Error('No element for ' + sel);
  await frame();
  return r;
}
async function hitOk(sel, x, y) {
  return js(`(() => { const t = document.elementFromPoint(${x}, ${y}); const e = document.querySelector(${JSON.stringify(sel)}); return !!(t && e && (e === t || e.contains(t))); })()`);
}
// For the report of a click that would miss: what is there instead, and where the target is now (it may have moved).
const whatIsAt = (sel, x, y) => js(`(() => { const t = document.elementFromPoint(${x}, ${y}), e = document.querySelector(${JSON.stringify(sel)}), b = e && e.getBoundingClientRect(), n = document.getElementById('linkNotice');
  return 'at ' + [${x}, ${y}] + ' is ' + (t ? t.tagName.toLowerCase() + (t.id ? '#' + t.id : '') + [...t.classList].map(c => '.' + c).join('') : 'nothing') + ', the target is ' + (b ? 'now around ' + [b.left + b.width / 2, b.top + b.height / 2].map(Math.round) : 'gone') + (n && !n.hidden ? ', and the notice about a missing answer shows' : ''); })()`);
async function click(sel, opts = {}) {
  const b = await box(sel);
  const x = Math.round(b.x + (opts.dx || 0)), y = Math.round(b.y + (opts.dy || 0));
  if (!opts.dx && !opts.dy && !(await hitOk(sel, x, y))) check('click target not obscured: ' + sel, false, await whatIsAt(sel, x, y));
  wc.sendInputEvent({ type: 'mouseMove', x, y });
  wc.sendInputEvent({ type: 'mouseDown', x, y, button: 'left', clickCount: opts.count || 1 });
  wc.sendInputEvent({ type: 'mouseUp', x, y, button: 'left', clickCount: opts.count || 1 });
  await sleep(40); await frame();
}
async function clickWhileReceiving(sel, receive) {
  const b = await box(sel);
  const x = Math.round(b.x), y = Math.round(b.y);
  wc.sendInputEvent({ type: 'mouseMove', x, y });
  wc.sendInputEvent({ type: 'mouseDown', x, y, button: 'left', clickCount: 1 });
  // Deliver the report before the demo write can finish and release the
  // optimistic target; the redraw itself is allowed to happen while pressed.
  await receive();
  await sleep(35); await frame();
  wc.sendInputEvent({ type: 'mouseUp', x, y, button: 'left', clickCount: 1 });
  await sleep(40); await frame();
}
async function rightClickWhileReceiving(sel, receive) {
  const b = await box(sel);
  const x = Math.round(b.x), y = Math.round(b.y);
  wc.sendInputEvent({ type: 'mouseMove', x, y });
  wc.sendInputEvent({ type: 'mouseDown', x, y, button: 'right', clickCount: 1 });
  await receive();
  await sleep(35); await frame();
  wc.sendInputEvent({ type: 'mouseUp', x, y, button: 'right', clickCount: 1 });
  const afterRelease = await js('!!document.querySelector(".ctx")');
  await sleep(40); await frame();
  const afterWait = await js('!!document.querySelector(".ctx")');
  return { afterRelease, afterWait };
}
async function rightClick(sel) {
  const b = await box(sel);
  const x = Math.round(b.x), y = Math.round(b.y);
  wc.sendInputEvent({ type: 'mouseMove', x, y });
  wc.sendInputEvent({ type: 'mouseDown', x, y, button: 'right', clickCount: 1 });
  wc.sendInputEvent({ type: 'mouseUp', x, y, button: 'right', clickCount: 1 });
  await sleep(60); await frame();
}
const ctxItem = (label) => `[...document.querySelectorAll(".ctx-item")].find(b => b.textContent.startsWith(${JSON.stringify(label)}))`;
async function dblclick(sel) {
  await click(sel, { count: 1 });
  await click(sel, { count: 2 });
}
async function drag(sel, dy, modifiers = [], beforeUp = null) {
  const b = await box(sel);
  const x = Math.round(b.x), y = Math.round(b.y);
  if (!(await hitOk(sel, x, y))) check('drag target not obscured: ' + sel, false, await whatIsAt(sel, x, y));
  wc.sendInputEvent({ type: 'mouseMove', x, y });
  wc.sendInputEvent({ type: 'mouseDown', x, y, button: 'left', clickCount: 1 });
  const steps = 12;
  for (let i = 1; i <= steps; i++) {
    wc.sendInputEvent({ type: 'mouseMove', x, y: Math.round(y - (dy * i) / steps), modifiers, button: 'left' });
    await sleep(12);
  }
  if (beforeUp) await beforeUp();
  wc.sendInputEvent({ type: 'mouseUp', x, y: Math.round(y - dy), button: 'left', clickCount: 1 });
  await sleep(60); await frame();
}
async function wheel(sel, deltaY, n = 1) {
  const b = await box(sel);
  for (let i = 0; i < n; i++) {
    wc.sendInputEvent({ type: 'mouseWheel', x: Math.round(b.x), y: Math.round(b.y), deltaX: 0, deltaY, canScroll: true });
    await sleep(20);
  }
  await frame();
}
async function key(keyCode, modifiers = []) {
  wc.sendInputEvent({ type: 'keyDown', keyCode, modifiers });
  if (keyCode.length === 1 && !modifiers.includes(MOD)) wc.sendInputEvent({ type: 'char', keyCode, modifiers });
  wc.sendInputEvent({ type: 'keyUp', keyCode, modifiers });
  await sleep(40); await frame();
}
async function type(text) {
  for (const ch of text) { wc.sendInputEvent({ type: 'char', keyCode: ch }); await sleep(8); }
  await frame();
}
async function shot(name) {
  await frame(); await sleep(120);
  const img = await wc.capturePage();
  fs.writeFileSync(path.join(OUT, name + '.png'), img.toPNG());
}
// Packets: the Activity log numbers every line (logSeq), so a mark survives the log's trim of old lines.
const txCount = () => js('__ui.logSeq');
const lastTx = () => js('(__ui.logs.filter(l => l.cls === "tx").slice(-1)[0] || {}).text || ""');
const txSince = async (n) => js(`__ui.logs.filter(l => l.cls === "tx" && l.seq > ${n}).map(l => l.text)`);
const lastTxSeq = () => js('(__ui.logs.filter(l => l.cls === "tx").slice(-1)[0] || { seq: 0 }).seq');
// Nothing is being read either: a preset move starts only then (the editor says so otherwise).
const readsIdle = () => waitFor('state.stateMode === "idle" && !state.protocol.presetLoad && !state.presetLoadTimer && !state.pendingParamBlock && !state.paramRefreshQueue.length && !gattWriteQueue.length && !gattWritePumpRunning && !(fxReads.again && !fxReads.owed) && !NanoLive.readingList', { timeout: 10000 });
// The core's GATT write queue is empty and no FX parameter read is in flight.
const writesIdle = () => js('gattWriteQueue.length === 0 && !gattWritePumpRunning && !state.pendingParamBlock && !state.paramRefreshQueue.length');
// Waits until the writes have stopped: the queue is idle and no packet went out for `quiet` ms.
async function settle({ quiet = 350, timeout = TIMEOUT } = {}) {
  const t0 = Date.now();
  let last = await lastTxSeq(), since = Date.now();
  while (Date.now() - t0 < timeout) {
    await sleep(25);
    const n = await lastTxSeq();
    if (n !== last) { last = n; since = Date.now(); }
    else if (Date.now() - since >= quiet && await writesIdle()) return true;
  }
  console.log('  … writes did not settle within ' + timeout + ' ms');
  return false;
}
// A mark for txSince() taken once earlier writes have left (so they can't be counted as this step's).
async function mark(opts) { await settle(opts); return txCount(); }
// The packets sent since `n0`, once `ready(packets)` holds (by default: at least one was sent) and the
// writes have settled, so exact counts see every packet that is coming and nothing from the next step.
async function txWait(n0, ready = (tx) => tx.length > 0, opts) {
  await waitFor(async () => ready(await txSince(n0)), opts);
  await settle(opts);
  return txSince(n0);
}

// The demo pedal answers again (__demo.hooks.dropStateReads off). After 3 s without an answer the editor asks for the lists as
// well; that answer was dropped too and comes now. The demo pedal makes up for the others itself. Still missing after 10 s, it
// would bring the notice about a missing answer, which moves the page down, perhaps just between aiming and clicking.
const answersAgain = () => js(`__demo.hooks.dropStateReads = false; while (fxReads.kinds.lists.asked.length) fxReads.answered('lists'); 0`);
const NONE_MISSING = 'fxReads.kinds.state.asked.length + fxReads.kinds.lists.asked.length === 0 && document.getElementById("linkNotice").hidden';

// Reload the editor page (demo restarts) and wait until it has booted.
// Booted = demo connected and the first preset rendered (a slow CI runner can connect before the header exists).
const BOOTED = 'typeof __ui !== "undefined" && __ui.demo && state.connected && !!document.querySelector(".preset-title .name")?.textContent';
// Load the demo with a query (e.g. '&demoFirmware=2.2.1'); '' is the plain demo (firmware 2.3.0).
async function loadDemo(query) {
  const loaded = new Promise(r => wc.once('did-finish-load', r));
  await win.loadURL('file://' + PAGE + '?demo' + query);
  await loaded; await waitFor(BOOTED); await settle(); await frame();
}
// On a pedal with NanOS 2.3+ the metronome window opens on its Pedal tab; the computer metronome's checks use Computer.
async function toComputerTab() {
  if (await js('!!document.getElementById("metroTabs") && !document.getElementById("metroTabs").hidden')) { await click('[data-fk="metro-tab-computer"]'); await waitFor('__metro.state.tab === "computer"'); }
}
async function reloadPage() {
  const loaded = new Promise(r => wc.once('did-finish-load', r));
  wc.reload();
  await loaded; await waitFor(BOOTED); await settle(); await frame();
}
// A typed frame as the Activity log prints it: [len] C0 [payload] [u32 LE type].
const hexBytes = (bytes) => bytes.map(b => b.toString(16).toUpperCase().padStart(2, '0')).join(' ');
const frameHex = (payload, type) => { const f = [0, 0xC0, ...payload, type & 255, (type >> 8) & 255, 0, 0]; f[0] = f.length - 2; return hexBytes(f); };
const utf8 = (text) => [...Buffer.from(text, 'utf8')];
const toastText = () => js('document.getElementById("toast").textContent');
// Computed colours come back as rgb(…) or, for color-mix(), as color(srgb r g b) in 0..1.
const rgbOf = (css) => {
  let m = /^rgba?\(([\d.]+),\s*([\d.]+),\s*([\d.]+)/.exec(css || '');
  if (m) return [+m[1], +m[2], +m[3]];
  m = /^color\(srgb ([\d.]+) ([\d.]+) ([\d.]+)/.exec(css || '');
  return m ? [m[1] * 255, m[2] * 255, m[3] * 255].map(Math.round) : null;
};

// AI assistants (MCP): the shell's agent half (src/mcp-shell.js, the module main uses) on a temporary NANO_MCP_DIR,
// wired to this window. The window's preload is the nanoAgent + nanoLibrary blocks of src/editor-preload.js.
const agentT = { on: false, opened: [], focus: 0, log: [] };
function setUpAgent() {
  const { createAgentShell } = require('../src/mcp-shell');
  const { setupInfo } = require('../src/mcp-setup');
  const { createPresetLibrary } = require('../src/preset-library');
  const tmp = fs.realpathSync(os.tmpdir());
  agentT.dir = fs.mkdtempSync(path.join(tmp, 'nano-mcp-'));
  fs.chmodSync(agentT.dir, 0o700);
  agentT.home = fs.mkdtempSync(path.join(tmp, 'nano-home-'));
  agentT.libraryDir = path.join(agentT.home, 'Nano Cortex Library');
  agentT.env = { ...process.env, NANO_MCP_DIR: agentT.dir, APPDATA: path.join(agentT.home, 'AppData'), CODEX_HOME: path.join(agentT.home, '.codex') };
  agentT.setup = setupInfo({ exe: process.execPath, helper: path.join(__dirname, '..', 'mcp', 'helper.js'), env: agentT.env, home: agentT.home });
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'editor-preload.js'), 'utf8');
  const block = /\/\/ <nanoAgent>[\s\S]*?\/\/ <\/nanoAgent>/.exec(src);
  if (!block) throw new Error('src/editor-preload.js has no // <nanoAgent> … // </nanoAgent> block');
  const libBlock = /\/\/ <nanoLibrary>[\s\S]*?\/\/ <\/nanoLibrary>/.exec(src);
  if (!libBlock) throw new Error('src/editor-preload.js has no // <nanoLibrary> … // </nanoLibrary> block');
  agentT.preload = path.join(agentT.home, 'agent-preload.js');
  fs.writeFileSync(agentT.preload, "const { contextBridge, ipcRenderer } = require('electron');\n" + block[0] + '\n' + libBlock[0] + '\n');
  agentT.library = createPresetLibrary({
    dir: agentT.libraryDir,
    formatDir: path.join(__dirname, '..', 'format'),
    log: (line) => agentT.log.push('[preset-library] ' + line),
  });
  agentT.onLibraryGet = null;
  agentT.libraryExportsDir = path.join(agentT.home, 'exports');
  agentT.libraryReveals = 0;
  agentT.nextExportFilename = null;
  agentT.exports = [];
  agentT._exportWaiters = [];
  const recordAgentExport = (entry) => {
    agentT.exports.push(entry);
    const waiters = agentT._exportWaiters.splice(0);
    for (const wake of waiters) wake();
  };
  agentT.waitForExport = (afterIndex, kind, timeoutMs = 10000) => {
    const find = () => agentT.exports.slice(afterIndex).find((e) => !kind || e.kind === kind);
    const existing = find();
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const onUpdate = () => {
        const hit = find();
        if (!hit) { agentT._exportWaiters.push(onUpdate); return; }
        clearTimeout(timer);
        resolve(hit);
      };
      const timer = setTimeout(() => {
        const i = agentT._exportWaiters.indexOf(onUpdate);
        if (i >= 0) agentT._exportWaiters.splice(i, 1);
        reject(new Error(`Timed out waiting for agentT ${kind || 'any'} export after index ${afterIndex}`));
      }, timeoutMs);
      agentT._exportWaiters.push(onUpdate);
    });
  };
  ipcMain.handle('preset-library', async (e, op, arg) => {
    if (!(wc && !wc.isDestroyed() && e.sender === wc)) return { ok: false, error: 'Not allowed.' };
    const cleanOp = String(op);
    const cleanArg = arg && typeof arg === 'object' ? arg : {};
    if (cleanOp === 'reveal') {
      agentT.libraryReveals++;
      return { ok: true, dir: agentT.libraryDir };
    }
    if (cleanOp === 'export-preset') {
      const subDir = path.join(agentT.libraryExportsDir, 'exp-' + Date.now() + '-' + Math.random().toString(16).slice(2, 6));
      fs.mkdirSync(subDir, { recursive: true });
      const fileName = agentT.nextExportFilename || 'exported.nano-preset.json';
      agentT.nextExportFilename = null;
      const targetPath = path.join(subDir, fileName);
      const res = await agentT.library.exportPresetToPath({
        library_id: cleanArg.library_id,
        includeIrWav: Boolean(cleanArg.includeIrWav),
        targetPath,
      });
      recordAgentExport({ kind: 'preset', subDir, targetPath, res });
      return res && res.ok ? { ...res, targetPath } : res;
    }
    if (cleanOp === 'export-backup') {
      const subDir = path.join(agentT.libraryExportsDir, 'bk-' + Date.now());
      fs.mkdirSync(subDir, { recursive: true });
      const targetPath = path.join(subDir, 'backup-' + cleanArg.backupId + '.nano-backup.json');
      const res = await agentT.library.exportBackupToPath({ backupId: cleanArg.backupId, targetPath });
      recordAgentExport({ kind: 'backup', subDir, targetPath, res });
      return res;
    }
    if (cleanOp === 'export-restore-report') {
      const subDir = path.join(agentT.libraryExportsDir, 'rr-' + Date.now());
      fs.mkdirSync(subDir, { recursive: true });
      const targetPath = path.join(subDir, 'restore-report-' + (cleanArg.backupId || 'restore') + '.txt');
      const res = await agentT.library.exportRestoreReportToPath({ text: String(cleanArg.text || ''), targetPath });
      recordAgentExport({ kind: 'restore-report', subDir, targetPath, res });
      return res && res.ok ? { ...res, targetPath } : res;
    }
    const r = await agentT.library.handle(cleanOp, cleanArg);
    if (cleanOp === 'get' && agentT.onLibraryGet) {
      const fn = agentT.onLibraryGet;
      agentT.onLibraryGet = null;
      await fn(cleanArg, r);
    }
    return r;
  });
  agentT.shell = createAgentShell({
    ipcMain, getPage: () => wc, env: agentT.env, version: require('../package.json').version, setup: agentT.setup,
    store: { get: () => agentT.on, set: (v) => { agentT.on = v; } },
    cloud: {
      search: async () => ({ ok: false, error: 'no Cortex Cloud in the UX test' }), bundle: async () => ({ ok: false, error: 'no Cortex Cloud in the UX test' }),
      open: (id) => { agentT.opened.push(id); return true; }, signedIn: () => null,
    },
    focusWindow: () => { agentT.focus++; },
    log: (line) => agentT.log.push(line),
  });
}

async function run() {
  // ---------------------------------------------------------------- boot
  await waitFor(BOOTED); await settle();
  // Start like a fresh install (a previous run may have left an accent, a sound or a tempo behind).
  if (await js('Object.keys(localStorage).some(k => k.startsWith("settings.") || k === "metronome" || k === "pedalMetronome")')) {
    await js('Object.keys(localStorage).filter(k => k.startsWith("settings.") || k === "metronome" || k === "pedalMetronome").forEach(k => localStorage.removeItem(k))');
    await reloadPage();
  }
  check('a fresh install opens the metronome at 100 BPM', (await js('__metro.state.bpm')) === 100, String(await js('__metro.state.bpm')));
  check('demo starts automatically with ?demo', await js('__ui.demo && state.connected'));
  check('veil really hidden when connected', await js('getComputedStyle(document.getElementById("veil")).display === "none"'));
  check('header shows preset name', (await js('document.querySelector(".preset-title .name").textContent')) === 'JP2C Lead');
  check('8 chain nodes', (await js('document.querySelectorAll(".node").length')) === 8);
  check('chain nodes have gaps for the cable', await js(`(() => { const r = [...document.querySelectorAll('.node')].map(n => n.getBoundingClientRect()); return r.every((b, i) => i === 0 || b.left - r[i-1].right >= 16); })()`));
  const clipped = async () => js(`[...document.querySelectorAll('.node .stage, .node .sub')].filter(e => e.scrollWidth > e.clientWidth + 1).map(e => e.textContent)`);
  check('no node label is truncated at 1400px', (await clipped()).length === 0, JSON.stringify(await clipped()));
  check('64 presets listed', (await js('document.querySelectorAll(".preset-row").length')) === 64);
  check('active preset row highlighted', (await js('document.querySelector(".preset-row.active .t").textContent')) === 'JP2C Lead');
  check('default inspector is Capture', (await js('document.querySelector(".insp-head h1").textContent')) === 'Capture');
  // Effect slots take their category's colour; Reverb is soft pink, so a delay next to a reverb no longer looks the same.
  const nodeColour = (k) => js(`(() => { const n = document.querySelector('[data-fk="node-${k}"]'); return n ? [n.style.getPropertyValue('--c').trim().toLowerCase(), getComputedStyle(n.querySelector('.stage')).color, n.querySelector('.model').textContent] : null; })()`);
  const delayNode = await nodeColour('post2'), reverbNode = await nodeColour('post3');
  check('a reverb\'s chain node is soft pink (#f570d6), the delay next to it stays #00ffdd', reverbNode && reverbNode[0] === '#f570d6' && reverbNode[1] === 'rgb(245, 112, 214)' && delayNode && delayNode[0] === '#00ffdd' && delayNode[1] === 'rgb(0, 255, 221)', JSON.stringify([delayNode, reverbNode]));
  check('every reverb model takes the reverb colour (the category map, not a model list)', await js(`state.blocks.post3.models.filter(m => m.category === 'Reverb').length > 3 && (() => { const b = state.blocks.post3, was = b.model; const ok = b.models.filter(m => m.category === 'Reverb').every(m => { b.model = m.name; return __stageColor('post3') === '#f570d6'; }); b.model = was; return ok; })()`));
  await shot('01-capture');

  // ---------------------------------------------------------------- developer tools: off by default
  // Settings → General → Advanced → Developer tools. Off (a fresh install): no Record, no Activity, no ⌘L, no
  // "Sent: …", no hashes or raw settings, and the shell's menu has no Classic Editor / Reload / Developer Tools.
  const shown = (sel) => js(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); return !!e && e.getClientRects().length > 0; })()`);
  const settingsUp = () => js('!!document.querySelector(".modal.settings-modal")');
  check('Developer tools are off on a fresh install', await js('!__devTools.on && !document.body.classList.contains("dev-tools") && localStorage.getItem("settings.devTools") === null'));
  check('dev tools off: no Record or Activity button in the status bar', !(await shown('#recBtn')) && !(await shown('#drawerBtn')) && await shown('#settingsBtn') && await shown('#keysBtn') && await shown('#supportBtn'));
  await js('document.activeElement.blur()');
  await key('l', [MOD]);
  check('dev tools off: ⌘L does nothing', await js('!__ui.drawerOpen && !document.getElementById("drawer").classList.contains("open")'));
  await js('document.getElementById("recBtn").click()');
  check('dev tools off: Record cannot be armed', await js('!__rec.on'));
  let dn = await mark();
  await dblclick('[data-fk="amp-gain"] svg');
  await txWait(dn);
  check('dev tools off: the log is still kept, the status bar shows no "Sent: …"', /^Sent: /.test(await js('__ui.lastAction')) && (await js('document.getElementById("lastAction").textContent')) === '' && (await txSince(dn)).length >= 1, await js('document.getElementById("lastAction").textContent'));
  await js('state.presetDirty = false; render(); document.activeElement.blur()'); await frame();
  await key('?'); await waitFor('!!document.querySelector(".modal .keys")');
  check('dev tools off: the shortcuts sheet has no ⌘L or Record row', await js('!!document.querySelector(".modal .keys") && ![...document.querySelectorAll(".modal .keys kbd")].some(k => /^(⌘|Ctrl\\+)L$/.test(k.textContent) || k.textContent === "Record")'));
  await key('Escape');
  await js('document.activeElement.blur()');
  await key(',', [MOD]); await waitFor(settingsUp);
  check('dev tools off: Settings → Advanced shows the switch, off, with its detail', await js('(() => { const b = document.querySelector(\'[data-fk="set-devtools"]\'); return !!b && b.textContent === "Developer tools" && b.getAttribute("aria-checked") === "false" && b.closest("section").querySelector("h3").textContent === "Advanced"; })()') && (await js('document.querySelector(\'[data-fk="set-devtools-note"]\').textContent')) === 'Shows the Activity log, session recording and protocol details. For troubleshooting and development.');
  check('dev tools off: no "Show the Activity drawer at launch" or recordings folder', !(await shown('[data-fk="set-drawer"]')) && !(await shown('[data-fk="set-reveal"]')));
  await click('[data-fk="set-tab-device"]');
  await waitFor(async () => (await js('document.querySelector(\'[data-fk="dev-serial"]\')?.textContent')) === 'NP00XXXXXX');
  check('dev tools off: Settings → Device has no Hash row and no Raw settings', !(await shown('[data-fk="dev-hash"]')) && !(await shown('[data-fk="dev-raw"]')) && await shown('[data-fk="dev-serial"]') && await shown('[data-fk="dev-brightness"]'));
  await key('Escape'); await waitFor(async () => !(await settingsUp())); await settle();
  await rightClick('[data-fk="capslot-1"]');
  await js(ctxItem('Info') + '.click()');
  await waitFor('!!document.querySelector(\'[data-fk="cap-author"]\')');
  check('dev tools off: capture Info… has no Hash line or Copy button', !(await shown('[data-fk="cap-hash"]')) && !(await shown('[data-fk="cap-copy"]')) && await shown('[data-fk="cap-author"]'));
  await key('Escape'); await waitFor('!document.querySelector(".cap-info")'); await settle();
  // the shell's menu (src/menu.js builds the template main.js uses)
  const { menuTemplate, menuLabels } = require('../src/menu');
  const menuFor = (devTools, isMac = true) => menuLabels(menuTemplate({ isMac, appName: 'Nano Cortex Editor', devTools, editorFlavor: 'pro', links: LINKS, a: new Proxy({}, { get: () => () => {} }) }));
  for (const mac of [true, false]) {
    const off = menuFor(false, mac), on = menuFor(true, mac);
    check('menu (' + (mac ? 'macOS' : 'Windows and Linux') + ', dev tools off): no Classic Editor, Reload Current or Developer Tools; Help → Show Log File', !off.includes('Classic Editor') && !off.includes('Reload Current') && !off.includes('Developer Tools') && off.includes('Show Log File') && off.includes('Library') && off.includes('Export Preset…') && off.includes('Import Preset…') && off.includes('Back Up Pedal…') && off.includes('Restore from Backup…'), off.join(','));
    check('menu (' + (mac ? 'macOS' : 'Windows and Linux') + ', dev tools on): Classic Editor, Reload Current and Developer Tools are back; Show Log File stays', on.includes('Classic Editor') && on.includes('Reload Current') && on.includes('Developer Tools') && on.includes('Show Log File') && on.includes('Export Preset…') && on.includes('Import Preset…') && on.includes('Back Up Pedal…') && on.includes('Restore from Backup…'), on.join(','));
  }
  // the log file on disk (src/activity-log.js, written by main for everyone): batched, capped at 2 MB, one old file
  {
    const { createActivityLog, rotateIfNeeded, MAX_BYTES } = require('../src/activity-log');
    const os = require('os');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nano-log-'));
    const file = path.join(dir, 'activity.log');
    check('the log file cap is 2 MB', MAX_BYTES === 2 * 1024 * 1024);
    const lg = createActivityLog(file, { max: 4096, flushMs: 50 });
    lg.write('TX Amp gain = 128: 0A C0 08 01', new Date(0));
    check('log lines are batched, not written per line', !fs.existsSync(file));
    await lg.flush();
    check('the log file is written with timestamps', fs.readFileSync(file, 'utf8') === '1970-01-01T00:00:00.000Z TX Amp gain = 128: 0A C0 08 01\n', JSON.stringify(fs.readFileSync(file, 'utf8')));
    for (let round = 0; round < 7; round++) { for (let i = 0; i < 10; i++) lg.write('RX line ' + round + '.' + i + ' ' + 'x'.repeat(40)); await lg.flush(); }
    const files = fs.readdirSync(dir).sort();
    const size = (f) => fs.statSync(path.join(dir, f)).size;
    check('rotation keeps the current file under the cap and one old file', files.join(',') === 'activity.1.log,activity.log' && size('activity.log') <= 4096 && size('activity.1.log') > 4096, files.map(f => f + ':' + size(f)).join(','));
    check('the newest lines are in activity.log', /RX line 6\.9 /.test(fs.readFileSync(file, 'utf8')));
    fs.writeFileSync(file, 'y'.repeat(5000));
    check('rotateIfNeeded moves an oversized file to activity.1.log, replacing the old one', rotateIfNeeded(file, 4096) && !fs.existsSync(file) && size('activity.1.log') === 5000 && !rotateIfNeeded(file, 4096));
    lg.write('after rotation'); lg.flushSync();
    check('writing continues in a fresh activity.log', fs.readFileSync(file, 'utf8').endsWith(' after rotation\n'));
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // ---------------------------------------------------------------- developer tools: on (once, with the real switch)
  await key(',', [MOD]); await waitFor(settingsUp);
  await click('[data-fk="set-devtools"]');
  check('the Developer tools switch is stored (settings.devTools)', (await js('localStorage.getItem("settings.devTools")')) === 'true' && await js('__devTools.on && document.body.classList.contains("dev-tools")'));
  check('dev tools on: the Activity-at-launch and recordings rows appear live in Settings', await shown('[data-fk="set-drawer"]') && await shown('[data-fk="set-reveal"]'));
  await click('[data-fk="set-tab-device"]');
  await waitFor(() => shown('[data-fk="dev-hash"]'));
  check('dev tools on: Settings → Device shows Hash and Raw settings', await shown('[data-fk="dev-hash"]') && await shown('[data-fk="dev-raw"]'));
  await key('Escape'); await waitFor(async () => !(await settingsUp())); await settle();
  check('dev tools on: Record and Activity are back in the status bar', await shown('#recBtn') && await shown('#drawerBtn'));
  check('dev tools on: the status bar shows the last "Sent: …"', /^Sent: /.test(await js('document.getElementById("lastAction").textContent')));

  // ---------------------------------------------------------------- capture amp knob
  // double-click reset (also puts Gain mid-travel for the drag tests)
  let n0 = await mark();
  await dblclick('[data-fk="amp-gain"] svg');
  check('double-click resets Gain to 50%', (await js('state.amp.gain')) === 128, String(await js('state.amp.gain')));
  check('reset is sent', (await txWait(n0, tx => tx.some(t => /Amp gain = 128/.test(t)))).some(t => /Amp gain = 128/.test(t)));
  await js('state.presetDirty = false; render()'); await frame();

  n0 = await mark();
  const gain0 = await js('state.amp.gain');
  check('Capture Level knob shows device-wide master label and tooltip; Capture volume shows per-preset tooltip', await js(`(() => {
    const lvl = document.querySelector('[data-fk="amp-level"]');
    const cap = document.querySelector('[data-fk="cap-vol"]');
    const tag = lvl && lvl.querySelector('.knob-tag');
    return !!(lvl && cap && lvl.classList.contains('device-wide') && tag && tag.textContent === 'Device-wide'
      && /Drag or scroll to adjust/i.test(lvl.title) && /Master output volume/i.test(lvl.title) && /not stored per preset/i.test(lvl.title)
      && /Capture volume/i.test(lvl.title) && /Drag or scroll to adjust/i.test(cap.title) && /Per-preset loudness/i.test(cap.title) && /Saved with the preset/i.test(cap.title));
  })()`));
  await drag('[data-fk="amp-gain"] svg', 40, [], async () => {
    const live = await waitFor(async () => (await txSince(n0)).some(t => /Amp gain/.test(t)));
    check('drag sends Gain while the pointer is held', live && (await txSince(n0)).some(t => /Amp gain/.test(t)), JSON.stringify(await txSince(n0)));
    await js('window.__activeKnob = document.querySelector("[data-fk=amp-gain]"); render()');
    await frame();
    check('a readback render waits for the active knob drag', await js('window.__activeKnob === document.querySelector("[data-fk=amp-gain]") && __ui.knobDragging'));
  });
  const gain1 = await js('state.amp.gain');
  check('dragging Gain up raises it', gain1 > gain0, gain0 + ' → ' + gain1);
  let tx = await txWait(n0);
  check('drag sends the final Gain value', tx.some(t => t.includes('Amp gain = ' + gain1 + ':')), JSON.stringify(tx));
  check('edit marks preset dirty', await js('!document.getElementById("dirtyMark").hidden && getComputedStyle(document.getElementById("dirtyMark")).display !== "none"'));
  check('Save button highlights when dirty', await js('document.getElementById("saveBtn").classList.contains("primary")'));

  // shift drag = fine
  const g2 = await js('state.amp.gain');
  await drag('[data-fk="amp-gain"] svg', 40, ['shift']);
  const g3 = await js('state.amp.gain');
  const coarse = gain1 - gain0, fine = g3 - g2;
  check('shift-drag moves ~10x less', fine > 0 && fine * 5 < coarse, `normal Δ${coarse}, fine Δ${fine}`);

  // tiny jitter (<2px) on mousedown is not treated as a drag
  n0 = await mark();
  await drag('[data-fk="amp-gain"] svg', 1);
  await settle();
  check('1px wobble is ignored (no write)', (await txSince(n0)).length === 0);

  // wheel: each changed value is sent live; the 160 ms quiet period only commits the UI edit.
  n0 = await mark();
  const v0 = await js('state.captureVolumeDb');
  await wheel('[data-fk="cap-vol"]', 100, 5); // +deltaY here = scroll up (verified)
  tx = await txWait(n0);
  const v1 = await js('state.captureVolumeDb');
  check('wheel up raises capture volume', v1 > v0, v0 + ' → ' + v1);
  check('5 wheel ticks → live writes with the final value', tx.length >= 1 && tx.every(t => /Capture volume/.test(t)) && tx[tx.length - 1].includes('Capture volume ' + v1.toFixed(1) + ' dB'), v1 + ' ' + JSON.stringify(tx));

  // keyboard on knob
  await click('[data-fk="amp-bass"] .label');
  const b0 = await js('state.amp.bass');
  n0 = await mark();
  await key('Up'); await key('Up'); await key('Up', ['shift']);
  tx = await txWait(n0);
  const b1 = await js('state.amp.bass');
  check('arrow keys adjust focused knob', b1 > b0, b0 + ' → ' + b1);
  check('knob keeps focus after re-render', await js('document.activeElement && document.activeElement.dataset.fk === "amp-bass"'));
  check('arrow keys send a live write', tx.length >= 1);

  // ---------------------------------------------------------------- pedal-originated live parameter reports
  const rxLiveParameter = (id, raw, omitId = false) => js(`(() => {
    const value = ${raw};
    const idField = ${omitId} ? [] : [0x18, ${id}];
    const payload = [0x08, 0x01, ...idField, ...(value ? [0x20, ...encodeVarint(value)] : []), 0x30, 0x01];
    const d = buildFrame(payload, 26);
    window.onC305({ target: { value: { buffer: d.buffer } } });
  })()`);
  const ampBeforePedal = await js('({...state.amp})');
  const capBeforePedal = await js('state.captureVolumeDb');
  const gateBeforePedal = await js('state.gate.params[0].value');
  const ampReports = [['gain', 0x00, 201, true], ['level', 0x01, 73], ['bass', 0x02, 182], ['mid', 0x03, 37], ['treble', 0x04, 224]];
  for (const [key, id, raw, omitId] of ampReports) {
    await rxLiveParameter(id, raw, omitId); await frame();
    check('pedal report updates ' + key, (await js(`state.amp.${key}`)) === raw, String(await js(`state.amp.${key}`)));
  }
  await rxLiveParameter(0x00, 0, true); await frame();
  check('pedal zero-gain report updates gain when both zero fields are omitted', await js('state.amp.gain === 0 && document.querySelector("[data-fk=amp-gain]").getAttribute("aria-valuenow") === "0"'));
  check('pedal MID report redraws the active knob', await js('document.querySelector("[data-fk=amp-mid]").getAttribute("aria-valuenow") === "37" && document.querySelector("[data-fk=amp-mid] .val").textContent === "15%"'));
  const capRaw = 191;
  await rxLiveParameter(0x0A, capRaw); await frame();
  check('pedal report updates capture volume', await js(`Math.abs(state.captureVolumeDb - (((${capRaw} - 128) / 127) * 12)) < 1e-9 && document.querySelector('[data-fk="cap-vol"] .val').textContent === '+6.0 dB'`));
  await js('__ui.selected = "gate"; render()'); await frame();
  await rxLiveParameter(0x0B, 158); await frame();
  check('pedal report updates gate reduction', await js('state.gate.params[0].value === 50 && document.querySelector("[data-fk=gate-red] .val").textContent === "50%"'));

  // Type 99 is the contextual FX parameter report: the block slot and
  // parameter index identify any effect parameter, while field 5 carries the
  // pedal's raw 0..255 value as a float32. Keep this test on a non-selected
  // block so it also verifies that switching to that block later uses the
  // value received from the pedal.
  const rxFXParameter = (blockSlot, paramIndex, raw) => js(`(() => {
    const payload = [0x08, 0x01, ...((${blockSlot}) ? [0x18, ${blockSlot}] : []), ...((${paramIndex}) ? [0x20, ${paramIndex}] : []), ...((${raw}) ? [0x2D, ...float32LE(${raw})] : [])];
    const d = buildFrame(payload, 99);
    window.onC305({ target: { value: { buffer: d.buffer } } });
  })()`);
  const rxFXEnable = (enableSlot, enabled, includeState = true) => js(`(() => {
    const payload = [0x08, 0x01, 0x18, ${enableSlot}, ...(${includeState} ? [0x20, ${enabled ? 0 : 1}] : [])];
    const d = buildFrame(payload, 31);
    window.onC305({ target: { value: { buffer: d.buffer } } });
  })()`);
  const rxPresetDirty = (dirty = true) => js(`(() => {
    const payload = [0x08, 0x01, ...(${dirty} ? [0x18, 0x01] : [])];
    const d = buildFrame(payload, 115);
    window.onC305({ target: { value: { buffer: d.buffer } } });
  })()`);
  const fxReportKeys = ['pre1', 'pre2', 'post1', 'post2', 'post3'];
  const fxBeforePedal = await js(`JSON.stringify(Object.fromEntries(${JSON.stringify(fxReportKeys)}.map(key => [key, { model: state.blocks[key].model, on: state.blocks[key].on, params: state.blocks[key].params }])))`);
  await js(`(() => {
    const b = state.blocks.pre2;
    const m = b.models.find(x => x.name === 'Green 808');
    b.model = m.name;
    b.params = structuredClone(m.params);
    b.on = true;
    __ui.selected = 'capture';
    render();
  })()`);
  await frame();
  await js(`(() => { for (const key of ${JSON.stringify(fxReportKeys)}) { const b = state.blocks[key]; const m = b.models.find(x => x.name !== 'None' && x.params && x.params.length); if (m && (!b.params || !b.params.length)) { b.model = m.name; b.params = structuredClone(m.params); } } render(); })()`);
  await frame();
  const fxReportRaw = [17, 51, 102, 153, 204];
  for (let slot = 0; slot < fxReportKeys.length; slot++) {
    const key = fxReportKeys[slot];
    const raw = fxReportRaw[slot];
    await rxFXParameter(slot, 0, raw); await frame();
    // Index 0 is a wire index: for a classic reverb (Mix last on the wire) it is Decay, not the first knob.
    const wire0 = `state.blocks.${key}.params.find(p => (p.wireIndex === undefined ? p.index : p.wireIndex) === 0)`;
    const expected = await js(`normalizedToParamValue(${wire0}, ${raw} / 255)`);
    check('pedal FX report updates ' + key + ' from slot ' + slot + ' (the parameter on wire index 0)', await js(`${wire0}.value === ${expected}`), String(await js(`${wire0}.name + ' ' + ${wire0}.value`)));
  }
  await rxFXParameter(1, 0, 68); await frame();
  check('pedal FX report updates a non-selected effect parameter', await js('state.blocks.pre2.params[0].value === 2.7 && __ui.selected === "capture"'), String(await js('state.blocks.pre2.params[0].value')));
  await rxFXParameter(1, 1, 184); await frame();
  const expectedFXParam1 = await js('normalizedToParamValue(state.blocks.pre2.params[1], 184 / 255)');
  check('pedal FX report updates a non-zero parameter index', await js(`state.blocks.pre2.params[1].value === ${expectedFXParam1}`), String(await js('state.blocks.pre2.params[1].value')));
  await js('__ui.selected = "pre2"; render()'); await frame();
  check('opening the changed effect shows its pedal values', await js(`document.querySelector('[data-fk="p-pre2-0"]').getAttribute('aria-valuenow') === '2.7' && document.querySelector('[data-fk="p-pre2-1"]').getAttribute('aria-valuenow') === '${expectedFXParam1}'`));
  n0 = await mark();
  await rxFXParameter(1, 1, 196); await rxLiveParameter(0x06, 196); await frame(); await sleep(220);
  tx = await txSince(n0);
  check('FX parameter companion report does not trigger a full preset refresh', !tx.some(t => /^TX Current preset state request/.test(t)), JSON.stringify(tx));

  // FX mappings (#31): Graphic 9's wire order is HPF first, then the nine bands; frequencies use the fitted curves;
  // values saved from an earlier read are shown for a bypassed effect but never count as known.
  const fxBackup = await js('JSON.stringify({ model: state.blocks.pre2.model, on: state.blocks.pre2.on, params: state.blocks.pre2.params })');
  await js(`(() => {
    const b = state.blocks.pre2, m = b.models.find(x => x.name === 'Graphic 9');
    b.model = m.name; b.params = structuredClone(m.params); b.on = true; b.paramsLoaded = true; b.paramsFromCache = false;
    __ui.selected = 'pre2'; render();
  })()`);
  await frame();
  check('Graphic 9: the nine bands show as a fader bank, HPF / LPF / Output below it', await js('document.querySelectorAll(".graphic9-band").length === 9 && document.querySelectorAll(".graphic9-extras > *").length === 3 && [...document.querySelectorAll(".graphic9-frequency")].map(x => x.textContent).join() === "65 Hz,125 Hz,250 Hz,500 Hz,1 kHz,2 kHz,4 kHz,8 kHz,16 kHz"'), await js('[...document.querySelectorAll(".graphic9-frequency")].map(x => x.textContent).join()'));
  n0 = await mark();
  await js('document.querySelector(\'[data-fk="p-pre2-0"]\').focus()');
  await key('Up');
  await txWait(n0);
  tx = await txSince(n0);
  check('Graphic 9: the 65 Hz fader writes wire index 1', tx.length === 1 && /^TX Pre FX 2 param 65Hz=/.test(tx[0]) && / 20 01 2D /.test(tx[0]), JSON.stringify(tx));
  n0 = await mark();
  await js('setFXParam("pre2", state.blocks.pre2.params.find(p => p.name === "HPF"))');
  await txWait(n0);
  tx = await txSince(n0);
  check('Graphic 9: HPF writes wire index 0', tx.length === 1 && /^TX Pre FX 2 param HPF=/.test(tx[0]) && / 20 00 2D /.test(tx[0]), JSON.stringify(tx));
  check('Graphic 9: a readback lands by wire index (float 0 is HPF, float 1 is 65 Hz)', await js(`(() => {
    const b = state.blocks.pre2, f = new Array(12).fill(0.5); f[0] = 0; f[1] = 0;
    applyFloatValuesToBlock('pre2', f);
    const by = n => b.params.find(p => p.name === n).value;
    return by('HPF') === 20 && by('65Hz') === -12 && by('125Hz') === 0;
  })()`));
  check('Parametric 3: band frequencies are 20 Hz to 20 kHz, not the Q range', await js(`(() => {
    const m = state.blocks.pre2.models.find(x => x.name === 'Parametric 3');
    const f = m.params.find(p => p.name === '2 Freq').meta, q = m.params.find(p => p.name === '2 Q').meta;
    return f.min === 20 && f.max === 20000 && f.unit === 'Hz' && q.max === 10;
  })()`));
  check('Low-High Cut: Cortex Cloud\'s 665 Hz high pass reads back as 665 Hz (wire 0.357)', await js(`(() => {
    const m = state.blocks.pre2.models.find(x => x.name === 'Low-High Cut');
    return Math.abs(normalizedToParamValue(m.params.find(p => p.name === 'HPF Freq'), 0.357) - 665) < 3;
  })()`));
  const cacheCheck = await js(`(() => {
    const b = state.blocks.pre2, f = b.params.map(() => 0.25);
    saveFxParamCache('pre2', f);
    b.params = structuredClone(b.models.find(x => x.name === 'Graphic 9').params);
    b.paramsLoaded = false; b.on = false;
    const restored = restoreFxParamCache('pre2', b);
    return { restored, fromCache: b.paramsFromCache, original: b.originalFloats, known: fxValuesKnown(b) };
  })()`);
  check('saved values are restored for a bypassed effect, but never as its Original or as known', cacheCheck.restored && cacheCheck.fromCache && cacheCheck.original === null && cacheCheck.known === false, JSON.stringify(cacheCheck));
  await js('render()'); await frame();
  check('a bypassed effect with saved values says so', /cached values; they may be stale/.test(await js('(document.querySelector(".fx-read-status") || {}).textContent || ""')));
  await js('setFXParam("pre2", state.blocks.pre2.params[0])'); await settle();
  check('one knob turned on a saved set keeps the rest marked as saved', await js('state.blocks.pre2.paramsFromCache === true'));
  await js(`(() => { const b = state.blocks.pre2, o = ${fxBackup}; b.model = o.model; b.on = o.on; b.params = o.params; b.paramsFromCache = false; b.paramsLoaded = true; render(); })()`);
  await frame();
  await js('__ui.selected = "capture"; render()'); await frame();
  n0 = await mark();
  await rxFXEnable(5, false); await frame();
  check('pedal FX bypass report updates the matching effect immediately', await js('state.blocks.pre2.on === false && !document.querySelector("[data-stage=pre2] .stomp").classList.contains("on")'));
  await rxPresetDirty(true); await frame(); await sleep(220);
  tx = await txSince(n0);
  check('FX bypass dirty companion preserves the effective pedal state', await js('state.blocks.pre2.on === false && !document.querySelector("[data-stage=pre2] .stomp").classList.contains("on")'));
  check('contextual FX bypass and dirty companion do not trigger a full preset refresh', !tx.some(t => /^TX Current preset state request/.test(t)), JSON.stringify(tx));
  n0 = await mark();
  await rxFXEnable(5, true);
  tx = await txWait(n0, t => t.some(x => /^TX Pre FX 2 param refresh/.test(x)), { timeout: 3000 });
  check('a pedal report that turns an effect on reads its values (they could not be read while it was off)', await js('state.blocks.pre2.on === true') && tx.some(t => /^TX Pre FX 2 param refresh/.test(t)), JSON.stringify(tx));
  await rxFXEnable(5, false); await settle();
  // A manual refresh is authoritative once no local bypass target is pending.
  await js('window.applyFXEnabledStatesFromCurrentState({ 31: [{ wire: 2, raw: [0, 0, 0, 1, 1] }] }); render()');
  await frame();
  check('saved preset refresh restores the saved pedal bypass state', await js('state.blocks.pre2.on === true && document.querySelector("[data-stage=pre2] .stomp").classList.contains("on")'));
  await rxFXEnable(5, true, false); await frame();
  check('omitted bypass state defaults to enabled', await js('state.blocks.pre2.on === true && document.querySelector("[data-stage=pre2] .stomp").classList.contains("on")'));

  n0 = await mark();
  await js(`(() => {
    const report = stateValue => {
      const payload = [0x08, 0x01, 0x18, 0x05, 0x20, stateValue];
      const d = buildFrame(payload, 31);
      window.onC305({ target: { value: { buffer: d.buffer } } });
    };
    const toggle = () => document.querySelector('[data-stage=pre2] .stomp').click();
    toggle();
    report(0);
    // A stale state report from the previous write can briefly put the
    // canonical block back on. The next click must still invert the latest
    // local target, not that stale value.
    state.blocks.pre2.on = true;
    toggle();
    report(1);
    toggle();
  })()`);
  await frame(); await settle();
  const rapidBypassTx = (await txSince(n0)).filter(t => /^TX Pre FX 2 (OFF|ON)/.test(t)).map(t => t.match(/^TX Pre FX 2 (OFF|ON)/)[1]);
  check('rapid off/on/off bypass clicks keep the visible state and writes', rapidBypassTx.join('|') === 'OFF|ON|OFF' && await js('state.blocks.pre2.on === false && document.querySelector("[data-stage=pre2] .stomp").getAttribute("aria-pressed") === "false" && __ui.pendingBypassTargets.size === 0'), JSON.stringify(rapidBypassTx));
  await js('state.blocks.pre2.on = true; __ui.pendingBypassTargets.clear(); render()'); await frame(); await settle();
  n0 = await mark();
  await clickWhileReceiving('[data-stage=pre2] .stomp', async () => {
    await rxFXEnable(5, true);
    await rxFXEnable(5, true);
  });
  await settle();
  const pressBypassTx = (await txSince(n0)).filter(t => /^TX Pre FX 2 (OFF|ON)/.test(t)).map(t => t.match(/^TX Pre FX 2 (OFF|ON)/)[1]);
  const pressBypassState = await js('JSON.stringify({ on: state.blocks.pre2.on, aria: document.querySelector("[data-stage=pre2] .stomp").getAttribute("aria-pressed"), pending: __ui.pendingBypassTargets.size })');
  check('a bypass click survives a redraw during mouse press', pressBypassTx.join('|') === 'OFF' && await js('state.blocks.pre2.on === false && document.querySelector("[data-stage=pre2] .stomp").getAttribute("aria-pressed") === "false"'), JSON.stringify({ tx: pressBypassTx, state: JSON.parse(pressBypassState) }));
  await js('state.blocks.pre2.on = true; __ui.pendingBypassTargets.clear(); __ui.selected = "capture"; render()'); await frame(); await settle();
  await click('[data-stage=pre2] .stomp');
  await clickWhileReceiving('[data-stage=post3]', async () => {
    await rxFXEnable(5, true);
    await rxFXEnable(5, true);
  });
  check('selecting another chain node survives incoming bypass redraws', await js('__ui.selected === "post3"'), await js('__ui.selected'));
  await js('state.blocks.pre2.on = true; __ui.pendingBypassTargets.clear(); __ui.selected = "pre2"; render()'); await frame(); await settle();
  const contextMenuTiming = await rightClickWhileReceiving('[data-fk=node-pre2]', async () => {
    await rxFXEnable(5, true);
    await rxFXEnable(5, true);
  });
  check('chain context menu survives an incoming redraw during right-click', contextMenuTiming.afterRelease && contextMenuTiming.afterWait && await js('!!document.querySelector(".ctx")'), JSON.stringify(contextMenuTiming));
  await key('Escape');
  await rightClick('[data-stage=pre2] .stomp');
  check('right-clicking a chain bypass opens the node menu', await js('!!document.querySelector(".ctx") && !!document.querySelector(".ctx-item")'));
  await key('Escape');
  await js('state.blocks.pre2.on = true; __ui.pendingBypassTargets.clear(); __ui.selected = "pre2"; render()'); await frame(); await settle();
  n0 = await mark();
  await clickWhileReceiving('.inspector .switch', async () => {
    await rxFXEnable(5, true);
    await rxFXEnable(5, true);
  });
  await settle();
  const inspectorBypassTx = (await txSince(n0)).filter(t => /^TX Pre FX 2 (OFF|ON)/.test(t)).map(t => t.match(/^TX Pre FX 2 (OFF|ON)/)[1]);
  check('inspector bypass click survives an incoming redraw', inspectorBypassTx.join('|') === 'OFF' && await js('state.blocks.pre2.on === false && document.querySelector("[data-fk=switch-pre2]").getAttribute("aria-checked") === "false"'), JSON.stringify(inspectorBypassTx));
  await js(`const before = ${fxBeforePedal}; Object.entries(before).forEach(([key, value]) => Object.assign(state.blocks[key], value)); __ui.selected = "capture"; render()`);
  await frame();

  await js('__ui.selected = "capture"; render()'); await frame();
  await js(`Object.assign(state.amp, ${JSON.stringify(ampBeforePedal)}); state.captureVolumeDb = ${capBeforePedal}; state.gate.params[0].value = ${gateBeforePedal}; render()`);
  await frame();

  n0 = await mark();
  await js(`(() => { const d = buildFrame([0x08, 0x01], 31); for (let i = 0; i < 3; i++) window.onC305({ target: { value: { buffer: d.buffer } } }); })()`);
  tx = await txWait(n0, tx => tx.some(t => /^TX Current preset state request/.test(t)));
  check('pedal state changes trigger one coalesced full refresh', tx.filter(t => /^TX Current preset state request/.test(t)).length === 1, JSON.stringify(tx));

  // Type 64 is the live expression-pedal position report. It must update the
  // assigned amount and heel/toe bypass state without waiting for Refresh.
  const pre1BeforeExpression = await js('JSON.stringify({ model: state.blocks.pre1.model, on: state.blocks.pre1.on, params: state.blocks.pre1.params })');
  const expBeforeExpression = await js('JSON.stringify({ loaded: state.exp.loaded, preset: state.exp.preset, ranges: state.exp.ranges, bypass: state.exp.bypass })');
  await js(`(() => {
    const b = state.blocks.pre1;
    const m = b.models.find(x => x.name === 'Transpose');
    b.model = m.name;
    b.params = structuredClone(m.params);
    b.on = true;
    state.exp.loaded = true;
    state.exp.preset = state.selectedPreset;
    state.exp.pending = null;
    state.exp.ranges = { pre1: { on: true, inverted: false, min: 0, max: 100 } };
    state.exp.bypass = { pre1: { on: true, mode: 'heelToe', inverted: false, delay: 600, latch: false } };
    state.connected = false;
    __ui.selected = 'capture';
    render();
  })()`);
  await frame();
  const rxExpressionPosition = raw => js(`(() => {
    const payload = [0x08, 0x01, 0x18, 0x02, ...(${raw} ? [0x20, ...encodeVarint(${raw})] : [])];
    window.onC305({ target: { value: { buffer: buildFrame(payload, 64).buffer } } });
  })()`);
  await rxExpressionPosition(0); await frame();
  check('expression heel updates the assigned effect amount', await js('state.blocks.pre1.params[1].value === -12 && document.querySelector("[data-stage=pre1] .stomp").getAttribute("aria-pressed") === "false"'));
  await rxExpressionPosition(255); await frame();
  check('expression toe updates the assigned effect amount', await js('state.blocks.pre1.params[1].value === 12 && document.querySelector("[data-stage=pre1] .stomp").getAttribute("aria-pressed") === "true"'));
  await js(`(() => {
    Object.assign(state.blocks.pre1, ${pre1BeforeExpression});
    Object.assign(state.exp, ${expBeforeExpression});
    state.connected = true;
    NanoLive.reset(); NanoLive.presetKnown();
    render();
  })()`);
  await frame();
  // Only assigned FX blocks are read back while the pedal moves, and an Amount only moves on screen when its
  // parameter is known (Mix, Amount, Transpose → Semitones); otherwise the read-back shows the real value.
  const expSaved2 = await js('JSON.stringify({ loaded: state.exp.loaded, preset: state.exp.preset, ranges: state.exp.ranges, bypass: state.exp.bypass })');
  const pre2Saved = await js('JSON.stringify({ model: state.blocks.pre2.model, on: state.blocks.pre2.on, params: state.blocks.pre2.params })');
  await js('state.exp.loaded = true; state.exp.preset = state.selectedPreset; state.exp.pending = null; state.exp.ranges = {}; state.exp.bypass = {}; 0');
  check('with nothing assigned to the expression pedal there is nothing to read back', JSON.stringify(await js('NanoLive.expressionReadbackKeys()')) === '[]');
  n0 = await mark();
  await rxExpressionPosition(200); await settle();
  check('… so a pedal move sends no parameter reads', !(await txSince(n0)).some(t => /param refresh/.test(t)), JSON.stringify(await txSince(n0)));
  const vague = await js(`(() => {
    const b = state.blocks.pre2;
    const m = b.models.find(x => x.name !== 'None' && x.params && x.params.length && !x.params.some(p => /^(mix|amount)$/i.test(p.name)));
    b.model = m.name; b.params = structuredClone(m.params); b.on = __demo.fx.on.pre2 = true; fxReads.switched('pre2', true);   // on the pedal as well
    state.exp.ranges = { pre2: { on: true, inverted: false, min: 0, max: 100 } };
    render();
    return { model: m.name, values: JSON.stringify(b.params.map(p => p.value)) };
  })()`);
  n0 = await mark();
  await rxExpressionPosition(255);
  tx = await txWait(n0, t => t.some(x => /^TX Pre FX 2 param refresh/.test(x)));
  check('an effect whose Amount parameter isn\'t known (' + vague.model + ') is not animated but read back', (await js('JSON.stringify(state.blocks.pre2.params.map(p => p.value))')) === vague.values && JSON.stringify(await js('NanoLive.expressionReadbackKeys()')) === '["pre2"]' && tx.some(t => /^TX Pre FX 2 param refresh/.test(t)), JSON.stringify(tx));
  await js(`(() => { Object.assign(state.exp, ${expSaved2}); Object.assign(state.blocks.pre2, ${pre2Saved}); __demo.fx.on.pre2 = state.blocks.pre2.on; fxReads.switched('pre2', state.blocks.pre2.on); NanoLive.reset(); NanoLive.presetKnown(); render(); })()`);
  await settle();

  // type exact value
  await click('[data-fk="cap-vol"] .val');
  check('clicking value opens an input', await js('document.querySelector("[data-fk=cap-vol] input.val") !== null'));
  await key('a', [MOD]);
  await type('-6.5');
  n0 = await txCount();
  await key('Return');
  check('typed value applied', (await js('state.captureVolumeDb')) === -6.5, String(await js('state.captureVolumeDb')));
  check('typed value sent', (await txWait(n0, tx => tx.some(t => /Capture volume -6.5 dB/.test(t)))).some(t => /Capture volume -6.5 dB/.test(t)));
  check('value input closes after Enter', await js('document.querySelector("[data-fk=cap-vol] input.val") === null'));
  // escape cancels
  await click('[data-fk="cap-vol"] .val');
  await key('a', [MOD]); await type('9');
  await key('Escape');
  check('Escape cancels typed value', (await js('state.captureVolumeDb')) === -6.5);
  // out of range clamps
  await click('[data-fk="cap-vol"] .val');
  await key('a', [MOD]); await type('99'); await key('Return');
  check('out-of-range typed value clamps to max', (await js('state.captureVolumeDb')) === 12, await js('JSON.stringify({v: state.captureVolumeDb, ed: __ui.editing, ae: document.activeElement.outerHTML.slice(0,120)})'));

  // capture slot pick
  n0 = await mark();
  await click('[data-fk="capslot-5"]');
  tx = await txWait(n0, tx => tx.some(t => /capture change 5/.test(t)));
  check('clicking capture slot sends change', tx.some(t => /capture change 5/.test(t)), JSON.stringify(tx));
  await checkSoon('capture node shows new capture', async () => (await js('document.querySelector("[data-stage=capture] .model").textContent')) === 'VH4 Ch3');
  await shot('02-capture-edited');

  // ---------------------------------------------------------------- select stages
  await click('[data-stage="pre1"] .model');
  check('clicking node selects it', (await js('document.querySelector(".insp-head h1").textContent')) === 'Pre FX 1');
  check('selected node outlined', await js('document.querySelector("[data-stage=pre1]").classList.contains("selected")'));
  await shot('03-pre1');

  // keyboard stage nav from body
  await js('document.activeElement.blur()');
  await key('8');
  check('key 8 selects Post FX 3', (await js('__ui.selected')) === 'post3');
  await key('Left');
  check('← selects previous stage', (await js('__ui.selected')) === 'post2');
  await key('Right'); await key('Right');
  check('→ wraps to Gate', (await js('__ui.selected')) === 'gate');
  await key('4');

  // ---------------------------------------------------------------- FX param drag on post3
  await key('8');
  const firstKnob = await js('document.querySelector(".inspector .knob")?.dataset.fk');
  n0 = await mark();
  await drag(`[data-fk="${firstKnob}"] svg`, 40, [], async () => {
    const live = await waitFor(async () => (await txSince(n0)).some(t => /Post FX 3 param/.test(t)));
    check('FX knob sends while the pointer is held', live && (await txSince(n0)).some(t => /Post FX 3 param/.test(t)), JSON.stringify(await txSince(n0)));
  });
  tx = await txWait(n0);
  check('FX knob drag sends live param writes', tx.length >= 1 && tx.every(t => /Post FX 3 param/.test(t)), JSON.stringify(tx));

  // ---------------------------------------------------------------- model picker
  await js('document.activeElement.blur()');
  await key('m');
  check('M opens model picker', await js('!!document.querySelector(".pop")'));
  check('picker search is focused', await js('document.activeElement.classList.contains("search") && !!document.activeElement.closest(".pop")'));
  check('post3 picker offers reverbs, not delays', await js('[...document.querySelectorAll(".pop-item")].some(x => x.textContent === "Cave") && ![...document.querySelectorAll(".pop-item")].some(x => x.textContent === "Tape Delay")'));
  await type('cav');
  check('search filters list', (await js('document.querySelectorAll(".pop-item").length')) === 1);
  await shot('04-picker');
  n0 = await txCount();
  await key('Return');
  check('Enter picks model', (await js('state.blocks.post3.model')) === 'Cave');
  check('popover closes after pick', await js('!document.querySelector(".pop")'));
  tx = await txWait(n0, tx => tx.some(t => /Post FX 3 model select Cave/.test(t)));
  check('model change sent', tx.some(t => /Post FX 3 model select Cave/.test(t)), JSON.stringify(tx));
  check('inspector shows Cave params', (await js('[...document.querySelectorAll(".inspector .knob .label")].map(x=>x.textContent).join(",")')).includes('Decay'));
  // escape closes, no change
  await click('.picker-btn');
  await type('zzz');
  check('empty search shows message', await js('!!document.querySelector(".pop-none")'));
  await key('Escape');
  check('Escape closes picker without change', await js('!document.querySelector(".pop") && state.blocks.post3.model === "Cave"'));
  // click outside closes
  await click('.picker-btn');
  await click('.chain-wrap', { dy: -58 });   // the strip above the nodes: the middle of the row may be a node
  check('click outside closes picker', await js('!document.querySelector(".pop")'));
  // mouse pick
  await click('.picker-btn');
  check('picker opens on click', await js('!!document.querySelector(".pop")'));
  const third = await js('document.querySelectorAll(".pop-item")[2]?.textContent');
  await click('.pop-item[data-i="2"]');
  check('mouse click picks the clicked model', await js('!document.querySelector(".pop")') && (await js('state.blocks.post3.model')) === third, third + ' vs ' + await js('state.blocks.post3.model'));

  // ---------------------------------------------------------------- bypass
  await js('document.activeElement.blur()');
  const on0 = await js('state.blocks.post3.on');
  n0 = await mark();
  await key('b');
  check('B toggles bypass', (await js('state.blocks.post3.on')) === !on0);
  check('bypass sent', (await txWait(n0, tx => tx.some(t => /Post FX 3 (ON|OFF)/.test(t)))).some(t => /Post FX 3 (ON|OFF)/.test(t)));
  check('node LED reflects bypass', (await js('document.querySelector("[data-stage=post3] .stomp").classList.contains("on")')) === !on0);
  // stomp click on another node doesn't select it
  n0 = await mark();
  await click('[data-stage="pre1"] .stomp');
  tx = await txWait(n0, tx => tx.some(t => /Pre FX 1 (ON|OFF)/.test(t)));
  check('stomp click toggles without selecting', (await js('__ui.selected')) === 'post3' && tx.some(t => /Pre FX 1/.test(t)), JSON.stringify(tx));
  n0 = await mark();
  await click('[data-stage="pre1"] .stomp'); // put it back
  // Turning a block on reads its parameters back 250 ms later; let that read go out before the next step.
  await txWait(n0, tx => tx.some(t => /Pre FX 1 (ON|OFF)/.test(t)) && (!/Pre FX 1 ON/.test(tx.join()) || tx.some(t => /Pre FX 1 param refresh/.test(t))));
  // stomp on an empty slot: selects it and explains
  n0 = await mark();
  await click('[data-stage="post1"] .stomp');
  check('stomp on empty slot selects it', (await js('__ui.selected')) === 'post1');
  await settle();
  check('stomp on empty slot explains, sends nothing', (await js('document.getElementById("toast").textContent')).includes('Choose an effect') && (await txSince(n0)).length === 0, (await js('document.getElementById("toast").textContent')) + ' ' + JSON.stringify(await txSince(n0)));
  await key('8');
  // set a slot to None
  await key('2');
  await key('m'); await type('none'); await key('Return');
  check('choosing None empties the slot', await js('state.blocks.pre1.model === "None" && !state.blocks.pre1.on'), await js('state.blocks.pre1.model'));
  check('empty slot shows guidance', await js('!!document.querySelector(".empty-block")'));
  await key('b');
  check('cannot turn on an empty slot', await js('!state.blocks.pre1.on'));
  check('explains why via toast', (await js('document.getElementById("toast").textContent')).includes('Choose an effect'));
  await shot('05-empty-slot');

  // ---------------------------------------------------------------- sync-locked params (Tape Delay)
  await key('7');
  await key('m'); await type('tape'); await key('Return');
  const lockInfo = await js(`(() => {
    const knobs = [...document.querySelectorAll('.inspector .knob')];
    const t = knobs.find(k => k.querySelector('.label').textContent === 'Delay Time');
    const s = [...document.querySelectorAll('.inspector .choice, .inspector .knob')].find(k => k.querySelector('.label').textContent.startsWith('Sync Note'));
    return { time: t && t.classList.contains('locked'), note: s && s.classList.contains('locked') };
  })()`);
  check('Sync off: Delay Time free, Sync Note locked', lockInfo.time === false && lockInfo.note === true, JSON.stringify(lockInfo));
  await click('.inspector .choice .seg button:not(.on)');
  const lock2 = await js(`(() => {
    const t = [...document.querySelectorAll('.inspector .knob')].find(k => k.querySelector('.label').textContent === 'Delay Time');
    return t && t.classList.contains('locked');
  })()`);
  check('turning Sync on locks Delay Time', lock2 === true || lock2 === undefined, String(lock2));
  await shot('06-tape-delay');

  // ---------------------------------------------------------------- cab
  await key('5');
  check('Cab inspector', (await js('document.querySelector(".insp-head h1").textContent')) === 'Cab / IR');
  check('mic switch stays on one line', await js(`(() => { const b = [...document.querySelectorAll('[data-fk^="mic-"]')].map(x => x.getBoundingClientRect().top); return Math.max(...b) - Math.min(...b) < 2; })()`));
  check('position switch stays on one line', await js(`(() => { const b = [...document.querySelectorAll('[data-fk^="pos-"]')].map(x => x.getBoundingClientRect().top); return Math.max(...b) - Math.min(...b) < 2; })()`));
  n0 = await mark();
  const micNow = await js('state.cabIR.mic');
  const micNext = micNow === 'Condenser 414' ? 'Dynamic 57' : 'Condenser 414';
  await click(`[data-fk="mic-${micNext}"]`);
  tx = await txWait(n0, tx => tx.some(t => /^TX Cab mic\/position/.test(t)));
  check('mic click sends', tx.length >= 1 && (await js('state.cabIR.mic')) === micNext, micNow + ' → ' + await js('state.cabIR.mic'));
  check('mic packet carries the cab\'s library index (type 94)', tx.some(t => /^TX Cab mic\/position [^:]+: [0-9A-F]{2} C0 1A [0-9A-F]{2} 08 0[1-9] 12 .* 5E 00 00 00$/.test(t)), JSON.stringify(tx));
  n0 = await mark();
  await click(`[data-fk="mic-${micNext}"]`);
  await settle();
  check('clicking the current mic sends nothing', (await txSince(n0)).length === 0);
  const lp0 = await js('state.cabIR.lowPassHz');
  n0 = await mark();
  await drag('[data-fk="cab-lp"] svg', -30, [], async () => {
    const live = await waitFor(async () => (await txSince(n0)).some(t => /^TX Cab\/IR low pass/.test(t)));
    check('cab low pass sends while the pointer is held', live && (await txSince(n0)).some(t => /^TX Cab\/IR low pass/.test(t)), JSON.stringify(await txSince(n0)));
  });
  const lp1 = await js('state.cabIR.lowPassHz');
  check('low pass drag (log scale) lowers cutoff sensibly', lp1 < lp0 && lp1 > 3000, lp0 + ' → ' + lp1);
  tx = await txWait(n0);
  check('low pass drag sends live writes', tx.length >= 1 && tx.every(t => /^TX Cab\/IR low pass/.test(t)), JSON.stringify(tx));
  n0 = await mark();
  await click('[data-fk="irslot-4"]');
  check('IR slot click sends', (await txWait(n0, tx => tx.some(t => /Cab\/IR slot select 4/.test(t)))).some(t => /Cab\/IR slot select 4/.test(t)));
  await shot('07-cab');
  check('cab node subtitle not truncated', (await clipped()).length === 0, JSON.stringify(await clipped()));

  // ---------------------------------------------------------------- gate
  await key('1');
  check('Gate inspector', (await js('document.querySelector(".insp-head h1").textContent')) === 'Gate');
  n0 = await mark();
  await click('.inspector .switch');
  check('gate switch sends', (await txWait(n0, tx => tx.some(t => /Gate (ON|OFF)/.test(t)))).some(t => /Gate (ON|OFF)/.test(t)));
  if (!(await js('state.gate.on'))) {
    n0 = await mark();
    await click('[data-fk="switch-gate"]');
    await txWait(n0, tx => tx.some(t => /Gate ON/.test(t)));
  }
  const gate0 = await js('state.gate.params[0].value');
  n0 = await mark();
  await drag('[data-fk="gate-red"] svg', 20, [], async () => {
    const live = await waitFor(async () => (await txSince(n0)).some(t => /^TX Gate reduction/.test(t)));
    check('gate reduction sends while the pointer is held', live && (await txSince(n0)).some(t => /^TX Gate reduction/.test(t)), JSON.stringify(await txSince(n0)));
  });
  const gate1 = await js('state.gate.params[0].value');
  tx = await txWait(n0);
  check('gate reduction drag sends live writes', gate1 > gate0 && tx.length >= 1 && tx.every(t => /^TX Gate reduction/.test(t)), gate0 + ' → ' + gate1 + ' ' + JSON.stringify(tx));
  await shot('08-gate');

  // ---------------------------------------------------------------- preset switching with unsaved changes
  const p0 = await js('state.selectedPreset');
  await key('Down', [MOD]);
  check('dirty + next preset asks first', await js('!!document.querySelector(".modal")'));
  await shot('09-unsaved-modal');
  await key('Escape');
  check('Escape keeps current preset', (await js('state.selectedPreset')) === p0 && await js('!document.querySelector(".modal")'));
  await key('Down', [MOD]);
  await click('.modal .btn:nth-of-type(2)'); // Don't save
  await checkSoon('Don’t save switches preset', async () => (await js('state.selectedPreset')) === p0 + 1);
  await checkSoon('dirty cleared after switch', 'document.getElementById("dirtyMark").hidden');
  await checkSoon('header follows preset', async () => (await js('document.querySelector(".preset-title .name").textContent')) === 'Jubilee Crunch');
  await settle();
  // discarded edits don't stick
  await key('Up', [MOD]);
  await checkSoon('discarded edits are gone when returning', async () => (await js('state.selectedPreset')) === p0 && (await js('state.blocks.post3.model')) === 'Hall', () => js('state.blocks.post3.model'));
  await settle();

  // Discard: throw away the live edits and reload the current preset as saved on the pedal
  await js('document.activeElement.blur()');
  const discardPreset = await js('state.selectedPreset');
  check('Discard hidden when there is nothing to discard', await js('document.getElementById("discardBtn").hidden'));
  await key('4');
  const gainSaved = await js('state.amp.gain');
  await drag('[data-fk="amp-gain"] svg', 30);
  const gainEdited = await js('state.amp.gain');
  check('Discard appears once the preset is edited', gainEdited !== gainSaved && await js('!document.getElementById("discardBtn").hidden'), gainSaved + ' → ' + gainEdited);
  await shot('09b-discard');
  check('Discard is an outlined secondary button, not the accent', await js('(() => { const b = document.getElementById("discardBtn"); return b.classList.contains("outline") && !b.classList.contains("primary") && b.nextElementSibling.id === "saveBtn"; })()'));
  await rightClick(`.preset-row[data-n="${discardPreset}"]`);
  check('current preset menu offers Discard edits', await js('(() => { const b = [...document.querySelectorAll(".ctx-item")].find(x => x.textContent === "Discard edits"); return !!b && !b.disabled; })()'));
  await key('Escape');
  n0 = await mark();
  await click('#discardBtn');
  check('Discard asks first', await js('(document.querySelector(".modal h2") || {}).textContent') === 'Discard edits to ' + await js('document.querySelector(".preset-title .name").textContent') + '?');
  await key('Escape');
  await settle();
  check('Escape keeps the edits', await js('!document.querySelector(".modal")') && (await js('state.amp.gain')) === gainEdited && (await txSince(n0)).length === 0);
  await click('#discardBtn');
  await click('.modal .btn.primary');
  tx = await txWait(n0, tx => tx.some(t => /^TX Preset change \d+:/.test(t)));
  const discardTx = tx.filter(t => /^TX Preset change \d+:/.test(t));
  check('Discard reloads the current preset (one preset change)', discardTx.length === 1 && discardTx[0].startsWith('TX Preset change ' + discardPreset + ':'), JSON.stringify(tx));
  await checkSoon('Discard restores the saved values', async () => (await js('state.amp.gain')) === gainSaved && (await js('state.selectedPreset')) === discardPreset, async () => gainSaved + ' vs ' + await js('state.amp.gain'));
  await checkSoon('Discard clears dirty and hides itself', 'document.getElementById("dirtyMark").hidden && document.getElementById("discardBtn").hidden');
  await checkSoon('Discard confirms with toast', async () => (await js('document.getElementById("toast").textContent')) === 'Edits discarded; preset ' + discardPreset + ' reloaded');
  await rightClick(`.preset-row[data-n="${discardPreset}"]`);
  check('Discard edits is disabled in the menu when clean', await js('(() => { const b = [...document.querySelectorAll(".ctx-item")].find(x => x.textContent === "Discard edits"); return !!b && b.disabled; })()'));
  await key('Escape');

  // save flow
  await js('document.activeElement.blur()');
  await key('4');
  await drag('[data-fk="amp-gain"] svg', 30);
  n0 = await mark();
  await key('s', [MOD]);
  // the save waits for the pedal's state read-back (150 ms + reply)
  check('Ctrl/⌘S saves', (await txWait(n0, tx => tx.some(t => /save preset/.test(t)))).some(t => /save preset/.test(t)));
  await checkSoon('save clears dirty', 'document.getElementById("dirtyMark").hidden');
  await checkSoon('save confirms with toast', async () => (await js('document.getElementById("toast").textContent')).startsWith('Saved to preset'));
  const savedGain = await js('state.amp.gain');
  const savedPreset = await js('state.selectedPreset');
  await key('Down', [MOD]);
  check('no prompt after saving', await js('!document.querySelector(".modal")'));
  await waitFor(async () => (await js('state.selectedPreset')) === savedPreset + 1); await settle();
  await key('Up', [MOD]);
  await checkSoon('saved edits persist (demo)', async () => (await js('state.selectedPreset')) === savedPreset && (await js('state.amp.gain')) === savedGain);
  await settle();

  // save as (another slot): the chosen slot gets the write, the app switches to it, the source is untouched
  const fromPreset = await js('state.selectedPreset');
  await drag('[data-fk="amp-gain"] svg', 15);
  const liveGain = await js('state.amp.gain');
  n0 = await mark();
  await key('s', [MOD, 'shift']);
  check('⇧⌘S opens Save as', await js('!!document.querySelector(".modal .slots.presets")'));
  await shot('09b-save-as');
  check('Save as suggests an empty slot', await js('document.querySelector(".modal .slot.on .t").classList.contains("empty")'));
  await js('document.querySelector(".modal input").value = "Copy Test"');
  await click('[data-fk="saveas-30"]');
  check('picking a used slot is allowed, an empty one shows no warning', await js('document.querySelector(".modal p.warn").textContent') === '');
  await click('.modal .btn.primary');
  check('Save as writes the chosen slot', (await txWait(n0, tx => tx.some(t => /save preset 30/.test(t)))).some(t => /save preset 30/.test(t)));
  await checkSoon('Save as switches to the copy', async () => (await js('state.selectedPreset')) === 30);
  await checkSoon('Save as names the copy', async () => (await js('state.presetNames.get(30)')) === 'Copy Test');
  await checkSoon('the copy carries the live edit', async () => (await js('state.amp.gain')) === liveGain);
  await checkSoon('Save as leaves no dirty mark', 'document.getElementById("dirtyMark").hidden');
  await settle();
  await js(`document.querySelector('.preset-row[data-n="${fromPreset}"]').scrollIntoView({ block: 'center' })`); await frame();
  await click(`.preset-row[data-n="${fromPreset}"]`);
  await checkSoon('the source preset is back to its saved state', async () => (await js('state.selectedPreset')) === fromPreset && (await js('state.amp.gain')) === savedGain, async () => `preset ${await js('state.selectedPreset')} gain ${await js('state.amp.gain')} vs ${savedGain}`);
  await settle();

  // save-and-switch
  await drag('[data-fk="amp-mid"] svg', 20);
  const midBefore = await js('state.amp.mid');
  check('knob keeps focus after drag', await js('document.activeElement?.dataset.fk === "amp-mid"'));
  await key('Down', [MOD]);
  check('⌘↓ with a knob focused goes to the app, not the knob', await js('!!document.querySelector(".modal")') && (await js('state.amp.mid')) === midBefore);
  n0 = await txCount();
  await key('Return'); // primary = Save and switch
  await txWait(n0, tx => tx.some(t => /save preset/.test(t)));
  await checkSoon('Enter in modal = Save and switch', async () => (await txSince(n0)).some(t => /save preset/.test(t)) && (await js('state.selectedPreset')) === 3);
  await settle();

  // ---------------------------------------------------------------- context menus
  await rightClick('.preset-row[data-n="5"]');
  check('right-click on a preset row opens a menu', await js('!!document.querySelector(".ctx")'));
  check('preset menu has Load, Rename and Save here', await js('[...document.querySelectorAll(".ctx-item")].map(b => b.textContent).join("|")') === 'Load|Rename…|Save current sound over this preset…|Assign to footswitch IA|Assign to footswitch IB|Assign to footswitch IIA|Assign to footswitch IIB|Delete…');
  await key('Escape');
  check('Esc closes the menu', await js('!document.querySelector(".ctx")'));
  await rightClick('.preset-row[data-n="25"]');
  await js(ctxItem('Save current sound here') + '.click()');
  await checkSoon('"Save current sound here…" opens Save as on that slot', async () => (await js('document.querySelector(".modal .slot.on .n")?.textContent')) === '25');
  await key('Escape'); await waitFor('!document.querySelector(".modal")');
  await rightClick('[data-fk="node-pre1"]');
  const nodeMenuText = await js('[...document.querySelectorAll(".ctx-item")].map(b => b.textContent).join("|")');
  const wasOn = await js('state.blocks.pre1.on');
  check('node menu offers Bypass/Enable, Change effect, Clear slot', nodeMenuText === (wasOn ? 'Bypass' : 'Enable') + '|Change effect…|Clear slot', JSON.stringify(nodeMenuText));
  n0 = await mark();
  await js(ctxItem(wasOn ? 'Bypass' : 'Enable') + '.click()');
  tx = await txWait(n0, tx => tx.some(t => /Pre FX 1 (ON|OFF)/.test(t)));
  check('node menu toggles the block and sends the enable write', tx.length >= 1 && (await js('state.blocks.pre1.on')) === !wasOn, JSON.stringify(tx));
  await rightClick('[data-fk="node-pre1"]');
  n0 = await txCount();
  await js(ctxItem(wasOn ? 'Enable' : 'Bypass') + '.click()');
  await checkSoon('node menu toggles it back', async () => (await js('state.blocks.pre1.on')) === wasOn);
  await txWait(n0, tx => tx.some(t => /Pre FX 1 (ON|OFF)/.test(t)) && (!/Pre FX 1 ON/.test(tx.join()) || tx.some(t => /Pre FX 1 param refresh/.test(t))));
  await click('[data-fk="node-capture"]'); await waitFor('document.querySelector(".insp-head h1")?.textContent === "Capture"');
  await rightClick('[data-fk="capslot-7"]');
  const slotMenuText = await js('[...document.querySelectorAll(".ctx-item")].map(b => b.textContent).join("|")');
  check('slot menu offers Load, Put a library capture and Info', slotMenuText === 'Load into this preset|Put a library capture in slot 7…|Info…', JSON.stringify(slotMenuText) + ' slot7=' + await js('!!document.querySelector(\'[data-fk="capslot-7"]\')'));
  await js(ctxItem('Put a library capture') + '?.click()');
  await checkSoon('"Put a library capture in slot 7…" opens the library picker', '!!document.querySelector(".pop") && document.querySelectorAll(".pop-item").length > 0', async () => 'pop=' + await js('!!document.querySelector(".pop")') + ' items=' + await js('document.querySelectorAll(".pop-item").length'));
  const libPick = await js('(() => { const it = [...document.querySelectorAll(".pop-item")].find(x => !x.classList.contains("cur")); if (!it) return ""; const name = (it.querySelector(".name") || it).textContent.replace(/Current$/, "").trim(); it.click(); return name; })()');
  await checkSoon('the picked capture lands in slot 7 without the slot chooser', async () => libPick !== '' && (await js('state.captureNames.get(7)')) === libPick && await js('!document.querySelector(".modal")'), async () => 'picked=' + JSON.stringify(libPick) + ' slot7=' + await js('state.captureNames.get(7)') + ' modal=' + await js('!!document.querySelector(".modal")'));
  await settle();
  await js('__closePopover(); __ui.slotPreselect = 0'); await key('Escape');
  await key('s', [MOD]); await waitFor('!state.presetDirty'); await settle();   // the slot load marked the preset dirty; save so the list tests start clean
  // delete a preset (type 50 → 51), from the row menu, confirmed in a dialog
  await rightClick('.preset-row[data-n="24"]');
  await js(ctxItem('Delete') + '?.click()');
  await checkSoon('Delete… asks first', async () => (await js('document.querySelector(".modal h2")?.textContent') || '').startsWith('Delete preset 24'));
  n0 = await txCount();
  await click('.modal .btn.primary');
  tx = await txWait(n0, tx => tx.some(t => /^TX Delete preset 24:/.test(t)));
  check('delete sends type 50 for that slot', tx.some(t => /^TX Delete preset 24: 08 C0 08 02 18 17 32 00 00 00$/.test(t)), JSON.stringify(tx));
  await checkSoon('the slot reads Empty afterwards', async () => (await js('state.presetNames.get(24)')) === 'Empty' && await js('document.querySelector(\'.preset-row[data-n="24"]\').classList.contains("empty")'));
  await rightClick('.preset-row[data-n="24"]');
  check('Delete… is disabled on an empty slot', await js(ctxItem('Delete') + '?.disabled === true'));
  await key('Escape');
  check('no overlay left behind by the menus', await js('!document.querySelector(".ctx-bg, .pop, .modal-bg")'), 'left: ' + await js('[...document.querySelectorAll(".ctx-bg, .pop, .modal-bg")].map(e => e.className).join(",")') + ' top@row10: ' + await js('(() => { const r = document.querySelector(\'.preset-row[data-n="10"]\').getBoundingClientRect(); const e = document.elementFromPoint(r.x + 5, r.y + 5); return e ? e.className + "/" + e.tagName : "none"; })()'));

  // ---------------------------------------------------------------- which presets are empty
  // Only what the pedal lists as empty (its entry is always the same eight bytes) may count as free, never a name. The list
  // goes through the real parser: 24-31 are in use although nothing readable says so, 32 is empty, 33 is named.
  const text = (s) => [...Buffer.from(s)], lenField = (n, b) => { const v = (x) => (x > 127 ? [(x & 127) | 128, x >> 7] : [x]); return [...v((n << 3) | 2), ...v(b.length), ...b]; };
  const listEntry = (name, author = 'demo') => [...lenField(1, text(name)), ...lenField(4, [...lenField(1, text(author)), ...lenField(2, text(author))])];
  const playing = [0x28, 0x00, 0x30, 0x01, ...lenField(7, text('Demo Capture')), ...lenField(8, text('ab'.repeat(32))), ...lenField(9, text('412 V30')), ...lenField(10, text('412 V30/Dynamic 57/0'))];
  const EMPTY_ENTRY = [0x0A, 0x00, 0x22, 0x04, 0x0A, 0x00, 0x12, 0x00];
  const ODD = {
    24: [...listEntry('Empty'), ...playing],                       // really called that
    25: [...lenField(1, [0x41, 0x01, 0x42, 0x43]), ...playing],    // a name that cannot be read
    26: [0x0A, 0x7F, 0x41],                                        // an entry that cannot be read
    27: [...listEntry('x'.repeat(130)), ...playing],               // an overlong name
    28: listEntry('Reborn', ''),                                   // emptied, then given a name: no author, nothing else
    29: [...EMPTY_ENTRY, 0x80],                                    // empty, but for a byte that says nothing
    30: [...listEntry('', ''), ...playing],                        // no name and no author, but it plays something
    31: [0x22, 0x04, 0x0A, 0x00, 0x12, 0x00],                      // the name is missing, not empty
  };
  const presetState = await js('JSON.stringify([[...state.presetNames], [...(state.emptyPresets || [])], state.protocol.metadataLoaded, state.selectedPreset])');
  const listBytes = await js(`(() => { const names = (m, n) => Array.from({ length: n }, (_, i) => m.get(i + 1) || ''); return JSON.stringify([names(state.captureNames, 25), names(state.irNames, 5), names(state.presetNames, 64)]); })()`).then(JSON.parse).then(([caps, irs, names]) => [
    ...caps.flatMap(c => lenField(17, lenField(2, text(c)))),
    ...names.flatMap((name, i) => lenField(18, ODD[i + 1] || (i + 1 === 33 ? [...listEntry('Anchor'), ...playing] : i + 1 >= 32 ? EMPTY_ENTRY : [...listEntry(name), ...playing]))),
    ...irs.flatMap(c => lenField(19, lenField(1, text(c)))), 2, 0, 0, 0]);
  await js(`state.protocol.metadataLoaded = false; state.feBytes = ${JSON.stringify(listBytes)}; parseBufferedFE(); __ui.sideSig = ''; render()`); await frame();
  const odd = Object.keys(ODD).map(Number);
  const rows = await js(`[...document.querySelectorAll('.preset-row')].map(r => [Number(r.dataset.n), r.querySelector('.t').textContent, r.classList.contains('empty')])`);
  const row = (n) => rows.find(r => r[0] === n);
  check('only what the pedal lists as empty is shown as empty: not a preset called "Empty", nor one that cannot be read', odd.every(n => row(n) && !row(n)[2]) && row(32)[2] && !row(33)[2] && rows.filter(r => r[2]).length === 32, JSON.stringify(rows.slice(22, 34)));
  check('… and every entry keeps its place in the list', row(33)[1] === 'Anchor' && row(28)[1] === 'Reborn' && row(24)[1] === 'Empty' && row(25)[1] === 'Preset 25', JSON.stringify(rows.slice(22, 34)));
  await js('void __nanoAgentUI.doSaveAs()'); await waitFor('!!document.querySelector(\'[data-fk="saveas-24"]\')');
  const picked = await js(`document.querySelector('.slots.presets .slot.on')?.dataset.fk`), noWarning = await js(`document.querySelector('.modal .warn').textContent`);
  const warned = [];
  for (const n of odd) { await js(`document.querySelector('[data-fk="saveas-${n}"]').click()`); warned.push(await js(`document.querySelector('.modal .warn').textContent`)); }
  await key('Escape'); await waitFor('!document.querySelector(".modal")');
  check('Save as offers the first preset that is really empty', picked === 'saveas-32' && noWarning === '', JSON.stringify([picked, noWarning]));
  check('… and warns before it overwrites any of the others', warned.every(w => /will be overwritten/.test(w)), JSON.stringify(warned));
  const asksToDelete = [];
  for (const n of [24, 25, 26, 32]) {
    await rightClick('.preset-row[data-n="' + n + '"]');
    asksToDelete.push(await js('!' + ctxItem('Delete') + '.disabled') && await js('!!' + ctxItem('Save current sound over this preset')));
    await key('Escape'); await waitFor('!document.querySelector(".ctx-bg")');
  }
  check('Delete and "Save over this preset" are offered for them, not for an empty one', JSON.stringify(asksToDelete) === '[true,true,true,false]', JSON.stringify(asksToDelete));
  await rightClick('[data-fk="fs-a1"]');
  await js(ctxItem('Assign…') + '.click()'); await waitFor('document.querySelectorAll(".pop .pop-item").length > 0');
  const emptyFrom = await js(`(() => { const all = [...document.querySelectorAll('.pop .pop-group, .pop .pop-item')], at = all.findIndex(x => x.textContent === 'Empty slots'); return all.slice(at + 1).map(x => parseInt(x.textContent, 10)); })()`);
  await js('__closePopover()'); await key('Escape');
  check('the footswitch picker lists them with the presets', odd.every(n => !emptyFrom.includes(n)) && emptyFrom.includes(32) && !emptyFrom.includes(33), JSON.stringify(emptyFrom));
  await js('state.presetDirty = false');
  const scanTotal = await js(`(async () => { const usage = __ui.usage; const run = __nanoAgentUI.scanUsage(); await Promise.resolve(); __ui.scanStop = true; await run; const total = __ui.usage.total; __ui.usage = usage; render(); return total; })()`);
  check('the slot usage scan goes through them too', scanTotal === 32, String(scanTotal));
  // A preset saved or named here is in use from then on, also in the pedal's own list; a deleted one is empty.
  await js(`(() => { const [names, empties, loaded, current] = ${presetState}; state.presetNames = new Map(names); state.emptyPresets = new Set(empties); state.protocol.metadataLoaded = loaded; state.selectedPreset = current; __ui.sideSig = ''; render(); })()`); await settle();
  const free = (n) => js(`document.querySelector('.preset-row[data-n="${n}"]').classList.contains('empty')`);
  const reread = async () => { await js('state.protocol.metadataLoaded = false; void refreshLists()'); await waitFor('state.protocol.metadataLoaded && !state.protocol.presetLoad && !state.presetLoadTimer && state.stateMode === "idle"'); await settle();
    // (After lost answers the editor asks more than once; a test that lets them get lost again has to wait for the last one.)
    await waitFor('NanoLive.positionsKnown()', 15000); await js('__ui.sideSig = ""; render()'); await frame(); };
  const cameFrom = await js('state.selectedPreset');
  await js('selectPreset(40).then(() => __demo.load(40))'); await settle(); await frame();
  const freeBefore = await free(40);
  await js('state.presetDirty = true; __nanoAgentUI.doSave().then(() => 0)'); await settle(); await frame();
  const savedOne = [await js('state.presetNames.get(40)'), await free(40)];
  await reread();
  check('an empty preset that was saved is in use, though it is still called "Empty"', freeBefore && savedOne[0] === 'Empty' && !savedOne[1] && !(await free(40)) && (await js('state.presetNames.get(40)')) === 'Empty', JSON.stringify([freeBefore, savedOne, await free(40)]));
  await js('selectPreset(41).then(() => __demo.load(41)).then(() => renamePresetTo(41, "Named Here"))'); await settle(); await reread();
  check('… and so is one that was given a name', !(await free(41)) && (await js('state.presetNames.get(41)')) === 'Named Here', await js('state.presetNames.get(41)'));
  for (const n of [40, 41]) { await rightClick('.preset-row[data-n="' + n + '"]'); await js(ctxItem('Delete') + '?.click()'); await waitFor('!!document.querySelector(".modal .btn.primary")'); await click('.modal .btn.primary'); await waitFor(() => js(`__ui.logs.slice(-40).some(l => /^TX Delete preset ${n}:/.test(l.text))`)); await settle(); }
  await reread();
  check('… until it is deleted: then the pedal lists it as empty again', (await free(40)) && (await free(41)), JSON.stringify([await free(40), await free(41)]));
  await js(`selectPreset(${cameFrom}).then(() => __demo.load(${cameFrom}))`); await settle(); await js('state.presetDirty = false; render()'); await frame();

  // The lists and the state come in answers of the same type. Only a whole answer with the lists may replace them. Real
  // packets; the demo pedal doesn't answer the request for the lists meanwhile (and ends the wait for it, so it is set here).
  {
    const stream = (mode, bytes) => js(`(() => { const b = ${JSON.stringify(bytes)}, rx = (d) => window.onC305({ target: { value: { buffer: Uint8Array.from(d).buffer } } }); state.stateMode = '${mode}';
      for (let i = 0; i < b.length; i += 200) { const p = b.slice(i, i + 200), last = i + 200 >= b.length; rx([last ? p.length : 0xFE, (i ? 0 : 0x40) | (last ? 0x80 : 0), ...p]); } })()`);
    const lists = (count = 64) => [...Array.from({ length: 25 }, (_, i) => lenField(17, lenField(2, text('Cap ' + (i + 1))))).flat(), ...Array.from({ length: count }, (_, i) => lenField(18, i === 49 ? EMPTY_ENTRY : [...listEntry('Listed ' + (i + 1)), ...playing])).flat(), ...Array.from({ length: 5 }, (_, i) => lenField(19, lenField(1, text('Cab ' + (i + 1))))).flat(), 2, 0, 0, 0];
    const stateAnswer = [0x08, 1, 0x18, 0x7F, 0x48, 1, 0x58, 1, 0x60, 1, 0x68, (await js('state.selectedPreset')) - 1, 0xFA, 0x01, 5, 0, 0, 0, 0, 0, ...Array(230).fill([0x40, 1]).flat(), 2, 0, 0, 0];
    const held = () => js('JSON.stringify([[...state.presetNames], [...state.emptyPresets].sort((a, b) => a - b), [...state.captureNames], [...state.irNames]])');
    const names = async () => JSON.parse(await held())[0], loadedLists = () => js('state.protocol.metadataLoaded');
    const askLists = async () => { await js('state.protocol.metadataLoaded = false; void refreshLists()'); await sleep(60); };
    await js('__demo.hooks.dropListReads = true'); await settle();
    const own = await held(), slotNames = await js('JSON.stringify([[...state.captureNames], [...state.irNames]])');
    await askLists(); await stream('metadata', stateAnswer);
    check('a state answer that comes while the lists are waited for does not replace them', (await held()) === own && !(await loadedLists()), (await held()).slice(0, 200));
    await stream('metadata', lists(40));
    check('… nor do lists that are not whole', (await held()) === own && !(await loadedLists()), (await held()).slice(0, 200));
    await waitFor('/lists could not be read/.test(document.getElementById("toast").textContent)', 9000);
    check('… and when they never come, the old ones stay and a message says so', (await held()) === own && /lists could not be read\. Click Refresh/.test(await js('document.getElementById("toast").textContent')), await js('document.getElementById("toast").textContent'));
    await settle(); await askLists(); await stream('metadata', stateAnswer); await stream('metadata', lists());
    const after = await names();
    check('… the lists that come after it are taken', after.length === 64 && after[0][1] === 'Listed 1' && after[49][1] === 'Empty' && (await js('[...state.emptyPresets].join()')) === '50' && (await loadedLists()), JSON.stringify(after.slice(0, 3)));
    await sleep(400); await settle();
    const readsBefore = await js('state.protocol.metadataLoaded = false; state.presetNames.set(1, "Old"); NanoLive.stateReads');
    await stream('current', lists());
    check('lists that come while a state is waited for are taken as the lists, not as the state', (await names())[0][1] === 'Listed 1' && (await js('NanoLive.stateReads')) === readsBefore && (await js('state.stateMode')) === 'current', JSON.stringify([(await names())[0], readsBefore, await js('NanoLive.stateReads'), await js('state.stateMode')]));
    await js(`(() => { const [caps, irs] = ${slotNames}; state.stateMode = 'idle'; __demo.hooks.dropListReads = false; state.captureNames = new Map(caps); state.irNames = new Map(irs); })()`); await reread();
    check('… and the demo has its own lists back', (await held()) === own, (await held()).slice(0, 200));

    // Until the list was read on this connection, nothing is written to a preset picked from it.
    const changes = async (m) => (await txSince(m)).filter(t => /^TX (save preset|Delete preset|Rename|Move preset|Assign)/i.test(t));
    const unread = () => js('document.getElementById("toast").textContent'), noModal = () => js('!document.querySelector(".modal-bg")');
    const here = await js('state.selectedPreset'), attempts = {
      'Save as (keyboard)': () => key('s', [MOD, 'shift']),
      'Save as (button)': () => js('void __nanoAgentUI.doSaveAs(); 0'),
      'Save as onto a preset': () => js('void __nanoAgentUI.doSaveAs(40, { name: "Asked For" }); 0'),
      'Rename': () => js('void __nanoAgentUI.doRename({ name: "Asked For" }); 0'),
      'Delete': async () => { await rightClick('.preset-row[data-n="5"]'); await js(ctxItem('Delete') + '.click()'); },
      'reorder': () => js('void __movePresetOrder(4, 6); 0'),
      'footswitch': () => js('void __nanoAgentUI.assignFootswitch("a1", 8); 0'),
    };
    const went = {};
    for (const [what, run] of Object.entries(attempts)) {
      await js('state.protocol.metadataLoaded = false; toast("-")');
      const m = await mark(); await run(); await settle();
      went[what] = [(await changes(m)).length, await noModal(), /^The preset list has not been read/.test(await unread())];
      if (!(await noModal())) await key('Escape');
    }
    check('before the list was read: Save as (also by keyboard), Delete, Rename, reorder and footswitches don’t start', Object.values(went).every(r => r[0] === 0 && r[1] && r[2]), JSON.stringify(went));
    const saveAs = async (meanwhile) => {
      await js('state.protocol.metadataLoaded = true; state.emptyPresets.add(40); state.presetNames.set(40, "Empty"); toast("-"); void __nanoAgentUI.doSaveAs(40, { name: "Asked For" }); 0'); await waitFor('!!document.querySelector(".modal .btn.primary")');
      const warned = await js('document.querySelector(".modal .warn").textContent'), m = await mark();
      await js(meanwhile); await click('.modal .btn.primary'); await waitFor('!document.querySelector(".modal-bg")'); await settle();
      return [warned, (await changes(m)).length, await unread()];
    };
    const lost = await saveAs('state.protocol.metadataLoaded = false; 0'), taken = await saveAs('state.emptyPresets.delete(40); state.presetNames.set(40, "Mine"); 0');
    check('Save as checks the list again when it saves: not read any more', lost[0] === '' && lost[1] === 0 && /has not been read/.test(lost[2]), JSON.stringify(lost));
    check('… or the preset it was going to is in use now', taken[0] === '' && taken[1] === 0 && /Preset 40 changed on the pedal meanwhile/.test(taken[2]), JSON.stringify(taken));
    await js('state.protocol.metadataLoaded = true; __demo.hooks.dropStateReads = true; toast("-")'); await js(`window.onC305({ target: { value: { buffer: buildFrame([0x08, 0x01, 0x20, ${here - 1}, 0x28, state.presetSlots.a1, 0x30, state.presetSlots.b1, 0x38, state.presetSlots.a2, 0x40, state.presetSlots.b2], MSG.SetPresetSlotsRequest).buffer } } }); 0`); await js('void __nanoAgentUI.doSaveAs(); 0'); await sleep(30);
    const unsettled = [await noModal(), await unread()];
    await js('__demo.hooks.dropStateReads = false'); await js(`selectPreset(${here}).then(() => __demo.load(${here}))`); await settle();
    check('Save as does not open before the current preset was read', unsettled[0] && /still being read/.test(unsettled[1]), JSON.stringify(unsettled));
    await reread();

    // Where the presets are is unknown from a move, a rename, a delete or a Save as on, until the list was read after it.
    const isKnown = () => js('NanoLive.positionsKnown()'), TRY = {
      'Save as': () => key('s', [MOD, 'shift']), 'Save as onto a preset': () => js('void __nanoAgentUI.doSaveAs(40, { name: "Asked For" }); 0'),
      'Rename': () => js('void __nanoAgentUI.doRename({ name: "Asked For" }); 0'), 'Delete': () => js('document.querySelector(\'.preset-row[data-n="5"]\').dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: 60, clientY: 200 })); ' + ctxItem('Delete') + '.click(); 0'),
      'reorder': () => js('void __movePresetOrder(8, 10); 0'), 'footswitch': () => js('void __nanoAgentUI.assignFootswitch("a1", 8); 0'),
      'footswitch picker': async () => { await js('document.querySelector(\'[data-fk="fs-a1"]\').dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: 60, clientY: 500 })); ' + ctxItem('Assign…') + '.click(); 0'); },
    };
    const tryAll = async () => {
      const out = {};
      for (const [what, run] of Object.entries(TRY)) { await js('toast("-")'); await run(); await sleep(30); out[what] = [await js('!document.querySelector(".modal-bg, .pop")'), await unread()]; if (!out[what][0]) { await js('__closePopover()'); await key('Escape'); } }
      return out;
    };
    const order = await held();
    await js('__demo.hooks.moveReplyDelay = 2500');
    let m = await mark();
    await js('window.__move = __movePresetOrder(4, 6); 0'); await txWait(m, t => t.some(x => /^TX Move preset 5 /.test(x)));
    const whileMoving = await tryAll();
    await js('__nanoAgentUI.goToPreset(6)');
    const movingAt = [await isKnown(), await js('state.selectedPreset')], moved = await js('window.__move');
    check('while a preset is moved: no Save as, Rename, Delete, footswitch, other move or preset change starts', !movingAt[0] && movingAt[1] === here && Object.entries(whileMoving).every(([what, r]) => r[0] && (what === 'reorder' || /being moved/.test(r[1]))) && moved === true && (await changes(m)).length === 1, JSON.stringify([whileMoving, movingAt, moved, await changes(m)]));
    check('… and after it, as soon as its list was read, they do', (await isKnown()) && (await js('__nanoAgentUI.pedalUnread()')) === '');
    await js('__demo.hooks.moveReplyDelay = 0; __movePresetOrder(6, 4)'); await settle();

    // The loaded preset itself is moved, and only the state is held back: the list doesn't tell its new number.
    const saves = async (from) => (await txSince(from)).filter(t => /^TX save preset/.test(t)), slotsAt = await js('JSON.stringify(state.presetSlots)');
    await js('__demo.hooks.dropStateReads = true; __reorderTimeouts.state = 1500'); m = await mark();
    await js(`window.__move = __movePresetOrder(${here - 1}, 24); 0`); await txWait(m, t => t.some(x => /^TX Current preset state request/.test(x)));
    const listFirst = await js(`(async () => { const known = [state.protocol.metadataLoaded, NanoLive.positionsKnown(), __ui.presetReorderBusy]; state.presetDirty = true; const r = await __nanoAgentUI.doSave(); return [known, r.ok, r.text]; })()`);
    await js('window.__move'); const late = { save: await js('__nanoAgentUI.doSave()'), list: await js('__agent.run("list_presets", {}, "Test")'), current: await js('__agent.run("get_current_preset", {}, "Test")'), status: await js('__agent.run("get_status", {}, "Test")'), strip: await js('document.getElementById("fsGrid").textContent') };
    check('a move of the loaded preset, its list read but not the state: Save does not go to the old number', JSON.stringify(listFirst[0]) === '[true,true,true]' && listFirst[1] === false && late.save.ok === false && (await saves(m)).length === 0, JSON.stringify([listFirst, late.save, await saves(m)]));
    check('… and neither an assistant nor the strip is given a current preset or assignments', !late.list.ok && !late.current.ok && late.status.result.preset === null && late.strip === 'IA…IB…IIA…IIB…', JSON.stringify(late));
    await js('__demo.hooks.dropStateReads = false; __reorderTimeouts.state = 6000; void NanoLive.readCurrentState(); 0');
    await waitFor('!__ui.presetUnknown && !__ui.slotsLost');
    check('… once the state was read, they are known again: the preset is where it was moved to', (await js('state.selectedPreset')) === 25 && (await js('__agent.run("list_presets", {}, "Test")')).result.current === 25 && (await js('__nanoAgentUI.pedalUnread()')) === '', JSON.stringify([await js('state.selectedPreset'), await js('__nanoAgentUI.pedalUnread()')]));
    await readsIdle(); await js(`state.presetDirty = false; __movePresetOrder(24, ${here - 1})`); await settle();
    check('… (moved back, with the footswitches)', (await js('state.selectedPreset')) === here && (await js('JSON.stringify(state.presetSlots)')) === slotsAt, JSON.stringify([await js('state.selectedPreset'), await js('state.presetSlots'), slotsAt]));

    // A rename is done at once; the list is read in the background. Here it does not come at first.
    const renamedTo = async (name) => { await js(`void (window.__renamed = __nanoAgentUI.doRename({ name: ${JSON.stringify(name)} })); 0`); await waitFor('!!document.querySelector(".modal .btn.primary")'); const t = Date.now(); await click('.modal .btn.primary'); await js('window.__renamed'); return Date.now() - t; };
    const ownName = await js(`state.presetNames.get(${here})`);
    await js('__demo.hooks.dropListReads = true; NanoLive.hooks.listQuietMs = 600'); m = await mark();
    const took = await renamedTo('Renamed Here'), shown = await js(`[document.querySelector('.preset-row[data-n="${here}"] .t').textContent, NanoLive.positionsKnown()]`);
    check('a rename is done and shown at once, before the list was read again', took < 500 && shown[0] === 'Renamed Here' && shown[1] === false, JSON.stringify([took, shown]));
    const asked = [await js('__agent.run("list_presets", {}, "Test")'), await js('__agent.run("get_status", {}, "Test")')];
    check('… an assistant is told that the presets are not known then', asked[0].ok === false && /list is being read again/.test(asked[0].error) && asked[1].result.preset === null, JSON.stringify(asked));
    await waitFor('!NanoLive.readingList', 9000);
    const without = await tryAll();
    check('… and when the list does not come, nothing that depends on it starts, and the editor says so', Object.values(without).every(r => r[0] && /list is being read again/.test(r[1])) && (await changes(m)).length === 1, JSON.stringify([without, await changes(m)]));
    // Two requests are open now; their answers are older than the next rename.
    await js('NanoLive.hooks.listQuietMs = 60000'); await js(`renamePresetTo(${here}, "Renamed Again")`); await waitFor('state.stateMode === "lists"');
    await stream('lists', lists()); const older = await isKnown();
    await waitFor('state.stateMode === "lists"'); await stream('lists', lists()); await waitFor('state.stateMode === "lists"'); await stream('lists', lists());
    check('… a list that was asked for before the last change does not count, the one asked for after it does', !older && (await isKnown()), JSON.stringify([older, await isKnown()]));
    await js(`(() => { const [caps, irs] = ${slotNames}; __demo.hooks.dropListReads = false; NanoLive.hooks.listQuietMs = 4000; state.captureNames = new Map(caps); state.irNames = new Map(irs); })()`); await reread();
    // The answers get lost and the editor gives up. They still count as open, but one Refresh is enough.
    await js('__demo.hooks.dropListReads = true; NanoLive.hooks.listQuietMs = 300'); await renamedTo('Renamed Once More'); await waitFor('!NanoLive.readingList', 9000);
    const gaveUp = await isKnown(); await js('__demo.hooks.dropListReads = false; void refreshLists(); 0');
    check('… and after lost answers one Refresh makes the positions known again', !gaveUp && !!(await waitFor('NanoLive.positionsKnown()')) && (await js(`state.presetNames.get(${here})`)) === 'Renamed Once More', JSON.stringify([gaveUp, await isKnown()]));
    await js('NanoLive.hooks.listQuietMs = 4000'); await waitFor('!state.protocol.presetLoad && !state.presetLoadTimer && state.stateMode === "idle"'); await settle();
    await renamedTo(ownName); await key('s', [MOD, 'shift']);
    await checkSoon('Save as right after a rename opens by itself once the list is there', async () => (await isKnown()) && (await js('!!document.querySelector(\'[data-fk="saveas-40"]\')')));
    await key('Escape'); await waitFor('!document.querySelector(".modal-bg")');

    // The presets change between the click and the write.
    const fifth = await js('state.presetNames.get(5)');
    await js(`(() => { const hooks = NanoLive.hooks, before = hooks.beforeSave; hooks.beforeSave = async (s) => { hooks.beforeSave = before; await renamePresetTo(5, 'Moved Under'); return before(s); }; void __nanoAgentUI.doSaveAs(40, { name: 'Saved There' }); })()`);
    await waitFor('!!document.querySelector(".modal .btn.primary")'); m = await mark(); await click('.modal .btn.primary'); await waitFor('!__saving()'); await settle();
    check('Save as asks once more right before it writes: the presets changed, so nothing is saved', !(await changes(m)).some(t => /^TX save preset/.test(t)) && /presets changed meanwhile, so nothing was saved/.test(await unread()) && (await free(40)), JSON.stringify([await changes(m), await unread()]));
    await js(`renamePresetTo(5, ${JSON.stringify(fifth)})`); await waitFor('NanoLive.positionsKnown()');

    // A row chosen while the list is read again waits for it. Then it loads the preset it showed, or, when another one is at
    // that number by now, none: also when both have the same name.
    const twins = await js('[21, 22].map(n => state.presetNames.get(n))'), quietMs = await js('NanoLive.hooks.listQuietMs');
    const changed = async () => (await txSince(m)).filter(t => /^TX Preset change/.test(t)).map(t => t.split(':')[0]), row = (n) => js(`state.presetDirty = false; toast("-"); document.querySelector('.preset-row[data-n="${n}"]').click(); 0`);
    for (const n of [21, 22]) { await js(`renamePresetTo(${n}, "Twin Sound")`); await waitFor('NanoLive.positionsKnown() && !NanoLive.readingList', 9000); }
    await js('NanoLive.hooks.listQuietMs = 2500; __demo.hooks.dropListReads = true'); m = await mark(); await js(`renamePresetTo(5, ${JSON.stringify(fifth)})`); await row(12); await sleep(150);
    const waits = [await changed(), await isKnown()]; await js('__demo.hooks.dropListReads = false'); await waitFor(async () => (await changed()).length > 0, 6000); await settle();
    check('a row clicked while the list is read again after a rename loads its preset once the list is there', waits[0].length === 0 && waits[1] === false && (await changed()).join() === 'TX Preset change 12' && (await js('state.selectedPreset')) === 12, JSON.stringify([waits, await changed()]));
    // (What a delayed arrow key or an open question holds: the row as it was then.)
    await js(`state.presetDirty = false; window.__then = document.querySelector('.preset-row[data-n="21"]').seen; 0`); await readsIdle(); await js('__movePresetOrder(20, 21)'); await waitFor('NanoLive.positionsKnown() && !NanoLive.readingList'); await settle(); m = await mark();
    await js('state.presetDirty = false; toast("-"); __nanoAgentUI.goToPreset(21, window.__then)'); await settle();
    const refusedRow = [await changed(), await unread()]; await row(21); await waitFor(async () => (await changed()).length > 0); await settle();
    check('… and none after a move, when another preset of the same name is there by then; chosen again, it loads', refusedRow[0].length === 0 && /^Preset 21 is another one now/.test(refusedRow[1]) && (await changed()).join() === 'TX Preset change 21', JSON.stringify([refusedRow, await changed()]));
    await readsIdle(); await js('delete window.__then; state.presetDirty = false; __movePresetOrder(21, 20)'); await waitFor('!__ui.presetReorderBusy && NanoLive.positionsKnown() && !NanoLive.readingList', 9000); await settle();
    await js(`NanoLive.hooks.listQuietMs = ${quietMs}`);
    for (const [i, name] of twins.entries()) { await js(`renamePresetTo(${21 + i}, ${JSON.stringify(name)})`); await waitFor('NanoLive.positionsKnown() && !NanoLive.readingList', 9000); }

    // A preset becomes free only through the list.
    await js(`__demo.hooks.dropListReads = true; void __nanoAgentUI.doSaveAs(40, { name: "Saved There" }); 0`); await waitFor('!!document.querySelector(".modal .btn.primary")'); await click('.modal .btn.primary');
    await waitFor('state.selectedPreset === 40'); await settle();
    check('Save as: its preset counts as used at once, the rest is unknown until the list was read', !(await free(40)) && !(await isKnown()), JSON.stringify([await free(40), await isKnown()]));
    await js('__demo.hooks.dropListReads = false'); await reread();
    await js('__demo.hooks.dropListReads = true'); await rightClick('.preset-row[data-n="40"]'); await js(ctxItem('Delete') + '.click()'); await waitFor('!!document.querySelector(".modal .btn.primary")'); await click('.modal .btn.primary');
    await waitFor('/Preset 40 deleted/.test(document.getElementById("toast").textContent)'); await settle();
    const gone = await free(40); await js('__demo.hooks.dropListReads = false'); await reread();
    check('a deleted preset is free only once the pedal lists it as empty', !gone && (await free(40)), JSON.stringify([gone, await free(40)]));
    await js(`selectPreset(${here}).then(() => __demo.load(${here}))`); await settle(); await js('state.presetDirty = false; delete window.__move; delete window.__renamed; render()');
    check('… (the presets are as before)', (await held()) === order, (await held()).slice(0, 200));

    // Save as waits for the pedal's answer (type 4 with the index it was sent for and 4: 1).
    const savedAs = {}, firstAnswer = `window.onC305({ target: { value: { buffer: buildFrame([0x08, 6, 0x18, 39, 0x20, 1], 4).buffer } } })`;
    for (const reply of ['', 'refused', 'none', 'other']) {
      await js(`__demo.hooks.saveReply = '${reply}'; window.__saveAsMs?.(700); state.presetDirty = true; toast("-"); window.__saved = __nanoAgentUI.doSaveAs(40, { name: "Asked For" }); 0`);
      await waitFor('!!document.querySelector(".modal .btn.primary")'); m = await mark(); await click('.modal .btn.primary');
      const result = await js('window.__saved'), toasted = await unread(), on = await js('state.selectedPreset');
      await waitFor('NanoLive.positionsKnown() && !NanoLive.readingList', 9000); await settle();
      const tx = await txSince(m);
      savedAs[reply || 'yes'] = { result, toasted, on, saves: tx.filter(t => /^TX save preset 40:/.test(t)).length, lists: tx.filter(t => /^TX Preset list request/.test(t)).length, free: await free(40) };
      await js(`${firstAnswer}; __demo.hooks.saveReply = ''; selectPreset(${here}).then(() => __demo.load(${here}))`); await settle();   // (a missing answer comes in after all)
      if (!savedAs[reply || 'yes'].free) { await js('document.querySelector(\'.preset-row[data-n="40"]\').dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: 60, clientY: 200 })); ' + ctxItem('Delete') + '.click(); 0'); await waitFor('!!document.querySelector(".modal .btn.primary")'); await click('.modal .btn.primary'); await waitFor(() => free(40)); await settle(); }
    }
    // Again into the same preset, after a save there that was not answered: its answer may still come. `late`: when it does,
    // `reply`: what the pedal does with the second one.
    const again = {};
    for (const [what, { late, reply, name = 'New Name', held }] of Object.entries({
      'held back, the late answer comes meanwhile': { late: 'before', reply: 'none', held: true }, 'not stored, the late answer comes': { late: 'after', reply: 'lost' },
      'stored, no answer comes': { reply: 'none' }, 'stored under the same name, one answer comes': { late: 'after', reply: 'none', name: 'Old Name' },
      'stored under the same name, both answers come': { late: 'after', reply: '', name: 'Old Name' },
    })) {
      const go = async (as) => { await js(`state.presetDirty = true; toast("-"); window.__saved = __nanoAgentUI.doSaveAs(40, { name: ${JSON.stringify(as)} }); 0`); await waitFor('!!document.querySelector(".modal .btn.primary")'); const at = await mark(); await click('.modal .btn.primary'); return at; };
      await js(`__demo.hooks.saveReply = 'none'; window.__saveAsMs?.(400); 0`); await go('Old Name');
      const first = await js('window.__saved'); await waitFor('NanoLive.positionsKnown() && !NanoLive.readingList', 9000); await settle();
      await js(`__demo.hooks.saveReply = '${reply}'; window.__saveAsMs?.(1500); 0`);
      if (held) await js(`(() => { const hooks = NanoLive.hooks, real = hooks.beforeSave; hooks.beforeSave = async () => { hooks.beforeSave = real; await new Promise(r => setTimeout(r, 40)); ${firstAnswer}; await new Promise(r => setTimeout(r, 80)); return 'An edit did not reach the pedal.'; }; })()`);
      const at = await go(name), out = async () => (await txSince(at)).filter(t => /^TX save preset 40:/.test(t)).length;
      if (late === 'after') { await waitFor(async () => (await out()) > 0); await js(firstAnswer); }
      const result = await js('window.__saved'), toasted = await unread(), on = await js('state.selectedPreset');
      await waitFor('NanoLive.positionsKnown() && !NanoLive.readingList', 9000); await settle();
      again[what] = { first: first.error || first, result, toasted, on, out: await out(), name: await js('state.presetNames.get(40)') };
      // (The missing answers come in, so that the next round starts with none.)
      await js(`for (let i = 0; i < 3; i++) ${firstAnswer}; __demo.hooks.saveReply = ''; selectPreset(${here}).then(() => __demo.load(${here}))`); await settle();
      await js('document.querySelector(\'.preset-row[data-n="40"]\').dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: 60, clientY: 200 })); ' + ctxItem('Delete') + '.click(); 0'); await waitFor('!!document.querySelector(".modal .btn.primary")'); await click('.modal .btn.primary'); await waitFor(() => free(40), 9000); await settle();
    }
    {
      const [held, lost, stored, one, both] = Object.values(again), all = JSON.stringify(again);
      check('Save as again after a missing answer: one that is held back is not confirmed by the late answer to the first', /did not confirm/.test(held.first) && held.out === 0 && /An edit did not reach the pedal/.test(held.result.error) && held.on === here && held.name === 'Old Name', all);
      check('… nor is one that went out and was not stored', lost.out === 1 && /can’t tell whether/.test(lost.result.error) && lost.on === here && lost.name === 'Old Name', JSON.stringify(lost));
      check('… the list confirms it when the new name is there', stored.result.number === 40 && stored.on === 40 && stored.name === 'New Name', JSON.stringify(stored));
      check('… under the same name only a second answer does', /can’t tell whether/.test(one.result.error) && one.on === here && both.result.number === 40 && both.on === 40, JSON.stringify([one, both]));
    }
    await js('window.__saveAsMs?.(10000); delete window.__saved; state.presetDirty = false; render()');
    const { yes, refused, none, other } = savedAs;
    check('Save as goes to the new preset once the pedal has confirmed it', yes.result.number === 40 && yes.result.name === 'Asked For' && !yes.result.error && yes.on === 40 && /^Saved as preset 40, Asked For$/.test(yes.toasted) && yes.saves === 1, JSON.stringify(yes));
    check('… when the pedal refuses it, the editor says so and stays, and the preset is still free', /refused to save preset 40/.test(refused.result.error) && refused.on === here && refused.toasted === refused.result.error && refused.saves === 1 && refused.free, JSON.stringify(refused));
    check('… without an answer it is not confirmed: the editor stays, sends nothing again and reads the list', /did not confirm the save as preset 40/.test(none.result.error) && none.on === here && none.saves === 1 && none.lists >= 1 && !none.free, JSON.stringify(none));
    check('… and an answer for another preset is none', /did not confirm the save as preset 40/.test(other.result.error) && other.on === here && other.saves === 1, JSON.stringify(other));
  }

  // ---------------------------------------------------------------- footswitches (4-Preset mode slots IA IB IIA IIB)
  // Assigning = type 29 with field 4 = -1, the slot's field (5-8) = preset index, the rest -1, field 9 = 0
  // (docs/INVESTIGATION.md §8). The expected bytes are built from that pattern; IA = 14 is the trace's frame verbatim.
  const NEG1 = 'FF FF FF FF FF FF FF FF FF 01';
  const fsHex = (slotField, idx) => ['36 C0 18 00 20', NEG1, ...[5, 6, 7, 8].map(f => (f * 8).toString(16).toUpperCase() + ' ' + (f === slotField ? idx.toString(16).toUpperCase().padStart(2, '0') : NEG1)), '48 00 1D 00 00 00'].join(' ');
  check('assignment frame for IA = preset index 14 equals the phone app\'s bytes', (await js('hex(__footswitchFrame("a1", 14))')) === '36 C0 18 00 20 ' + NEG1 + ' 28 0E 30 ' + NEG1 + ' 38 ' + NEG1 + ' 40 ' + NEG1 + ' 48 00 1D 00 00 00' && (await js('hex(__footswitchFrame("b1", 0))')) === fsHex(6, 0), await js('hex(__footswitchFrame("a1", 14))'));
  await js('state.presetDirty = false; render()'); await frame();
  const fsCells = () => js('[...document.querySelectorAll(".fs-cell")].map(c => [...c.children].map(x => x.textContent).join(" ")).join("|")');
  const pn = async (n) => js('state.presetNames.get(' + n + ')');
  check('footswitch strip shows IA, IB, IIA, IIB with the demo presets', (await fsCells()) === ['IA 1 ' + await pn(1), 'IB 3 ' + await pn(3), 'IIA 7 ' + await pn(7), 'IIB 15 ' + await pn(15)].join('|'), await fsCells());
  check('footswitch cells sit in a 2 × 2 grid (I on top, II below, 6 px / 8 px gaps, ~44 px tall)', await js(`(() => { const r = [...document.querySelectorAll('.fs-cell')].map(c => c.getBoundingClientRect()); return r.length === 4 && r[0].top === r[1].top && r[2].top === r[3].top && r[2].top > r[0].bottom - 1 && r[1].left > r[0].right - 1 && r[2].top - r[0].bottom === 8 && r[1].left - r[0].right === 6 && r.every(b => b.height >= 42 && b.height <= 46); })()`));
  check('footswitch cells are two lines (label and number, then the name) and names like "Princeton Clean" fit untruncated', await js(`[...document.querySelectorAll('.fs-cell')].every(c => { const k = c.querySelector('.k').getBoundingClientRect(), n = c.querySelector('.n').getBoundingClientRect(), t = c.querySelector('.t'); return Math.abs(k.top - n.top) < 2 && n.left >= k.right - 0.5 && t.getBoundingClientRect().top >= k.bottom - 1 && (c.dataset.fk === 'fs-b2' || t.scrollWidth <= t.clientWidth); })`), await js(`[...document.querySelectorAll('.fs-cell .t')].map(t => t.textContent + ':' + t.scrollWidth + '/' + t.clientWidth).join(' ')`));
  n0 = await mark();
  await click('[data-fk="fs-a2"]');
  tx = (await txWait(n0, tx => tx.some(t => /^TX Preset change \d+:/.test(t)))).filter(t => /^TX Preset change \d+:/.test(t));
  await waitFor(async () => (await js('state.selectedPreset')) === 7);
  check('clicking footswitch IIA loads preset 7 (one preset change, slot byte 9:4: the pedal refuses 2)', tx.length === 1 && /^TX Preset change 7: .* 48 04 1D 00 00 00$/.test(tx[0]) && (await js('state.selectedPreset')) === 7, JSON.stringify(tx));
  await checkSoon('the current preset\'s footswitch cell is highlighted', async () => (await js('[...document.querySelectorAll(".fs-cell.active")].map(c => c.dataset.fk).join()')) === 'fs-a2');
  await rightClick('[data-fk="fs-b2"]');
  check('footswitch menu offers Assign current preset and Assign…', (await js('[...document.querySelectorAll(".ctx-item")].map(b => b.textContent).join("|")')) === 'Assign current preset|Assign…');
  n0 = await mark();
  await js(ctxItem('Assign current preset') + '.click()');
  tx = (await txWait(n0, tx => tx.some(t => /^TX Assign/.test(t)))).filter(t => /^TX Assign/.test(t));   // the core follows the type-31 notice with a state read, like the app
  check('"Assign current preset" on IIB sends exactly the assignment frame', tx.length === 1 && tx[0] === 'TX Assign preset 7 to footswitch IIB: ' + fsHex(8, 6), JSON.stringify(tx));
  await checkSoon('IIB then shows preset 7, highlighted with IIA', async () => (await js('[...document.querySelector(\'[data-fk="fs-b2"]\').children].map(x => x.textContent).join(" ")')) === 'IIB 7 ' + await pn(7) && (await js('document.querySelectorAll(".fs-cell.active").length')) === 2 && (await js('document.getElementById("toast").textContent')) === 'Preset 7 on footswitch IIB' && await js('__ui.logs.some(l => l.text === "Assigned preset 7 to footswitch IIB")'));
  check('(demo) the next state dump reports IIB = preset index 6', (await js('(() => { const f = parseProtoFields(Array.from(__demo.stateDump()).slice(2, -4)); return f[39] && f[39][0].value; })()')) === 6);
  await shot('xx-footswitches');
  await rightClick('.preset-row[data-n="7"]');
  check('preset-row menu: "Assign to footswitch" is disabled for slots already holding the preset', await js(ctxItem('Assign to footswitch IIA') + '.disabled && ' + ctxItem('Assign to footswitch IIB') + '.disabled && !' + ctxItem('Assign to footswitch IA') + '.disabled'));
  await key('Escape');
  await rightClick('[data-fk="fs-a1"]');
  await js(ctxItem('Assign…') + '.click()'); await waitFor('document.querySelectorAll(".pop .pop-item").length > 0');
  check('"Assign…" opens a preset picker, non-empty presets first', await js('(() => { const g = [...document.querySelectorAll(".pop .pop-group")].map(x => x.textContent); return document.querySelectorAll(".pop .pop-item").length === 64 && g[0] === "Presets" && g[1] === "Empty slots"; })()'), await js('[...document.querySelectorAll(".pop .pop-group")].map(x => x.textContent).join()'));
  n0 = await mark();
  await js('[...document.querySelectorAll(".pop .pop-item")].find(x => x.textContent.startsWith("15 ")).click()');
  tx = (await txWait(n0, tx => tx.some(t => /^TX Assign/.test(t)))).filter(t => /^TX Assign/.test(t));
  await waitFor(async () => (await js('state.presetSlots.a1')) === 14);
  check('picking preset 15 for IA sends the phone app\'s frame byte for byte', tx.length === 1 && tx[0] === 'TX Assign preset 15 to footswitch IA: 36 C0 18 00 20 ' + NEG1 + ' 28 0E 30 ' + NEG1 + ' 38 ' + NEG1 + ' 40 ' + NEG1 + ' 48 00 1D 00 00 00' && (await js('state.presetSlots.a1')) === 14, JSON.stringify(tx));
  await js('state.presetSlots = { ...state.presetSlots, b2: 20 }; render()'); await frame();   // stale on purpose
  n0 = await mark();
  await click('[data-fk="fs-a1"]');
  tx = (await txWait(n0, tx => tx.some(t => /^TX Preset change \d+:/.test(t)))).filter(t => /^TX Preset change \d+:/.test(t));
  await waitFor(async () => (await js('state.selectedPreset')) === 15 && (await js('state.presetSlots.b2')) === 6 && (await js('[...document.querySelectorAll(".fs-cell.active")].map(c => c.dataset.fk).join()')) === 'fs-a1');
  check('a preset switch re-reads the slots from the (demo) state dump', (await js('state.selectedPreset')) === 15 && tx.length === 1 && / 48 00 1D 00 00 00$/.test(tx[0]) && (await js('state.presetSlots.b2')) === 6 && (await js('[...document.querySelectorAll(".fs-cell.active")].map(c => c.dataset.fk).join()')) === 'fs-a1', JSON.stringify(tx) + ' ' + JSON.stringify(await js('state.presetSlots')));

  // No answer to an assignment: it may have been taken or not. What the pedal then shows is said, and nothing is sent again.
  {
    const slotsBefore = await js('({ ...state.presetSlots })');
    const unanswered = async (hook, n, look = async () => null) => {
      await js(`Object.assign(__reorderTimeouts, { assign: 250, assignRead: 700 }); Object.assign(__demo.hooks, { dropAssignReplies: true }, ${JSON.stringify(hook)}); toast('-')`);
      const m = await mark(), done = await js(`(async () => { let said = ''; const r = await __nanoAgentUI.assignFootswitch('b2', ${n - 1}, { onProblem: (t) => { said = t; } }); return [r, said]; })()`);
      const sent = (await txSince(m)).filter(t => /^TX Assign/.test(t)).length, shown = await js('[document.getElementById("toast").textContent, state.presetSlots.b2 + 1]');
      const seen = await look();
      await js('Object.assign(__demo.hooks, { dropAssignReplies: false, ignoreAssign: false, dropStateReads: false })'); await js('NanoLive.readCurrentState()'); await settle();
      return [...done, sent, ...shown, seen];
    };
    const taken = await unanswered({}, 20), not = await unanswered({ ignoreAssign: true }, 21), listing = () => js(`__agent.run('list_presets', {}, 'Test')`), unknown = await unanswered({ dropStateReads: true }, 22, async () => [await fsCells(), await listing()]);
    check('an assignment without an answer that the pedal took: not confirmed, and what the footswitch loads now', taken[0] === false && /^The pedal did not confirm the assignment of footswitch IIB\. Read again, the footswitch loads preset 20, .*\. Nothing was sent again\.$/.test(taken[1]) && taken[3] === taken[1] && taken[2] === 1 && taken[4] === 20, JSON.stringify(taken));
    check('… that it did not take: the same, with the preset it still loads', not[0] === false && /did not confirm .* loads preset 20, /.test(not[1]) && not[2] === 1 && not[4] === 20, JSON.stringify(not));
    check('… and when the state does not come either, the footswitch is unknown', unknown[0] === false && /did not confirm .* not known which preset/.test(unknown[1]) && unknown[2] === 1 && unknown[4] === 0, JSON.stringify(unknown));
    check('… nor does an assistant or the strip show the old presets then, until the state was read', unknown[5][0] === 'IA  …|IB  …|IIA  …|IIB  …' && unknown[5][1].ok === false && /footswitches load is not known/.test(unknown[5][1].error) && (await listing()).result.footswitches.IIB === 22, JSON.stringify(unknown[5]));
    // While no answer has come yet (and no state), the old presets are not told either.
    await js(`Object.assign(__reorderTimeouts, { assign: 900, assignRead: 700 }); Object.assign(__demo.hooks, { dropAssignReplies: true, dropStateReads: true }); window.__pending = __nanoAgentUI.assignFootswitch('b2', 22); 0`);
    const asking = listing(); await js('__pending'); await js('Object.assign(__demo.hooks, { dropAssignReplies: false, dropStateReads: false })'); await js('NanoLive.readCurrentState()');
    const waited = await asking; await settle();
    check('… and list_presets waits for the state when it is asked meanwhile', waited.ok === true && waited.result.footswitches.IIB === 23, JSON.stringify(waited.ok ? waited.result.footswitches : waited));
    await js('Object.assign(__reorderTimeouts, { assign: 10000, assignRead: 8000 }); delete window.__pending; 0');
    await js(`__nanoAgentUI.assignFootswitch('b2', ${slotsBefore.b2}).then(() => 0)`); await settle();
    check('… (the footswitches are as before)', JSON.stringify(await js('({ ...state.presetSlots })')) === JSON.stringify(slotsBefore), JSON.stringify([slotsBefore, await js('state.presetSlots')]));
  }

  // an assignment drops unsaved edits on the pedal, so it asks first like a preset switch
  await js('state.presetDirty = true; render()'); await frame();
  await rightClick('[data-fk="fs-b1"]');
  await js(ctxItem('Assign current preset') + '.click()'); await waitFor('!!document.querySelector(".modal h2")');
  check('assigning with unsaved edits asks first (Save changes to …?)', (await js('document.querySelector(".modal h2")?.textContent') || '').startsWith('Save changes to ') && (await js('[...document.querySelectorAll(".modal button")].map(b => b.textContent).join("|")')) === 'Cancel|Don’t save|Save and assign', await js('[...document.querySelectorAll(".modal button")].map(b => b.textContent).join("|")'));
  n0 = await mark();
  await key('Escape'); await settle();
  check('Escape cancels: nothing sent, edits kept', (await txSince(n0)).length === 0 && await js('!document.querySelector(".modal") && state.presetDirty === true') && (await js('state.presetSlots.b1')) === 2, JSON.stringify(await txSince(n0)));
  await rightClick('[data-fk="fs-b1"]');
  await js(ctxItem('Assign current preset') + '.click()'); await waitFor('!!document.querySelector(".modal button")');
  n0 = await mark();
  await js('[...document.querySelectorAll(".modal button")].find(b => b.textContent === "Don’t save").click()');
  tx = (await txWait(n0, tx => tx.some(t => /^TX Assign/.test(t)))).filter(t => /^TX /.test(t) && !/state request|Expression assignments request/.test(t));
  await waitFor(async () => (await js('state.presetDirty')) === false && (await js('state.presetSlots.b1')) === 14);
  check('"Don’t save" sends just the assignment and clears the edits', tx.length === 1 && tx[0] === 'TX Assign preset 15 to footswitch IB: ' + fsHex(6, 14) && (await js('state.presetDirty')) === false && (await js('state.presetSlots.b1')) === 14, JSON.stringify(tx));

  // ---------------------------------------------------------------- preset list
  await click('.preset-row[data-n="7"]');
  await checkSoon('click preset row loads it', async () => (await js('state.selectedPreset')) === 7);
  await settle();
  await key('f', [MOD]);
  check('Ctrl/⌘F focuses filter', await js('document.activeElement.id === "presetFilter"'));
  await type('surf');
  check('filter narrows list', (await js('document.querySelectorAll(".preset-row").length')) >= 1 && (await js('[...document.querySelectorAll(".preset-row .t")].every(x => /surf/i.test(x.textContent))')));
  await js('{ const f=document.getElementById("presetFilter"); f.value=""; f.dispatchEvent(new Event("input")); }');
  await type('qqq');
  check('no-match message', await js('!!document.querySelector(".side-empty")'));
  await js('{ const f=document.getElementById("presetFilter"); f.value=""; f.dispatchEvent(new Event("input")); }');
  // keyboard in list
  await click('.preset-row[data-n="10"]'); await waitFor(async () => (await js('state.selectedPreset')) === 10); await settle();
  await key('Down'); await key('Down');
  await checkSoon('arrow keys in list step through presets (debounced)', async () => (await js('state.selectedPreset')) === 12, () => js('String(state.selectedPreset)'));
  await settle();
  const writesForPresets = (await js('__ui.logs.filter(l=>/external preset change ack|Current preset state request/.test(l.text)).length'));
  check('preset list keeps focus', await js('document.activeElement.id === "presetList"'));

  // ---------------------------------------------------------------- preset switching over Bluetooth
  n0 = await mark();
  await click('.preset-row[data-n="5"]');
  await checkSoon('preset click switches over Bluetooth', async () => (await js('state.selectedPreset')) === 5);
  tx = await txWait(n0, tx => tx.some(t => /^TX Preset change 5:/.test(t)));
  check('preset change packet sent (SetPresetSlotsRequest, type 29)', tx.some(t => /^TX Preset change 5: .*1D 00 00 00$/.test(t)), JSON.stringify(tx));
  check('status bar names the pedal and firmware, nothing redundant', (await js('document.getElementById("bleText").textContent')) === 'Demo data, nothing is sent' && await js('document.getElementById("pcText").parentElement.hidden'));
  check('one connection indicator: none in the header, the status bar LED is on', await js('!document.querySelector(".head .led, #conn, #status, #dot") && document.getElementById("bleLed").className === "led on"'));
  await js('state.presetDirty = true; render()'); await frame();
  check('pedal-reported unsaved changes show in the status bar', await js('!document.getElementById("pcText").parentElement.hidden && /unsaved/.test(document.getElementById("pcText").textContent)'));
  await click('.preset-row[data-n="6"]');
  await waitFor('!!document.querySelector(".modal")');
  check('pedal-reported dirty state also asks before switching', await js('state.selectedPreset === 5 && !!document.querySelector(".modal")'));
  await key('Escape');
  await checkSoon('cancelling the pedal-dirty switch keeps the current preset', 'state.selectedPreset === 5 && !document.querySelector(".modal")');
  await js('state.presetDirty = false; render()'); await frame();
  await checkSoon('(demo) pedal confirms the preset change', '__ui.logs.some(l => /Preset change confirmed/.test(l.text))');

  // ---------------------------------------------------------------- rename
  const oldName = await js('state.presetNames.get(state.selectedPreset)');
  await click('#renameBtn');
  check('Rename opens a dialog with the current name', (await js('document.querySelector(".modal input")?.value')) === oldName, String(await js('document.querySelector(".modal input")?.value')));
  n0 = await txCount();
  await type('Big Lead 5'); await key('Return');
  tx = await txWait(n0, tx => tx.some(t => /^TX Rename preset/.test(t)));
  check('rename sends RenamePresetRequest (type 111)', tx.some(t => /^TX Rename preset 5 to "Big Lead 5": .*6F 00 00 00$/.test(t)), JSON.stringify(tx));
  await checkSoon('header shows the new name', async () => (await js('document.querySelector(".preset-title .name").textContent')) === 'Big Lead 5');
  await checkSoon('preset list shows the new name', async () => (await js('document.querySelector(".preset-row.active .t").textContent')) === 'Big Lead 5');
  await click('#renameBtn'); await type('abc'); await key('Return');
  await checkSoon('too-short name is refused', async () => (await js('document.getElementById("toast").textContent')).includes('4 characters') && (await js('state.presetNames.get(5)')) === 'Big Lead 5');

  // ---------------------------------------------------------------- tuner
  await js('document.activeElement.blur()');
  n0 = await mark();
  await key('t');
  await checkSoon('T opens the tuner', '!document.getElementById("tunerOverlay").hidden && state.tuner.open');
  tx = await txWait(n0, tx => tx.some(t => /^TX Tuner on/.test(t)));
  check('tuner on packet sent (type 127)', tx.some(t => /^TX Tuner on \(440 Hz\): .*7F 00 00 00$/.test(t)), JSON.stringify(tx));
  await checkSoon('tuner shows a reading (demo)', async () => (await js('document.getElementById("tunerNote").textContent')) === 'E');
  await click('#tunerMute');
  check('mute resends the tuner settings', (await txWait(n0, tx => tx.some(t => /^TX Tuner settings \(440 Hz, muted\)/.test(t)))).some(t => /^TX Tuner settings \(440 Hz, muted\)/.test(t)));
  await key('5'); await frame();
  check('stage shortcuts are off while the tuner is up', (await js('__ui.selected')) !== 'cab');
  n0 = await txCount();
  await key('Escape');
  await checkSoon('Escape closes the tuner', 'document.getElementById("tunerOverlay").hidden && !state.tuner.open');
  check('tuner off packet sent', (await txWait(n0, tx => tx.some(t => /^TX Tuner off: /.test(t)))).some(t => /^TX Tuner off: /.test(t)));
  await click('#tunerBtn');
  await checkSoon('Tuner button opens the tuner and lights up', 'state.tuner.open && document.getElementById("tunerBtn").classList.contains("on")');
  await click('#tunerClose');
  await checkSoon('Close button ends the tuner and the Tuner button un-lights', '!state.tuner.open && !document.getElementById("tunerBtn").classList.contains("on")');
  await settle();

  // ---------------------------------------------------------------- tuner reference pitch (A4, 400-480 Hz)
  await click('#tunerBtn');
  await checkSoon('tuner opens with Reference A4 label and 440 Hz', 'state.tuner.open && document.querySelector("#tunerOverlay label[for=\\"tunerFreq\\"]")?.textContent === "Reference A4" && document.getElementById("tunerFreq").value === "440"');
  // Earlier tuner test left state.tuner.muted === true (closeTuner preserves muted), so explicitly unmute first.
  if (await js('state.tuner.muted')) {
    n0 = await mark();
    await click('#tunerMute');
    await txWait(n0, t => t.some(x => /^TX Tuner settings \(440 Hz\): /.test(x)));
  }
  check('reference pitch test starts unmuted', await js('state.tuner.muted === false && document.getElementById("tunerMute").getAttribute("aria-pressed") === "false"'));
  // − / + steppers update baseFrequency and TX type 127 field 5 float32 bytes
  n0 = await mark();
  await click('#tunerFreqDown');
  tx = await txWait(n0, t => t.some(x => /^TX Tuner settings \(439 Hz\)/.test(x)));
  check('tuner − stepper decrements to 439 Hz and sends type 127 field 5', await js('state.tuner.baseFrequency === 439 && document.getElementById("tunerFreq").value === "439"') && tx.some(x => /^TX Tuner settings \(439 Hz\): .*2D 00 80 DB 43 30 01 38 00 7F 00 00 00$/.test(x)), JSON.stringify(tx));
  n0 = await mark();
  await click('#tunerFreqUp');
  tx = await txWait(n0, t => t.some(x => /^TX Tuner settings \(440 Hz\)/.test(x)));
  check('tuner + stepper increments back to 440 Hz and sends type 127 field 5', await js('state.tuner.baseFrequency === 440 && document.getElementById("tunerFreq").value === "440"') && tx.some(x => /^TX Tuner settings \(440 Hz\): .*2D 00 00 DC 43 30 01 38 00 7F 00 00 00$/.test(x)), JSON.stringify(tx));
  // Typing 432 + Enter sends 00 00 D8 43 and demo stateDump reports field 46
  n0 = await mark();
  await click('#tunerFreq'); await js('document.getElementById("tunerFreq").select()'); await type('432'); await key('Return');
  tx = await txWait(n0, t => t.some(x => /^TX Tuner settings \(432 Hz\)/.test(x)));
  check('typing 432 + Enter sends 432 Hz float32 (00 00 D8 43)', await js('state.tuner.baseFrequency === 432 && document.getElementById("tunerFreq").value === "432" && document.activeElement.id !== "tunerFreq"') && tx.some(x => /^TX Tuner settings \(432 Hz\): .*2D 00 00 D8 43 30 01 38 00 7F 00 00 00$/.test(x)), JSON.stringify(tx));
  check('demo stateDump reports tuner field 46 as 432 Hz', await js('(() => { const f = framePayloadFields(__demo.stateDump()); return f[46] && f[46][0] && Math.round(new DataView(Uint8Array.from(f[46][0].raw).buffer).getFloat32(0, true)) === 432; })()'));
  await shot('xx-tuner');
  // Up / Down inside #tunerFreq step cleanly (Electron key names: Up / Down)
  await click('#tunerFreq');
  n0 = await mark();
  await key('Up');
  tx = await txWait(n0, t => t.some(x => /^TX Tuner settings \(433 Hz\)/.test(x)));
  check('Up inside #tunerFreq steps to 433 Hz', await js('state.tuner.baseFrequency === 433 && document.getElementById("tunerFreq").value === "433"') && tx.some(x => /^TX Tuner settings \(433 Hz\): .*2D 00 80 D8 43 30 01 38 00 7F 00 00 00$/.test(x)), JSON.stringify(tx));
  n0 = await mark();
  await key('Down');
  tx = await txWait(n0, t => t.some(x => /^TX Tuner settings \(432 Hz\)/.test(x)));
  check('Down inside #tunerFreq steps back to 432 Hz', await js('state.tuner.baseFrequency === 432 && document.getElementById("tunerFreq").value === "432"') && tx.some(x => /^TX Tuner settings \(432 Hz\): .*2D 00 00 D8 43 30 01 38 00 7F 00 00 00$/.test(x)), JSON.stringify(tx));
  // Clearing input reverts to previous Hz (does NOT send 400)
  n0 = await mark();
  await js('{ const f = document.getElementById("tunerFreq"); f.focus(); f.value = ""; }');
  await key('Return');
  await settle({ quiet: 300 });
  check('empty input + Enter reverts to 432 Hz without sending 400', await js('state.tuner.baseFrequency === 432 && document.getElementById("tunerFreq").value === "432"') && (await txSince(n0)).filter(x => /^TX Tuner/.test(x)).length === 0, JSON.stringify(await txSince(n0)));
  n0 = await mark();
  await js('{ const f = document.getElementById("tunerFreq"); f.focus(); f.value = ""; f.blur(); }');
  await settle({ quiet: 300 });
  check('empty input + blur reverts to 432 Hz without sending 400', await js('state.tuner.baseFrequency === 432 && document.getElementById("tunerFreq").value === "432"') && (await txSince(n0)).filter(x => /^TX Tuner/.test(x)).length === 0, JSON.stringify(await txSince(n0)));
  // Typing 450 without committing and pressing Up steps from typed value (451, not 433)
  n0 = await mark();
  await click('#tunerFreq'); await js('document.getElementById("tunerFreq").select()'); await type('450');
  await key('Up');
  tx = await txWait(n0, t => t.some(x => /^TX Tuner settings \(451 Hz\)/.test(x)));
  check('Up after typing 450 at 432 steps to 451 Hz', await js('state.tuner.baseFrequency === 451 && document.getElementById("tunerFreq").value === "451"') && tx.some(x => /^TX Tuner settings \(451 Hz\): .*2D 00 80 E1 43 30 01 38 00 7F 00 00 00$/.test(x)), JSON.stringify(tx));
  // Typing 500 + Enter clamps to 480 and visibly displays 480; 350 clamps to 400
  n0 = await mark();
  await click('#tunerFreq'); await js('document.getElementById("tunerFreq").select()'); await type('500'); await key('Return');
  tx = await txWait(n0, t => t.some(x => /^TX Tuner settings \(480 Hz\)/.test(x)));
  check('typing 500 + Enter clamps, sends 480, displays 480, and disables +', await js('state.tuner.baseFrequency === 480 && document.getElementById("tunerFreq").value === "480" && document.getElementById("tunerFreqUp").disabled') && tx.some(x => /^TX Tuner settings \(480 Hz\): .*2D 00 00 F0 43 30 01 38 00 7F 00 00 00$/.test(x)), JSON.stringify(tx));
  n0 = await mark();
  await click('#tunerFreq'); await js('document.getElementById("tunerFreq").select()'); await type('350'); await key('Return');
  tx = await txWait(n0, t => t.some(x => /^TX Tuner settings \(400 Hz\)/.test(x)));
  check('typing 350 + Enter clamps, sends 400, displays 400, and disables −', await js('state.tuner.baseFrequency === 400 && document.getElementById("tunerFreq").value === "400" && document.getElementById("tunerFreqDown").disabled') && tx.some(x => /^TX Tuner settings \(400 Hz\): .*2D 00 00 C8 43 30 01 38 00 7F 00 00 00$/.test(x)), JSON.stringify(tx));
  // Changing reference pitch preserves state.tuner.muted (and demo stateDump emits field 63)
  check('tuner is unmuted before testing mute preservation', await js('state.tuner.muted === false'));
  n0 = await mark();
  await click('#tunerMute');
  await txWait(n0, t => t.some(x => /^TX Tuner settings \(400 Hz, muted\)/.test(x)));
  check('mute toggle transitions false -> true', await js('state.tuner.muted === true && document.getElementById("tunerMute").getAttribute("aria-pressed") === "true"'));
  n0 = await mark();
  await click('#tunerFreq'); await js('document.getElementById("tunerFreq").select()'); await type('432'); await key('Return');
  tx = await txWait(n0, t => t.some(x => /^TX Tuner settings \(432 Hz, muted\)/.test(x)));
  check('changing reference pitch preserves muted state and demo reports field 63', await js('state.tuner.muted === true && state.tuner.baseFrequency === 432 && (() => { const f = framePayloadFields(__demo.stateDump()); return f[63] && f[63][0] && f[63][0].value === 1; })()') && tx.some(x => /^TX Tuner settings \(432 Hz, muted\): .*2D 00 00 D8 43 30 01 38 01 7F 00 00 00$/.test(x)), JSON.stringify(tx));
  // Escape inside #tunerFreq reverts text and keeps tuner open; second Escape closes it
  n0 = await mark();
  await click('#tunerFreq'); await js('document.getElementById("tunerFreq").select()'); await type('450');
  await key('Escape');
  await settle({ quiet: 300 });
  check('Escape inside #tunerFreq reverts to 432, blurs, keeps tuner open, and sends nothing', await js('state.tuner.open && !document.getElementById("tunerOverlay").hidden && state.tuner.baseFrequency === 432 && document.getElementById("tunerFreq").value === "432" && document.activeElement.id !== "tunerFreq"') && (await txSince(n0)).filter(x => /^TX Tuner/.test(x)).length === 0, JSON.stringify(await txSince(n0)));
  await key('Escape');
  await checkSoon('second Escape closes the tuner', 'document.getElementById("tunerOverlay").hidden && !state.tuner.open');
  // State-dump field 46 and 63 are ignored while tuner is open; clamped / defaulted when closed
  const dumpResult = await js(`(() => {
    const snap = {
      selectedPreset: state.selectedPreset,
      presetSlots: structuredClone(state.presetSlots),
      fourPresetMode: state.fourPresetMode,
      presetDirty: state.presetDirty,
      capture: structuredClone(state.capture),
      cabIR: structuredClone(state.cabIR),
      amp: structuredClone(state.amp),
      gate: structuredClone(state.gate),
      stateBytes: state.stateBytes.slice(),
      stateMode: state.stateMode,
      tuner: structuredClone(state.tuner),
    };
    const run = (hz, muted) => {
      state.stateBytes = [0x68, snap.selectedPreset - 1, 0xF5, 0x02, ...float32LE(hz), ...(muted ? [0xF8, 0x03, 1] : [])];
      parseBufferedCurrentState();
      return { baseFrequency: state.tuner.baseFrequency, muted: state.tuner.muted };
    };
    state.tuner.baseFrequency = 432; state.tuner.muted = true; state.tuner.open = true;
    const whileOpen = run(415, false);
    state.tuner.open = false;
    const normal = run(415, false);
    const high = run(550, true);
    const low = run(300, false);
    const inf = run(Infinity, false);
    Object.assign(state, snap);
    return { whileOpen, normal, high, low, inf };
  })()`);
  check('state-dump field 46/63 ignored while tuner is open', dumpResult.whileOpen.baseFrequency === 432 && dumpResult.whileOpen.muted === true, JSON.stringify(dumpResult.whileOpen));
  check('state-dump field 46 parses valid Hz, clamps 550->480 and 300->400, defaults Infinity->440', dumpResult.normal.baseFrequency === 415 && dumpResult.normal.muted === false && dumpResult.high.baseFrequency === 480 && dumpResult.high.muted === true && dumpResult.low.baseFrequency === 400 && dumpResult.inf.baseFrequency === 440, JSON.stringify(dumpResult));
  // Reset both UI state and demo pedal back to default 440 Hz / unmuted for subsequent tests (real onDisconnected is checked below).
  await js('openTuner(false); setTunerOption({ baseFrequency: 440, muted: false }); closeTuner(true);');
  await click('#tunerBtn');
  await click('#tunerClose');
  await checkSoon('tuner back at 440 Hz, unmuted, closed', '!state.tuner.open && state.tuner.baseFrequency === 440 && !state.tuner.muted && document.getElementById("tunerFreq").value === "440" && document.getElementById("tunerMute").getAttribute("aria-pressed") === "false" && document.getElementById("tunerOverlay").hidden && !document.getElementById("tunerBtn").classList.contains("on")');
  // P2-2: blur/change fired when disconnect or close hides the overlay must revert stale typed Hz instead of overwriting 440
  await click('#tunerBtn');
  await checkSoon('tuner reopens for disconnect-blur check', 'state.tuner.open && state.tuner.baseFrequency === 440');
  n0 = await mark();
  await click('#tunerFreq'); await js('document.getElementById("tunerFreq").select()'); await type('465');
  await js('{ const f = document.getElementById("tunerFreq"); state.tuner.baseFrequency = 440; state.tuner.muted = false; state.tuner.live = true; closeTuner(false); if (document.activeElement === f) f.blur(); else f.dispatchEvent(new FocusEvent("blur")); }');
  await settle({ quiet: 300 });
  check('blur after close/disconnect reverts to 440 without committing stale 465', await js('!state.tuner.open && state.tuner.baseFrequency === 440 && document.getElementById("tunerFreq").value === "440"') && (await txSince(n0)).filter(x => /^TX Tuner/.test(x)).length === 0, JSON.stringify(await txSince(n0)));
  await click('#tunerBtn');
  await click('#tunerClose');
  await settle();

  // ---------------------------------------------------------------- header Mute and the tuner's mute re-arm
  // Mute Input is a global setting (67 {1:1 12:0|1}, read back as 66 field 15). The pedal still reports it on after the
  // tuner closes but needs a fresh off → on to mute again, so closing the tuner sends both (after the tuner-off write).
  const MUTE_IN = (on) => frameHex([0x08, 0x01, 0x60, on ? 1 : 0], 67);
  await checkSoon('the header Mute button is ready once the device settings are read at connect', '!document.getElementById("muteBtn").disabled && document.getElementById("muteBtn").getAttribute("aria-pressed") === "false"');
  n0 = await mark();
  await click('#muteBtn');
  tx = await txWait(n0, t => t.some(x => x.endsWith(': ' + MUTE_IN(true))));
  tx = tx.filter(x => /Mute Input/.test(x));
  check('header Mute sends Mute Input on, exactly 67 {1:1 12:1}', tx.length === 1 && tx[0] === 'TX Device monitoring: Mute Input ON: ' + MUTE_IN(true), JSON.stringify(tx));
  await checkSoon('… and turns red, pressed (read back from 66 field 15)', 'document.getElementById("muteBtn").classList.contains("mute-active") && document.getElementById("muteBtn").getAttribute("aria-pressed") === "true" && __dev.settings.muteInput === true');
  await click('#tunerBtn');
  await checkSoon('the tuner opens while the input is muted', 'state.tuner.open');
  n0 = await mark();
  await click('#tunerClose');
  tx = (await txWait(n0, t => t.filter(x => /^TX (Tuner off|Device monitoring: Mute Input)/.test(x)).length >= 3)).filter(x => /^TX (Tuner off|Device monitoring: Mute Input)/.test(x)).map(x => x.split(': ').pop());
  check('closing the tuner re-arms the mute: Tuner off, then Mute Input off and on again', JSON.stringify(tx) === JSON.stringify([frameHex([0x20, 0x00], 127), MUTE_IN(false), MUTE_IN(true)]), JSON.stringify(tx));
  await checkSoon('the mute is still on afterwards', '__dev.settings.muteInput === true && document.getElementById("muteBtn").classList.contains("mute-active")');
  n0 = await mark();
  await click('#muteBtn');
  tx = await txWait(n0, t => t.some(x => x.endsWith(': ' + MUTE_IN(false))));
  tx = tx.filter(x => /Mute Input/.test(x));
  check('header Mute again sends Mute Input off (an explicit 0)', tx.length === 1 && tx[0].endsWith(': ' + MUTE_IN(false)), JSON.stringify(tx));
  await checkSoon('… and the button is back to normal', '!document.getElementById("muteBtn").classList.contains("mute-active") && __dev.settings.muteInput === false');
  await click('#tunerBtn'); await checkSoon('tuner up again, input not muted', 'state.tuner.open');
  n0 = await mark();
  await click('#tunerClose'); await waitFor('!state.tuner.open');
  await settle({ quiet: 600 });
  check('without the mute, closing the tuner sends only Tuner off', JSON.stringify((await txSince(n0)).map(x => x.split(': ')[0])) === JSON.stringify(['TX Tuner off']), JSON.stringify(await txSince(n0)));

  // ---------------------------------------------------------------- metronome
  await js('document.activeElement.blur()');
  await key('n');
  await checkSoon('N opens the metronome', '!document.getElementById("metroOverlay").hidden && __metro.state.open');
  await toComputerTab();
  await js('__metro.setBpm(240)');
  await key(' '); await sleep(1600);
  const beats = await js('__metro.state.count');
  check('Space starts it and beats advance (240 BPM, ~1.6 s, audio start-up tolerated)', (await js('__metro.state.running')) && beats >= 3 && beats <= 8, String(beats));
  check('beat indicator follows the count', await js('document.querySelectorAll("#metroBeats span").length === 4 && !!document.querySelector("#metroBeats span.on")'));
  await key(' ');
  await checkSoon('Space stops it', '!__metro.state.running');
  await js('__metro.state.taps = [2000, 1500, 1000, 500].map(d => performance.now() - d); __metro.tap()'); await frame(); // 5 taps, 500 ms apart
  check('tap tempo averages the gaps', Math.abs((await js('__metro.state.bpm')) - 120) <= 3, String(await js('__metro.state.bpm')));
  await key('Escape');
  await checkSoon('Escape closes the metronome', 'document.getElementById("metroOverlay").hidden && !__metro.state.open');
  check('BPM is remembered', (await js('JSON.parse(localStorage.getItem("metronome")).bpm')) === 120);
  check('output selector offers the system default', await js('document.querySelector("#metroOut option").value === "" && document.querySelector("#metroOut option").textContent === "System default"'));

  // ---------------------------------------------------------------- advanced metronome
  const M = (code) => js('(() => { const m = __metro, s = m.state; return ' + code + '; })()');
  const advShown = () => js('!document.getElementById("metroAdv").hidden && getComputedStyle(document.getElementById("metroAdv")).display !== "none"');
  const evs = (setup, bar = 0) => js(`__ui.metroBarEvents(${JSON.stringify(setup)}, ${bar}).map(e => [e.offsetBeats, e.role])`);
  const near = (a, b) => a.length === b.length && a.every((e, i) => Math.abs(e[0] - b[i][0]) < 1e-4 && e[1] === b[i][1]);
  check('a fresh install: Simple mode, levels at 100 %, no stored advanced setup needed', await M('s.mode === "simple" && s.opensIn === "simple" && s.levels.accent === 1 && s.levels.main === 1 && s.levels.sub === 1'));
  await js('document.activeElement.blur()');
  await key('n'); await waitFor('!document.getElementById("metroOverlay").hidden'); await toComputerTab();
  check('the overlay header has a Simple / Advanced switch, Simple selected', (await js('[...document.querySelectorAll("#metroMode button")].map(b => b.textContent + (b.classList.contains("on") ? "*" : "")).join(",")')) === 'Simple*,Advanced');
  check('Simple hides the advanced controls (no sections, Levels, bar counter)', !(await advShown()) && await js('document.getElementById("metroLevels").hidden && document.getElementById("metroStatus").hidden && !document.getElementById("metroBeatsLbl").hidden'));
  await shot('19-metro-simple');
  const hOf = (sel) => js(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); return e ? Math.round(e.getBoundingClientRect().height) : -1; })()`);
  check('metronome header: "Metronome" label left, Simple / Advanced right, one line', await js('(() => { const l = document.querySelector("#metroOverlay .metro-title").getBoundingClientRect(), m = document.getElementById("metroMode").getBoundingClientRect(), c = document.querySelector("#metroOverlay .tuner-card").getBoundingClientRect(); return document.querySelector("#metroOverlay .metro-title").textContent === "Metronome" && l.left - c.left < 30 && c.right - m.right < 30 && Math.abs((l.top + l.bottom) / 2 - (m.top + m.bottom) / 2) < 2; })()'));
  check('Simple: Beats / Volume / Output share one row, controls 30 px tall', await js('(() => { const b = ["metroBeatsLbl", "metroVol", "metroOut"].map(id => document.getElementById(id).closest(".metro-field").getBoundingClientRect()); return b.every(r => Math.abs(r.bottom - b[0].bottom) < 2); })()') && (await hOf('#metroBeatsLbl .stepper')) === 30 && (await hOf('#metroOut')) === 30 && (await hOf('#metroDown')) === 30 && (await hOf('#metroTap')) === 30);
  check('the Volume label carries its value as a faint note', /^Volume\s*60\u202f%$/.test(await js('document.querySelector(".metro-vol h4").textContent')), await js('document.querySelector(".metro-vol h4").textContent'));
  await click('#metroBeatsLbl button[data-d="1"]');
  check('the Beats stepper + adds a beat (5 dots), − takes it back', await js('__metro.state.beats === 5 && document.querySelectorAll("#metroBeats span").length === 5'));
  await click('#metroBeatsLbl button[data-d="-1"]');
  check('… and back to 4', await js('__metro.state.beats === 4 && document.getElementById("metroBeatsSel").value === "4"'));
  await js('{ const r = document.getElementById("metroTempo"); r.value = "150"; r.dispatchEvent(new Event("input")); }');
  check('the tempo slider sets the BPM', await js('__metro.state.bpm === 150 && document.getElementById("metroBpm").value === "150"'));
  await js('__metro.setBpm(120)');
  await click('[data-fk="metro-mode-advanced"]'); await waitFor(advShown);
  check('the Advanced switch shows the controls', await advShown() && (await js('[...document.querySelectorAll("#metroAdv h4")].map(h => h.firstChild.textContent).join("|")')) === 'Beats|Note value|Pattern|Accents|Subdivision|Swing|Count-in' && (await js('[...document.querySelectorAll("#metroAdv .metro-trow .switch")].map(b => b.textContent).join("|")')) === 'Tempo trainer|Gap trainer' && await js('!!document.querySelector(\'[data-fk="metro-countin-0"]\')'));
  check('the Accents label has the hint beside it', (await js('document.querySelector("#metroAdv .metro-hint").textContent')) === 'Click a beat to cycle accent, normal, soft, mute' && await js('(() => { const h = document.querySelector("#metroAdv .metro-hint").getBoundingClientRect(), l = document.querySelector("#metroAdv .metro-hint").parentElement.getBoundingClientRect(); return Math.abs(h.bottom - l.bottom) < 3; })()'));
  check('Beats / Note value / Pattern and Subdivision / Swing / Count-in share three columns', await js('(() => { const x = (fk) => Math.round(document.querySelector(`[data-fk="${fk}"]`).closest(".metro-field").getBoundingClientRect().left); return x("metro-adv-beats") === x("metro-sub-1") && x("metro-note") === x("metro-swing") && x("metro-pattern") === x("metro-countin-0") && x("metro-note") - x("metro-adv-beats") > 100; })()'));
  const advH = await js('["[data-fk=\\"metro-adv-beats\\"]", "[data-fk=\\"metro-note\\"]", "[data-fk=\\"metro-pattern\\"]", "[data-fk=\\"metro-cell-0\\"]", "[data-fk=\\"metro-sub-1\\"]", "[data-fk=\\"metro-countin-0\\"]", "[data-fk=\\"metro-ramp-target\\"]", "#metroLevels", "#metroOut"].map(q => { const e = document.querySelector(q); const t = e.closest(".stepper") || (e.tagName === "BUTTON" && e.parentElement.classList.contains("seg") ? e.parentElement : e); return Math.round(t.getBoundingClientRect().height); }).join()');
  check('Advanced: one 30 px control height (stepper, pills, drop-downs, cells, Levels…)', advH === '30,30,30,30,30,30,30,30,30', advH);
  check('the trainer sentences share columns (to / play, steppers line up)', await js('(() => { const l = (fk) => Math.round(document.querySelector(`[data-fk="${fk}"]`).closest(".stepper").getBoundingClientRect().left); return l("metro-ramp-target") === l("metro-gap-play") && l("metro-ramp-step") === l("metro-gap-mute"); })()'));
  check('bar counter left and signature right on one baseline', await js('(() => { const a = document.getElementById("metroStatus").getBoundingClientRect(), b = document.getElementById("metroSig").getBoundingClientRect(); return Math.abs(a.bottom - b.bottom) < 1 && b.left > a.right + 200; })()') && (await js('document.getElementById("metroSig").textContent')) === '4/4');
  check('Volume / Output / Levels… share one bottom line', await js('(() => { const b = ["metroVol", "metroOut", "metroLevels"].map(id => document.getElementById(id).getBoundingClientRect().bottom); return Math.max(...b) - Math.min(...b) < 2; })()'));
  check('Advanced shows Levels… and the bar counter, hides the Simple beats select', await js('!document.getElementById("metroLevels").hidden && !document.getElementById("metroStatus").hidden && document.getElementById("metroBeatsLbl").hidden'));
  const cardW = await js('document.querySelector("#metroOverlay .tuner-card").getBoundingClientRect().width');
  check('the advanced card grows to ~640 px', cardW > 600 && cardW <= 642, String(cardW));
  check('advanced defaults: 4/4, beat 1 accented', (await js('document.querySelector(\'[data-fk="metro-pattern"]\').value')) === '4/4' && (await js('[...document.querySelectorAll(".metro-cell")].map(c => c.classList[1]).join()')) === 'accent,normal,normal,normal');
  check('beats per bar goes 1–16 and the note value offers 4 / 8 / 16', (await js('(() => { const i = document.querySelector(\'[data-fk="metro-adv-beats"]\'); return i.min + "-" + i.max; })()')) === '1-16' && (await js('[...document.querySelectorAll(\'[data-fk="metro-note"] button\')].map(o => o.dataset.v).join()')) === '4,8,16');
  check('the Pattern select offers 4/4, 3/4, 6/8, 5/4, 7/8, 12/8', (await js('[...document.querySelectorAll(\'[data-fk="metro-pattern"] option:not(:disabled)\')].map(o => o.textContent).join("|")')) === '4/4|3/4|6/8 (3+3)|5/4 (3+2)|7/8 (2+2+3)|12/8 (4×3)');
  const setSel = (fk, v) => js(`{ const s = document.querySelector('[data-fk="${fk}"]'); s.value = ${JSON.stringify(String(v))}; s.dispatchEvent(new Event("change")); }`);
  const cells = () => js('[...document.querySelectorAll(".metro-cell")].map(c => c.classList[1]).join()');
  await setSel('metro-pattern', '5/4'); await frame();
  check('the 5/4 (3+2) preset sets the cells (accent soft soft normal soft)', (await cells()) === 'accent,soft,soft,normal,soft' && await M('s.adv.beats === 5 && s.adv.note === 4'));
  await setSel('metro-pattern', '7/8'); await frame();
  check('the 7/8 (2+2+3) preset sets the cells and the note value 8', (await cells()) === 'accent,soft,normal,soft,normal,soft,soft' && await M('s.adv.note === 8') && (await js('document.querySelector(\'[data-fk="metro-note"] button.on\')?.dataset.v')) === '8' && (await js('document.getElementById("metroSig").textContent')) === '7/8');
  await setSel('metro-pattern', '12/8'); await frame();
  check('the 12/8 (4×3) preset makes twelve cells in four groups of three', (await cells()) === 'accent,soft,soft,normal,soft,soft,normal,soft,soft,normal,soft,soft');
  await setSel('metro-pattern', '4/4'); await frame();
  const roles = [];
  for (let i = 0; i < 4; i++) { await click('[data-fk="metro-cell-1"]'); roles.push(await js('__metro.state.adv.pattern[1]')); }
  check('clicking a cell cycles its role: Normal → Soft → Mute → Accent → Normal', roles.join() === 'soft,mute,accent,normal', roles.join());
  await click('[data-fk="metro-cell-2"]'); await frame();
  check('an edited pattern shows as Custom', (await js('document.querySelector(\'[data-fk="metro-pattern"]\').value')) === 'custom' && (await js('document.querySelector(\'[data-fk="metro-cell-2"] .r\').textContent')) === 'Soft');
  await setSel('metro-adv-beats', 16); await frame();
  check('beats per bar goes up to 16 (new cells are Normal, edits kept)', (await js('document.querySelectorAll(".metro-cell").length')) === 16 && await M('s.adv.pattern[2] === "soft" && s.adv.pattern[15] === "normal"'));
  await setSel('metro-pattern', '4/4'); await frame();

  // the pure event generator
  const T = 1 / 3;
  check('metroBarEvents: 5/4 (3+2) with triplets', near(await evs({ beats: 5, pattern: ['accent', 'soft', 'soft', 'normal', 'soft'], sub: 3 }),
    [0, 1, 2, 3, 4].flatMap((b) => [[b, ['accent', 'soft', 'soft', 'normal', 'soft'][b]], [b + T, 'sub'], [b + 2 * T, 'sub']])), JSON.stringify(await evs({ beats: 5, pattern: ['accent', 'soft', 'soft', 'normal', 'soft'], sub: 3 })));
  const sw = async (swing) => (await evs({ beats: 2, sub: 2, swing })).map(e => e[0]);
  check('swing for 2: off-beat at 0.5 (0 %), 0.583 (50 %), 2/3 (100 %)', near((await sw(0)).map(x => [x, '']), [0, 0.5, 1, 1.5].map(x => [x, ''])) && Math.abs((await sw(50))[1] - 7 / 12) < 1e-4 && Math.abs((await sw(100))[1] - 2 / 3) < 1e-4 && Math.abs((await sw(100))[3] - 5 / 3) < 1e-4, JSON.stringify([await sw(0), await sw(50), await sw(100)]));
  check('swing for 4: 16ths pair up inside each half beat (100 % → 0, 1/3, 1/2, 5/6)', near(await evs({ beats: 1, sub: 4, swing: 100 }), [[0, 'accent'], [1 / 3, 'sub'], [0.5, 'sub'], [5 / 6, 'sub']]), JSON.stringify(await evs({ beats: 1, sub: 4, swing: 100 })));
  check('swing does nothing for triplets', near(await evs({ beats: 1, sub: 3, swing: 100 }), [[0, 'accent'], [T, 'sub'], [2 * T, 'sub']]));
  check('a muted cell stays in the list as mute (the indicator still lights)', near(await evs({ beats: 3, pattern: ['accent', 'mute', 'normal'] }), [[0, 'accent'], [1, 'mute'], [2, 'normal']]));
  const ciSetup = { beats: 3, pattern: ['accent', 'soft', 'soft'], sub: 2, countIn: 2 };
  check('count-in bars are plain clicks without subdivisions, then the pattern', near(await evs(ciSetup, 0), [[0, 'accent'], [1, 'normal'], [2, 'normal']]) && near(await evs(ciSetup, 1), [[0, 'accent'], [1, 'normal'], [2, 'normal']]) && (await evs(ciSetup, 2)).length === 6 && (await evs(ciSetup, 2))[1][1] === 'sub');
  const gapSetup = { beats: 2, sub: 2, countIn: 1, gap: { on: true, play: 2, mute: 1 } };
  const gapBars = [];
  for (let b = 0; b < 8; b++) gapBars.push([...new Set((await evs(gapSetup, b)).map(e => e[1] === 'mute' ? 'mute' : 'play'))].join('/'));
  check('gap trainer mutes the right bars (1-bar count-in, play 2, rest 1)', gapBars.join() === 'play,play,play,mute,play,play,mute,play', gapBars.join());
  check('a rest bar keeps every event (beats and subs) as mute', near(await evs(gapSetup, 3), [[0, 'mute'], [0.5, 'mute'], [1, 'mute'], [1.5, 'mute']]));
  check('tempo trainer rule: +5 every 2 bars from 96, stopping at 110', (await js('[0,1,2,3,4,5,6,7,8].map(m => __metro.rampBpm({ ramp: { on: true, target: 110, step: 5, every: 2 } }, 96, m)).join()')) === '96,96,101,101,106,106,110,110,110');
  check('the generator is exposed on window.__ui', await js('typeof __ui.metroBarEvents === "function"'));

  // subdivision / swing / count-in controls
  await click('[data-fk="metro-sub-3"]');
  check('subdivision 3 disables swing', await js('document.querySelector(\'[data-fk="metro-swing"]\').disabled') && await M('s.adv.sub === 3'));
  await click('[data-fk="metro-sub-2"]');
  await js('{ const r = document.querySelector(\'[data-fk="metro-swing"]\'); r.value = "60"; r.dispatchEvent(new Event("input")); }');
  check('subdivision 2 enables swing and the slider sets it', await js('!document.querySelector(\'[data-fk="metro-swing"]\').disabled') && await M('s.adv.sub === 2 && s.adv.swing === 60'));
  await click('[data-fk="metro-countin-1"]');
  check('count-in buttons set 0 / 1 / 2 bars', await M('s.adv.countIn === 1') && await js('document.querySelector(\'[data-fk="metro-countin-1"]\').classList.contains("on")'));

  // a real run: count-in, pattern with sub pips, then the gap trainer through the scheduler
  await js('__metro.setBpm(300)');
  await js('document.activeElement.blur()');
  // 300 BPM: one 4-beat bar takes 0.8 s, so the count-in shows first and bar 1 follows; wait for each state.
  await key(' ');
  await checkSoon('advanced run: the count-in shows in the bar counter', async () => /^Count-in 1 \/ 1$/.test(await js('document.getElementById("metroStatus").textContent')), () => js('document.getElementById("metroStatus").textContent'));
  await waitFor(() => M('s.scheduled.filter(e => e.bar === 1).length === 8 && s.scheduled.some(e => e.bar >= 2)'));
  await checkSoon('advanced run: beat pips with smaller sub pips, the bar counter counts', async () => await js('document.querySelectorAll("#metroBeats .pip").length === 4 && document.querySelectorAll("#metroBeats .subpip").length === 4') && /^Bar \d+/.test(await js('document.getElementById("metroStatus").textContent')), () => js('document.getElementById("metroStatus").textContent'));
  check('advanced run: the scheduler played count-in clicks, then the pattern with swung subs', await M(`(() => { const ev = s.scheduled; const ci = ev.filter(e => e.bar === 0), b1 = ev.filter(e => e.bar === 1); return ci.length === 4 && ci.every(e => e.role !== "sub") && b1.length === 8 && Math.abs(b1[1].offsetBeats - 0.6) < 1e-4 && b1[1].role === "sub"; })()`), await M('JSON.stringify(s.scheduled.slice(0, 12).map(e => [e.bar, e.offsetBeats, e.role]))'));
  await key(' '); await waitFor('!__metro.state.running');
  await js('(() => { const m = __metro.state; m.adv = __metro.normSetup({ beats: 1, sub: 1, countIn: 0, gap: { on: true, play: 1, mute: 2 } }); })()');
  await key(' ');
  await waitFor(() => M('s.scheduled.some(e => e.bar >= 6) && s.count >= 7'));
  const gapRun = await M('s.scheduled.map(e => e.bar + ":" + e.role).join()');
  check('gap trainer through the scheduler: bars 0, 3, 6 play, the rest are muted', /^0:accent,1:mute,2:mute,3:accent,4:mute,5:mute,6:accent/.test(gapRun), gapRun);
  check('the beat indicator keeps running through the rests', await M('s.count >= 7'), String(await M('s.count')));
  await key(' '); await waitFor('!__metro.state.running');
  // the tempo trainer
  await js('(() => { const m = __metro.state; m.adv = __metro.normSetup({ beats: 1, sub: 1, ramp: { on: true, target: 250, step: 5, every: 1 } }); })()');
  await js('__metro.setBpm(240)'); await frame();
  check('the trainer shows its range before starting', (await js('document.getElementById("metroRamp").textContent')) === 'ramps 240 → 250');
  await key(' ');
  await checkSoon('while running it shows "ramping 240 → 250"', async () => (await js('document.getElementById("metroRamp").textContent')) === 'ramping 240 → 250');
  // 1-beat bars at ~245 BPM: the ramp reaches 250 after two bars; wait until a few bars ran at the target.
  await waitFor(() => M('s.scheduled.filter(e => e.bpm === 250).length >= 3'));
  const bpms = await M('[...new Set(s.scheduled.map(e => e.bpm))].join()');
  check('the tempo ramp steps the BPM a bar at a time and stops at the target', bpms === '240,245,250', bpms);
  check('the ramped tempo is the stored BPM', await M('s.bpm === 250') && (await js('JSON.parse(localStorage.getItem("metronome")).bpm')) === 250);
  await key(' '); await waitFor('!__metro.state.running');
  check('the tempo has one source the scheduler reads (preset tempo ready for later)', await M('s.tempoFollowsPreset === false && m.effectiveBpm() === 250 && (s.presetTempo = 99, s.tempoFollowsPreset = true, m.effectiveBpm() === 99) && (s.tempoFollowsPreset = false, s.presetTempo = null, m.effectiveBpm() === 250)'));
  const hookSeen = await M('(() => { const seen = [], app = s.onTempoChange; s.onTempoChange = (b, src) => seen.push(b + src); m.setBpm(121); s.onTempoChange = app; return seen.join(); })()');
  check('a user tempo change calls the onTempoChange hook', hookSeen === '121user', hookSeen);
  check('every role has a sound source (muted has none)', await M('["accent","normal","soft","sub"].every(r => typeof m.soundFor(r).play === "function") && m.soundFor("mute") === null'));

  // Levels
  await js('(() => { const m = __metro.state; m.adv = __metro.normSetup({}); })()'); await js('__metro.setBpm(120)');
  await click('[data-fk="metro-levels"]'); await waitFor('!!document.querySelector(".levels-pop")');
  check('Levels… opens a popover with Accent, Main ticks and Subdivisions', (await js('[...document.querySelectorAll(".levels-pop .lvl-row span:first-child")].map(s => s.textContent).join("|")')) === 'Accent|Main ticks|Subdivisions');
  check('the Levels popover sits above the overlay', await js('(() => { const p = document.querySelector(".levels-pop"); const b = p.getBoundingClientRect(); return document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2)?.closest(".levels-pop") === p; })()'));
  await js('{ const r = document.querySelector(\'[data-fk="lvl-accent"]\'); r.value = "0.5"; r.dispatchEvent(new Event("input", { bubbles: true })); const q = document.querySelector(\'[data-fk="lvl-sub"]\'); q.value = "0.25"; q.dispatchEvent(new Event("input", { bubbles: true })); }');
  await shot('21-metro-levels');
  check('level sliders persist in the metronome key', await js('(() => { const l = JSON.parse(localStorage.getItem("metronome")).levels; return l.accent === 0.5 && l.main === 1 && l.sub === 0.25; })()'));
  check('levels multiply the click gains per role', await M('Math.abs(m.roleGain("accent") - s.volume * 0.5) < 1e-9 && Math.abs(m.roleGain("normal") - s.volume) < 1e-9 && Math.abs(m.roleGain("sub") - s.volume * 0.25 * 0.5) < 1e-9 && m.roleGain("mute") === 0'));
  await key('Escape'); await waitFor('!document.querySelector(".levels-pop")');
  check('Escape closes the Levels popover first, the overlay stays', !(await js('!!document.querySelector(".levels-pop")')) && await M('s.open'));
  await click('[data-fk="metro-sub-2"]'); await setSel('metro-pattern', '6/8'); await frame();
  await shot('20-metro-advanced');
  check('the signature line names the subdivision', (await js('document.getElementById("metroSig").textContent')) === '6/8 · eighths');
  await click('[data-fk="metro-ramp"]'); await click('[data-fk="metro-gap"]'); await click('[data-fk="metro-sub-3"]'); await setSel('metro-pattern', '5/4');
  await click('[data-fk="metro-cell-3"]'); await click('[data-fk="metro-cell-3"]'); await click('[data-fk="metro-countin-1"]');
  check('accent cells show the level by fill strength (accent brighter than soft, mute dashed)', await js(`(() => { const lum = (fk) => { const c = getComputedStyle(document.querySelector('[data-fk="' + fk + '"]')).backgroundColor; const m = c.match(/[\\d.]+/g).map(Number); const k = c.startsWith('color(') ? 255 : 1; return (m[0] + m[1] + m[2]) * k; }; const cs = getComputedStyle(document.querySelector('[data-fk="metro-cell-3"]')); return lum('metro-cell-0') > lum('metro-cell-1') + 60 && cs.borderTopStyle === 'dashed' && document.querySelector('[data-fk="metro-cell-3"]').classList.contains('mute'); })()`));
  check('the trainers turn on: sentences at full strength, the ramp status sits beside BPM', await js('!document.querySelector(".metro-trow.off") && !document.getElementById("metroRamp").hidden') && await js('(() => { const a = document.getElementById("metroRamp").getBoundingClientRect(), b = document.querySelector(".metro-sub span").getBoundingClientRect(); return Math.abs(a.top - b.top) < 4; })()'));
  await shot('20b-metro-advanced-trainers');
  check('the advanced card with trainers on still fits a 900 px window', await js('(() => { const c = document.querySelector("#metroOverlay .tuner-card"); return c.scrollHeight <= c.clientHeight + 1 && c.getBoundingClientRect().bottom <= innerHeight; })()'));
  await click('[data-fk="metro-ramp"]'); await click('[data-fk="metro-gap"]'); await click('[data-fk="metro-countin-0"]'); await click('[data-fk="metro-sub-2"]'); await setSel('metro-pattern', '6/8'); await frame();
  check('the advanced card fits a 900 px tall window without scrolling', await js('(() => { const c = document.querySelector("#metroOverlay .tuner-card"); return c.scrollHeight <= c.clientHeight + 1 && c.getBoundingClientRect().bottom <= innerHeight; })()'), await js('(() => { const c = document.querySelector("#metroOverlay .tuner-card"); return c.scrollHeight + " vs " + c.clientHeight; })()'));
  await click('[data-fk="metro-mode-simple"]'); await waitFor(async () => !(await advShown()));
  check('switching back to Simple hides them again, 4 plain beat dots', !(await advShown()) && (await js('document.querySelectorAll("#metroBeats > span").length')) === 4 && (await js('document.querySelectorAll("#metroBeats .pip").length')) === 0);
  await key('Escape'); await waitFor('!__metro.state.open');
  await key('n'); await waitFor('__metro.state.open'); await toComputerTab();
  check('without "Opens in: Advanced" the overlay reopens in Simple', await M('s.mode === "simple"'));
  await key('Escape'); await waitFor('!__metro.state.open');

  // ---------------------------------------------------------------- pedal library
  await key('4'); await frame();
  // A capture whose type word we don't know yet: no icon, but the raw word stays in the row's tooltip.
  await js('window.__kindDebug = []; window.__origDebug = console.debug; console.debug = (...a) => { __kindDebug.push(a.join(" ")); }; state.library.user.push({ index: 99, name: "Zz Mystery", type: "mystery_box", instrument: "guitar", author: "Tester" }); 1');
  await click('[data-fk="lib-capture"]');
  await checkSoon('library picker lists the pedal\'s captures', async () => (await js('document.querySelectorAll(".pop .pop-item").length')) >= 8, () => js('String(document.querySelectorAll(".pop .pop-item").length)'));
  const rowOf = (name) => `[...document.querySelectorAll(".pop .pop-item")].find(x => x.querySelector(".name")?.textContent === ${JSON.stringify(name)})`;
  const kinds = (name) => js(`(() => { const r = ${rowOf(name)}; return r ? [...r.querySelectorAll(".sub .kind")].map(k => k.title).join("|") + "/" + (r.querySelector(".sub .author")?.textContent || "") : "missing"; })()`);
  check('capture row shows type and instrument icons, then the author', (await kinds('Plexi 1959 SLP')) === 'Amp head|Guitar/Neural DSP', await kinds('Plexi 1959 SLP'));
  check('kind icons are inline 14 px line drawings', await js(`(() => { const s = ${rowOf('Plexi 1959 SLP')}.querySelector(".sub .kind svg"); const r = s.getBoundingClientRect(); return s.getAttribute("viewBox") === "0 0 16 16" && s.getAttribute("fill") === "none" && Math.round(r.width) === 14 && Math.round(r.height) === 14; })()`));
  check('combo, pedal, preamp and bass get their own icons', (await kinds('AC30 TB Normal')) === 'Combo|Guitar/Neural DSP' && (await kinds('King of Tone')) === 'Pedal|Guitar/Neural DSP' && (await kinds('Bedroom Clean')) === 'Preamp|Guitar/You' && (await kinds('SVT CL Bass')) === 'Amp head|Bass/Neural DSP', [await kinds('AC30 TB Normal'), await kinds('King of Tone'), await kinds('Bedroom Clean'), await kinds('SVT CL Bass')].join(', '));
  check('a default / instrument_not_set capture has no icons, just the author', (await kinds('My Plexi Lead')) === '/You', await kinds('My Plexi Lead'));
  check('an amp_combo capture (a real pedal\'s word for a combo) gets the combo icon, labelled Combo, and logs nothing', (await kinds('Deluxe Reverb Clean')) === 'Combo|Guitar/Neural DSP' && (await js(`${rowOf('Deluxe Reverb Clean')}.querySelector(".sub .kind").innerHTML === ${rowOf('AC30 TB Normal')}.querySelector(".sub .kind").innerHTML`)) && (await js('__kindDebug.filter(l => /amp_combo/.test(l)).length')) === 0, await kinds('Deluxe Reverb Clean'));
  check('an unknown type word: no icon, raw word in the row tooltip, logged once', (await kinds('Zz Mystery')) === 'Guitar/Tester' && /mystery_box/.test(await js(`${rowOf('Zz Mystery')}.title`)) && (await js('__kindDebug.filter(l => /unknown capture kind mystery_box/.test(l)).length')) === 1, await js(`${rowOf('Zz Mystery')}?.title`) + ' ' + await js('JSON.stringify(__kindDebug)'));
  check('every capture row has a subtitle line', await js('document.querySelectorAll(".pop .pop-item.two").length === document.querySelectorAll(".pop .pop-item").length'));
  await shot('xx-library-kinds');
  await type('combo'); await frame();
  check('searching a type word ("combo") finds the combo captures', (await js('[...document.querySelectorAll(".pop .pop-item .name")].map(x => x.textContent).join("|")')) === 'AC30 TB Normal|Deluxe Reverb Clean', await js('[...document.querySelectorAll(".pop .pop-item .name")].map(x => x.textContent).join("|")'));
  for (let i = 0; i < 5; i++) await key('Backspace');
  await js('console.debug = __origDebug; state.library.user.pop(); 1');
  await type('plexi'); await frame();
  const libName = await js('document.querySelector(".pop-item .name")?.textContent');
  check('library search filters', (await js('document.querySelectorAll(".pop-item").length')) === 2 && /plexi/i.test(libName || ''), String(libName));
  await key('Return');
  await checkSoon('slot chooser appears', '!!document.querySelector(".modal .slots")');
  await click('.modal [data-fk="pickslot-9"]');
  n0 = await txCount();
  await key('Return');
  tx = await txWait(n0, tx => tx.some(t => /^TX Load library capture/.test(t)));
  check('load-into-slot packet sent (SetCaptureSlotContentRequest, type 80)', tx.some(t => /^TX Load library capture "Plexi 1959 SLP" into slot 9: .*50 00 00 00$/.test(t)), JSON.stringify(tx));
  await checkSoon('slot 9 now holds the library capture', async () => (await js('state.captureNames.get(9)')) === libName, () => js('String(state.captureNames.get(9))'));
  await checkSoon('capture node shows it', async () => (await js('document.querySelector("[data-stage=capture] .model").textContent')) === libName);
  await checkSoon('no popover or dialog left open', '!document.querySelector(".pop") && !document.querySelector(".modal")');
  await key('5'); await frame();
  await waitFor('document.querySelectorAll(".cab-library-section .library-item").length >= 5');
  check('cab library rows show plain names with preview controls', await js('(() => { const rows = [...document.querySelectorAll(".cab-library-section .library-row")]; return rows.length >= 5 && rows[0].querySelector(".library-item")?.textContent === "412 V30" && rows[0].querySelector(".library-preview")?.getAttribute("aria-label") === "Preview 412 V30" && !rows[0].querySelector(".kind"); })()'), await js('document.querySelector(".cab-library-section .library-row")?.outerHTML'));
  await js('window.__libNode = document.querySelector(".cab-library-content")');
  await click('[data-fk="cab-lib-search"]'); await type('412'); await js('render()'); await frame(); await js('render()'); await frame();
  check('the cab library search keeps focus and its list is not rebuilt by redraws', await js('document.activeElement === document.querySelector("[data-fk=cab-lib-search]") && document.querySelector(".cab-library-content") === window.__libNode && document.activeElement.value === "412" && [...document.querySelectorAll(".cab-library-section .library-row")].filter(r => !r.hidden).length >= 2 && [...document.querySelectorAll(".cab-library-section .library-row")].filter(r => !r.hidden).every(r => /412/.test(r.textContent))'));
  for (let i = 0; i < 3; i++) await key('Backspace');
  check('… its caret stayed at the end: three Backspaces clear it and every cab and IR shows again', await js('document.querySelector("[data-fk=cab-lib-search]").value === "" && [...document.querySelectorAll(".cab-library-section .library-row")].every(r => !r.hidden)'), await js('document.querySelector("[data-fk=cab-lib-search]").value + " / hidden " + [...document.querySelectorAll(".cab-library-section .library-row")].filter(r => r.hidden).length'));
  await js('document.activeElement.blur(); delete window.__libNode'); await frame();
  await rightClick('[data-fk="node-cab"]');
  await js(ctxItem('Pick a cab from the library') + '.click()');
  await checkSoon('the cab node menu\'s "Pick a cab from the library…" goes to the library search', 'document.activeElement === document.querySelector("[data-fk=cab-lib-search]")');
  await js('document.activeElement.blur()'); await frame();
  await key('4'); await frame();

  // ---------------------------------------------------------------- slot usage scan
  // Preset 5 is dirty now (slot 9 load above). The scan switches presets, so it must refuse.
  check('Usage… sits next to Load from library…', await js('document.querySelector(\'[data-fk="usage-capture"]\')?.nextElementSibling?.dataset.fk === "lib-capture"'));
  await click('[data-fk="usage-capture"]'); await waitFor('!!document.querySelector(".pop.usage-pop")');
  check('Usage… opens the slot usage menu', await js('!!document.querySelector(".pop.usage-pop") && document.querySelector(\'[data-fk="usage-scan"]\')?.textContent === "Scan slot usage…"'));
  check('scan is disabled while there are unsaved edits, and says why', await js('document.querySelector(\'[data-fk="usage-scan"]\').disabled && /discard/.test(document.querySelector(\'[data-fk="usage-why"]\')?.textContent || "")'));
  await shot('10a-usage-dirty');
  await key('Escape');
  check('Escape closes the usage menu', await js('!document.querySelector(".pop")'));
  await key('s', [MOD]); await waitFor('!state.presetDirty'); await settle();   // save: the scan may run now
  const origin = await js('state.selectedPreset');
  const saved = await js('[...Array(64).keys()].map(i => i + 1).filter(i => !/^empty$/i.test(state.presetNames.get(i))).length');
  // partial: stop it after a few presets
  await click('[data-fk="usage-capture"]'); await waitFor('!!document.querySelector(\'[data-fk="usage-scan"]\')');
  check('scan is enabled once the edits are saved', await js('!document.querySelector(\'[data-fk="usage-scan"]\').disabled && !document.querySelector(\'[data-fk="usage-why"]\')'));
  // Stop it from inside the page as soon as the third preset is being scanned: a round trip from this
  // process can take longer than scanning the rest on a slow VM, so polling from here could miss the window.
  const armStop = js(`new Promise(res => { const t0 = Date.now(); const iv = setInterval(() => {
    const m = /^Scanning presets (\\d+)\\//.exec(__ui.lastAction || '');
    if ((m && +m[1] >= 3) || Date.now() - t0 > ${TIMEOUT}) { clearInterval(iv); document.querySelector('[data-fk="usage-stop"]')?.click(); res(m ? +m[1] : -1); }
  }, 1); })`);
  await click('[data-fk="usage-scan"]');
  const stoppedAt = await armStop;
  await waitFor('!__ui.scanning', { timeout: 15000 });
  await checkSoon('Stop scan ends early and says it was partial', async () => await js('__ui.usage && !__ui.usage.complete') && /^Partial scan: stopped after \d+ of \d+ presets$/.test(await js('document.querySelector(\'[data-fk="usage-partial"]\')?.textContent || ""')), async () => 'stop at ' + stoppedAt + ': ' + await js('document.querySelector(".usage-pop")?.textContent'));
  await checkSoon('a stopped scan still returns to the origin preset', async () => (await js('state.selectedPreset')) === origin);
  check('… and then it is not known which slots are free', await js('!!document.querySelector(\'[data-fk="usage-unknown"]\') && !document.querySelector(\'[data-fk="usage-free"], [data-fk="usage-free-cab"], [data-fk="usage-feeds"]\')') && JSON.stringify((await js(`__agent.run('get_slot_usage', {}, 'Test')`)).result) === '{"scanned":false,"capture":null,"cab":null}', await js('document.querySelector(".usage-pop")?.textContent || ""'));
  await settle();
  // full scan
  n0 = await txCount();
  await js('document.querySelector(\'[data-fk="usage-scan"]\').click()');
  let progress = '';
  for (const t0 = Date.now(); Date.now() - t0 < 30000 && await js('__ui.scanning');) { const a = await js('document.getElementById("lastAction").textContent'); if (/^Scanning presets \d+\/\d+…$/.test(a)) progress = a; await sleep(15); }
  await waitFor('__ui.usage && __ui.usage.complete'); await settle();
  check('status bar shows scan progress ("Scanning presets 12/25…")', progress !== '', progress);
  const usage = await js('__ui.usage');
  check('scan covers every saved preset and completes', usage.complete && usage.scanned === saved && usage.total === saved, JSON.stringify({ scanned: usage.scanned, total: usage.total, saved }));
  tx = (await txSince(n0)).filter(t => /^TX Preset change \d+:/.test(t));
  check('scan switches through the presets over Bluetooth and ends on the origin', tx.length === saved && /^TX Preset change (\d+):/.exec(tx[tx.length - 1])[1] === String(origin), tx.length + ' switches: ' + tx.map(t => /change (\d+)/.exec(t)[1]).join(','));
  check('scan returns to the origin preset', (await js('state.selectedPreset')) === origin && (await js('document.querySelector(".preset-title .name").textContent')) === 'Big Lead 5');
  check('scan leaves no unsaved edits', await js('!state.presetDirty && document.getElementById("dirtyMark").hidden'));
  check('result says when the scan ran', new RegExp('^Scanned: \\d{1,2}:\\d{2}.*, ' + saved + ' presets$').test(await js('document.querySelector(\'[data-fk="usage-date"]\')?.textContent || ""')), await js('document.querySelector(\'[data-fk="usage-date"]\')?.textContent'));
  check('result lists the presets that use the current capture slot', (await js('document.querySelector(\'[data-fk="usage-feeds"]\')?.textContent')) === 'Slot 9 feeds: 5 Big Lead 5, 12 JP2C Lead 2, 20 Octave Down Riff 2', await js('document.querySelector(\'[data-fk="usage-feeds"]\')?.textContent'));
  // computed from the scan itself: the delete check earlier in the run empties preset 24, which frees its slot
  const expectedFree = 'Free capture slots: ' + Array.from({ length: 25 }, (_, i) => i + 1).filter(n => !(usage.captures[n] || []).length).join(', ');
  check('result lists the free capture slots', (await js('document.querySelector(\'[data-fk="usage-free"]\')?.textContent')) === expectedFree && expectedFree.includes('14'), await js('document.querySelector(\'[data-fk="usage-free"]\')?.textContent') + ' vs ' + expectedFree);
  check('result lists the free cab slots', (await js('document.querySelector(\'[data-fk="usage-free-cab"]\')?.textContent')) === 'Free cab slots: 5', await js('document.querySelector(\'[data-fk="usage-free-cab"]\')?.textContent'));
  check('presets playing a library capture (position 6) are listed apart', JSON.stringify(usage.library) === '[9,19]' && (await js('document.querySelector(\'[data-fk="usage-library"]\')?.textContent')) === 'Captures from the library: 9 Fuzz Wall, 19 Fuzz Wall 2', JSON.stringify(usage.library));
  check('presets playing a library cab (slot 6) are listed apart', JSON.stringify(usage.cabLibrary) === '[7,17]' && !Object.values(usage.cabs).flat().includes(7), JSON.stringify(usage.cabLibrary));
  check('library presets are not counted under any slot', !Object.values(usage.captures).flat().some(n => n === 9 || n === 19) && !usage.captures[26]);
  await shot('10b-usage-result');
  await key('Escape');
  check('capture slot buttons show how many presets use them, with the presets in the tooltip', (await js('document.querySelector(\'[data-fk="capslot-9"] .uses\')?.textContent')) === '3' && /^Used by 3 presets: 5 Big Lead 5, 12 JP2C Lead 2, 20 Octave Down Riff 2$/.test(await js('document.querySelector(\'[data-fk="capslot-9"] .uses\').title')), await js('document.querySelector(\'[data-fk="capslot-9"] .uses\')?.title'));
  check('unused capture slots are marked free', await js('document.querySelector(\'[data-fk="capslot-17"] .uses.free\')?.textContent === "free" && !document.querySelector(\'[data-fk="capslot-5"] .uses:not(.free)\')'));
  await key('5'); await frame();
  check('IR slot buttons show counts too', await js('/^\\d+$/.test(document.querySelector(\'[data-fk="irslot-1"] .uses\')?.textContent || "") && document.querySelector(\'[data-fk="irslot-5"] .uses\')?.textContent === "free"'), await js('[1,2,3,4,5].map(i => document.querySelector(`[data-fk="irslot-${i}"] .uses`)?.textContent).join(",")'));
  await key('4'); await frame();
  await click('[data-fk="lib-capture"]'); await waitFor('document.querySelectorAll(".pop .pop-item").length > 0');
  await type('king'); await key('Return'); await waitFor('!!document.querySelector(\'.modal [data-fk="pickslot-9"]\')');
  check('the slot chooser shows the usage counts', (await js('document.querySelector(\'.modal [data-fk="pickslot-9"] .uses\')?.textContent')) === '3' && await js('document.querySelector(\'.modal [data-fk="pickslot-20"] .uses\')?.textContent === "free"'));
  await shot('10c-usage-chooser');
  await key('Escape');
  await checkSoon('cancelling the chooser loads nothing', '!document.querySelector(".modal") && !state.presetDirty');
  // The same after a scan that stopped early: no slot is called free, in the chooser or in an assistant's question.
  await js('__ui.usage = { ...__ui.usage, complete: false }; render()'); await frame();
  const badges = await js('document.querySelectorAll(".uses").length');
  await click('[data-fk="lib-capture"]'); await waitFor('document.querySelectorAll(".pop .pop-item").length > 0');
  await type('king'); await key('Return'); await waitFor('!!document.querySelector(\'.modal [data-fk="pickslot-9"]\')');
  const chooser = await js('[document.querySelectorAll(".modal .uses").length, document.querySelector(".modal").textContent]');
  await key('Escape'); await waitFor('!document.querySelector(".modal")');
  const loading = js(`__agent.run('load_capture_into_slot', { name: state.library.factory[0].name, source: 'factory', slot: 9 }, 'Test')`); await waitFor('!!document.querySelector(".modal .btn.primary")');
  const overwrite = await js('document.querySelector(".modal").textContent'); await key('Escape'); await loading;
  check('after a partial scan no slot is called used or free, also not before one is overwritten', badges === 0 && chooser[0] === 0 && /isn’t known: the last scan stopped early/.test(chooser[1]) && /Which presets use it is not known\./.test(overwrite), JSON.stringify([badges, chooser[0], chooser[1].slice(0, 260), overwrite]));
  await js('__ui.usage = { ...__ui.usage, complete: true }; render()'); await frame();
  // a preset that plays a capture straight from the library
  await click('.preset-row[data-n="9"]');
  await checkSoon('library capture: the node says "From the library", not a slot', async () => (await js('document.querySelector("[data-stage=capture] .sub").textContent')) === 'From the library: Fuzz Face Si', () => js('document.querySelector("[data-stage=capture] .sub").textContent'));
  check('library capture: the inspector says so and no slot is lit', /^From the library: Fuzz Face Si\./.test(await js('document.querySelector(\'[data-fk="cap-from-lib"]\')?.textContent || ""')) && await js('!document.querySelector(".inspector .slot.on")'));
  await settle();
  await click('.preset-row[data-n="7"]');
  await checkSoon('library cab: the node says "From the library"', async () => (await js('document.querySelector("[data-stage=cab] .sub").textContent')) === 'From the library: 112 Jensen', () => js('document.querySelector("[data-stage=cab] .sub").textContent'));
  await settle();
  await click(`.preset-row[data-n="${origin}"]`); await waitFor(async () => (await js('state.selectedPreset')) === origin); await settle();

  // ---------------------------------------------------------------- session recording
  await click('#recBtn'); await frame();
  check('Record arms the recorder', await js('__rec.on && document.getElementById("recBtn").classList.contains("on")'));
  await dblclick('[data-fk="amp-bass"] svg');
  await checkSoon('TX packets are recorded with their label', () => js('__rec.events.some(e => e.dir === "tx" && /Amp bass/.test(e.label) && /^[0-9A-F]{2}( [0-9A-F]{2})+$/.test(e.hex))'), JSON.stringify(await js('__rec.events.slice(-2)')));
  await js('handleTypedMessage(buildFrame([0x20, 0x01], MSG.SetPresetSlotsResponse))'); // a reply from the pedal
  await click('#recBtn');
  // the file arrives through a download; wait until it is complete JSON
  const recFile = await waitFor(async () => fs.readdirSync(OUT).find(f => { if (!/^nano-session-.*\.json$/.test(f)) return false; try { JSON.parse(fs.readFileSync(path.join(OUT, f), 'utf8')); return true; } catch { return false; } }));
  const recData = recFile ? JSON.parse(fs.readFileSync(path.join(OUT, recFile), 'utf8')) : null;
  check('stopping saves a JSON session file', !!recData && Array.isArray(recData.events) && recData.events.length >= 1 && Array.isArray(recData.log), String(recFile));
  check('recorder is off again', await js('!__rec.on && document.getElementById("recBtn").textContent === "Record"'));

  // ---------------------------------------------------------------- state dump read-back
  // A pedal state dump with gate reduction 70% in field 53 (fixed32 (70+108)/255) and the gate enabled.
  await js('state.stateBytes = Array.from(bytesFromHex("08 01 18 7F 20 7F 28 7F 30 7F 38 7F 40 36 48 03 AD 03 B3 B2 32 3F")); parseBufferedCurrentState()');
  await frame();
  check('gate reduction is read from the state dump (field 53)', (await js('state.gate.params[0].value')) === 70, String(await js('state.gate.params[0].value')));
  check('gate on is read from the state dump (field 54 absent)', await js('state.gate.on === true'));
  // A gate amount outside the 0–100 % this editor knows (device values 108–208). The official app writes such values
  // (docs/TRACE-2026-10-09.md §2.12: 53–82), so the last preset's percentage must not stay on screen or be reported.
  // raw null leaves field 53 out, as protobuf does for 0; field 56 (tempo) after it shows the dump is whole.
  const gateDump = async (raw, { later = true } = {}) => {
    await js(`(() => {
      const raw = ${JSON.stringify(raw)};
      state.stateBytes = [0x08, 1, 0x18, 0x7F, 0x48, 3, ...(raw === null ? [] : [0xAD, 0x03, ...float32LE(raw / 255)]), ...(${later} ? [0xC5, 0x03, ...float32LE(120)] : [])];
      parseBufferedCurrentState();
    })()`);
    await frame();
  };
  const gateSeen = () => js(`({ percent: NanoLive.gate?.percent, raw: NanoLive.gate?.raw, knob: document.querySelector('[data-fk="gate-red"] .val').textContent,
    note: (document.querySelector('[data-fk="gate-unknown"]') || {}).textContent || '', chain: document.querySelector('[data-fk="node-gate"]').textContent,
    fits: (s => s.scrollWidth <= s.clientWidth)(document.querySelector('[data-fk="node-gate"] .sub')) })`);
  const selectedBeforeGate = await js('__ui.selected');
  await js('__ui.selected = "gate"; render()'); await frame();
  await gateDump(178);
  let g = await gateSeen();
  check('gate 178 on the pedal is 70 %', g.percent === 70 && g.raw === 178 && g.knob === '70%' && g.note === '' && /Reduction 70%/.test(g.chain), JSON.stringify(g));
  await gateDump(82);
  g = await gateSeen();
  check('a gate value below the known range replaces the last preset’s percentage and keeps the device value', g.percent === null && g.raw === 82, JSON.stringify(g));
  check('… and is shown as outside the known range, not as a percentage', g.knob === 'raw 82' && /outside/.test(g.note) && /82/.test(g.note) && /Reduction \?/.test(g.chain) && g.fits && !/%/.test(g.knob), JSON.stringify(g));
  await shot('08b-gate-unknown');
  await gateDump(230);
  g = await gateSeen();
  check('a gate value above the known range does the same', g.percent === null && g.raw === 230 && g.knob === 'raw 230', JSON.stringify(g));
  await gateDump(178); await gateDump(null);
  g = await gateSeen();
  check('a left-out gate field is device value 0, not the last preset’s percentage', g.percent === null && g.raw === 0, JSON.stringify(g));
  await gateDump(178); await gateDump(null, { later: false });
  g = await gateSeen();
  check('a dump that ends before the gate field leaves the amount unknown', g.percent === null && g.raw === null && /did not report/.test(g.note), JSON.stringify(g));
  await gateDump(108);
  g = await gateSeen();
  check('the ends of the known range are percentages: 108 is 0 %', g.percent === 0 && g.raw === 108 && g.knob === '0%' && g.note === '', JSON.stringify(g));
  await gateDump(208);
  g = await gateSeen();
  check('… and 208 is 100 %', g.percent === 100 && g.raw === 208 && g.knob === '100%', JSON.stringify(g));
  await gateDump(178); await rxLiveParameter(0x0B, 82); await frame();
  g = await gateSeen();
  check('a gate knob report outside the known range is kept as it is, not shown as 0 %', g.percent === null && g.raw === 82 && g.knob === 'raw 82', JSON.stringify(g));
  await rxLiveParameter(0x0B, 158); await frame();
  g = await gateSeen();
  check('… and a report inside it is a percentage again', g.percent === 50 && g.raw === 158 && g.knob === '50%' && g.note === '', JSON.stringify(g));
  // The knob rests at an end while the amount is unknown: opening and leaving its field must send nothing, and picking
  // that very end must still send.
  if (!(await js('state.gate.on'))) { await js('state.gate.on = true; render()'); await frame(); }
  await gateDump(82);
  n0 = await mark();
  await click('[data-fk="gate-red"] .val');
  check('the value field opens empty for an unknown gate amount', (await js('document.querySelector("[data-fk=gate-red] input").value')) === '');
  await js('document.querySelector("[data-fk=gate-red] input").blur()'); await settle(); await frame();
  g = await gateSeen();
  check('leaving it sends nothing and keeps the device value', (await txSince(n0)).length === 0 && g.raw === 82, JSON.stringify([await txSince(n0), g]));
  n0 = await mark();
  await click('[data-fk="gate-red"] .val');
  await type('0'); await key('Return');
  tx = await txWait(n0);
  g = await gateSeen();
  check('typing 0 % sends one write and the amount is known', tx.length === 1 && /^TX Gate reduction 0%/.test(tx[0]) && g.percent === 0 && g.knob === '0%' && g.note === '', JSON.stringify([tx, g]));
  // A field nobody typed into sends nothing, whatever the pedal reports while it is open.
  const gateWrites = async (n) => (await txSince(n)).filter(t => /^TX Gate reduction/.test(t));
  const gateInput = 'document.querySelector("[data-fk=gate-red] input")';
  for (const how of ['leaving it', 'Return']) {
    await gateDump(178);
    n0 = await mark();
    await click('[data-fk="gate-red"] .val');
    const opened = await js(gateInput + '.value');
    await rxLiveParameter(0x0B, 82);
    if (how === 'Return') await key('Return'); else await js(gateInput + '.blur()');
    await settle(); await frame();
    g = await gateSeen();
    check('the value field opened at 70 %, then the pedal reports 82: ' + how + ' sends nothing and 82 stays', opened === '70' && (await gateWrites(n0)).length === 0 && g.raw === 82 && g.percent === null, JSON.stringify([opened, await gateWrites(n0), g]));
  }
  await gateDump(178);
  n0 = await mark();
  await click('[data-fk="gate-red"] .val');
  await rxLiveParameter(0x0B, 158);
  await type('70'); await key('Return');
  tx = await txWait(n0);
  check('typing the old value after the pedal reported another one does send it', tx.length === 1 && /^TX Gate reduction 70%/.test(tx[0]), JSON.stringify(tx));
  // A knob settles 160 ms after the last step; by then the pedal may have reported something newer.
  const wheelGate = (then) => js(`(() => {
    const before = NanoLive.gate.percent;
    document.querySelector('[data-fk="gate-red"] svg').dispatchEvent(new WheelEvent('wheel', { deltaY: -1, bubbles: true, cancelable: true }));
    ${then}
    return before;
  })()`);
  const deviceReport = (raw) => `window.onC305({ target: { value: { buffer: buildFrame([0x08, 0x01, 0x18, 0x0B, 0x20, ...encodeVarint(${raw}), 0x30, 0x01], 26).buffer } } });`;
  await gateDump(178);
  n0 = await mark();
  await wheelGate(deviceReport(82));
  await sleep(300); await settle(); await frame();
  g = await gateSeen();
  check('a knob that settles after a newer report does not put its own value back', (await gateWrites(n0)).length === 1 && g.raw === 82 && g.percent === null, JSON.stringify([await gateWrites(n0), g]));
  // Another preset loads while an edit is under way: the edit must not reach it.
  const homePreset = await js('state.selectedPreset');
  const awayPreset = homePreset === 5 ? 6 : 5;
  const devicePreset = (n) => `window.onC305({ target: { value: { buffer: buildFrame([0x08, 0x01, 0x20, ${n - 1}, 0x28, state.presetSlots.a1, 0x30, state.presetSlots.b1, 0x38, state.presetSlots.a2, 0x40, state.presetSlots.b2], MSG.SetPresetSlotsRequest).buffer } } });`;
  const loaded = () => waitFor(() => js('!state.protocol.presetLoad && !state.presetLoadTimer && state.stateMode === "idle"'));
  await gateDump(178);
  await wheelGate(devicePreset(awayPreset) + ' NanoLive.gate.setRaw(120);');
  await sleep(300);
  check('a knob that settles after the pedal changed presets leaves the new preset’s amount alone', (await js('[state.selectedPreset, NanoLive.gate.raw].join()')) === awayPreset + ',120', await js('[state.selectedPreset, NanoLive.gate.raw].join()'));
  await loaded(); await js(devicePreset(homePreset)); await loaded(); await settle();
  await gateDump(178); await js('render()'); await frame();
  await js(`state.selectedPreset = ${homePreset}; render()`); await frame();
  n0 = await mark();
  await click('[data-fk="gate-red"] .val');
  await type('33');
  await js(devicePreset(awayPreset));
  await key('Return');
  await loaded(); await settle(); await frame();
  check('a typed value is dropped when the pedal changed presets before Return', (await gateWrites(n0)).length === 0 && (await js('state.gate.params[0].value')) !== 33, JSON.stringify(await gateWrites(n0)));
  await js(devicePreset(homePreset)); await loaded(); await settle();
  await gateDump(178); await js(`state.selectedPreset = ${homePreset}; render()`); await frame();
  n0 = await mark();
  await js('__demo.hooks.writeDelay = 120');
  await wheelGate(`state.gate.on = true; setGateReduction(72); setGateReduction(73); void writeC304('Tempo screen close', buildFrame([0x18, 0x00], 145), 'tempo23-close'); ${devicePreset(awayPreset)}`);
  await loaded(); await settle(); await js('__demo.hooks.writeDelay = 0');
  tx = await gateWrites(n0);
  check('a knob write still waiting to be sent is dropped when the pedal changes presets', tx.length === 1 && !/73%/.test(tx[0]), JSON.stringify(tx));
  check('… but not the command that closes the pedal’s tempo screen', (await txSince(n0)).some(t => /^TX Tempo screen close/.test(t)), JSON.stringify(await txSince(n0)));
  await js(devicePreset(homePreset)); await loaded(); await settle();
  // Refresh reads the same preset again: that is no change, so an edit still waiting goes out and the knob stays usable.
  await js(`state.selectedPreset = ${homePreset}; state.protocol.metadataLoaded = true; render()`); await frame(); await gateDump(178);
  n0 = await mark();
  await js('__demo.hooks.writeDelay = 300; state.gate.on = true; void setGateReduction(72); void setGateReduction(73); void refreshLists(); 0');
  const drawnInRefresh = await js('NanoLive.presetSettled()');
  await loaded(); await js('__demo.hooks.writeDelay = 0'); await settle();
  tx = await gateWrites(n0);
  check('Refresh on the same preset keeps a knob write that is still waiting', tx.length === 2 && /73%/.test(tx[1]), JSON.stringify(tx));
  await gateDump(178);
  n0 = await mark();
  await js('void refreshLists(); 0'); await js('render()'); await frame();
  await wheelGate(''); await sleep(250); await loaded(); await settle();
  tx = await gateWrites(n0);
  check('… and a knob turned during the refresh still works', drawnInRefresh === true && tx.length === 1 && /71%/.test(tx[0]), JSON.stringify([drawnInRefresh, tx]));
  // A refresh that finds the pedal on another preset is a change: what waits was made for the last one.
  await gateDump(178);
  n0 = await mark();
  await js(`(() => {
    __demo.hooks.writeDelay = 400;
    void setGateReduction(72); void setGateReduction(73); void refreshLists();
    state.stateBytes = [0x08, 1, 0x18, 0x7F, 0x48, 3, 0x68, ${awayPreset - 1}, 0xAD, 0x03, ...float32LE(158 / 255), 0xC5, 0x03, ...float32LE(120)];
    parseBufferedCurrentState();
  })()`);
  await loaded(); await js('__demo.hooks.writeDelay = 0'); await settle();
  tx = await gateWrites(n0);
  check('… but when the refresh finds another preset, the waiting write is dropped', tx.length === 1 && /72%/.test(tx[0]), JSON.stringify(tx));
  await js(devicePreset(homePreset)); await loaded(); await settle();
  // Between the change and the pedal's state the knob still shows the last preset's 70 %: nothing may start from it.
  const gateState = (n, raw) => `state.stateBytes = [0x08, 1, 0x18, 0x7F, 0x48, 3, 0x68, ${n - 1}, 0xAD, 0x03, ...float32LE(${raw} / 255), 0xC5, 0x03, ...float32LE(120)]; parseBufferedCurrentState();`;
  const asked = () => waitFor(() => js('state.protocol.presetLoad && !state.presetLoadTimer && gattWriteQueue.length === 0 && !gattWritePumpRunning'));
  const GATE_SVG = 'document.querySelector(\'[data-fk="gate-red"] svg\')';
  await js(`state.selectedPreset = ${homePreset}; render()`); await frame(); await gateDump(178);
  await js('__demo.hooks.dropStateReads = true');
  await js(devicePreset(awayPreset)); await js('render()'); await frame(); await asked();
  n0 = await mark();
  await wheelGate('');
  await js(`document.querySelector('[data-fk="gate-red"]').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true }))`);
  await sleep(300); await settle(); await frame();
  check('a knob redrawn before the new preset was read sends nothing (wheel, arrow key)', (await gateWrites(n0)).length === 0 && (await js('NanoLive.presetSettled()')) === false, JSON.stringify(await gateWrites(n0)));
  // A drag begun before the read goes on after it: it began at the last preset's value.
  n0 = await mark();
  await js(`(() => {
    const at = (type, y) => new PointerEvent(type, { clientX: 5, clientY: y, button: 0, bubbles: true, cancelable: true });
    ${GATE_SVG}.dispatchEvent(at('pointerdown', 300));
    ${gateState(awayPreset, 128)}
    window.dispatchEvent(at('pointermove', 290));
    window.dispatchEvent(at('pointerup', 290));
  })()`);
  await settle(); await frame();
  check('… nor does a drag that began before the read', (await gateWrites(n0)).length === 0 && (await js('NanoLive.gate.raw')) === 128, JSON.stringify([await gateWrites(n0), await js('NanoLive.gate.raw')]));
  n0 = await mark();
  await wheelGate(''); await sleep(300); await settle();
  tx = await gateWrites(n0);
  check('… and once it was read, the knob starts from the new preset’s 20 %', tx.length === 1 && /21%/.test(tx[0]), JSON.stringify(tx));
  await js('__demo.hooks.dropStateReads = false');
  await js(devicePreset(homePreset)); await loaded(); await settle();
  await js(`state.selectedPreset = ${homePreset}; clearLocalEdit(); render()`); await frame();
  // The same for every other way to change or save the sound. `busyLink` keeps one harmless write under way, so what
  // follows waits in the queue; then the pedal changes presets.
  const busyLink = "__demo.hooks.writeDelay = 250; void writeC304('Tempo screen close', buildFrame([0x18, 0x00], 145));";
  const home = async () => {
    await js('__demo.hooks.dropStateReads = false; __demo.hooks.writeDelay = 0'); await loaded(); await settle();
    await js(devicePreset(homePreset)); await loaded(); await settle();
    await js(`selectPreset(${homePreset}).then(() => __demo.load(${homePreset}))`); await loaded(); await settle();
    await js('state.presetDirty = false; clearLocalEdit(); render()'); await frame();
  };
  const soundWrites = async (n) => (await txSince(n)).filter(t => /model select| (ON|OFF):|capture change|slot select|bypass|^TX (Gate|Amp|save preset|Save expression)/i.test(t));
  const spareModel = await js(`state.blocks.post3.models.find(m => m.id && m.name !== state.blocks.post3.model).name`);
  for (const [what, run] of [
    ['an effect model', `void setFXModel('post3', ${JSON.stringify(spareModel)})`],
    ['a capture slot', 'void setCapture(3)'],
    ['a cab slot', 'void selectCabIRSlot(2)'],
    ['an effect switch', "void setFXBlockEnabled('post3', false)"],
    ['a save', 'void savePreset()'],
  ]) {
    await home();
    n0 = await mark();
    await js(`(async () => { ${busyLink} ${run}; await new Promise(r => setTimeout(r, 60)); ${devicePreset(awayPreset)} })()`);
    await loaded(); await js('__demo.hooks.writeDelay = 0'); await settle();
    check(what + ' still waiting to be sent is dropped when the pedal changes presets', (await soundWrites(n0)).length === 0, JSON.stringify(await soundWrites(n0)));
  }
  await home();
  n0 = await mark();
  await js(`(() => { ${busyLink} __agentUIToggle(); })()`.replace('__agentUIToggle()', "__nanoAgentUI.setStageOn('gate', !state.gate.on); __nanoAgentUI.setStageOn('post3', !state.blocks.post3.on)"));
  await js(devicePreset(awayPreset)); await js(devicePreset(homePreset));   // away and back before the second switch's turn
  await loaded(); await js('__demo.hooks.writeDelay = 0'); await settle();
  check('a bypass click is dropped when the pedal went away and came back to the same preset', (await soundWrites(n0)).length === 0, JSON.stringify(await soundWrites(n0)));
  await home();
  await js('__demo.hooks.dropStateReads = true'); await js(devicePreset(awayPreset)); await asked();
  const before = await js('JSON.stringify([state.gate.on, state.blocks.post3.model, state.capture.selectedSlot])');
  n0 = await mark();
  await js(`__ui.selected = 'gate'; document.querySelector('[data-stage=gate] .stomp').click(); __nanoAgentUI.chooseModel('post3', ${JSON.stringify(spareModel)}); void __nanoAgentUI.pickCaptureSlot(3); void setGateReduction(11); void savePreset()`);
  await sleep(300); await settle();
  check('until the new preset was read, no switch, pick, knob write or save goes out, and nothing on screen changes', (await soundWrites(n0)).length === 0 && (await js('JSON.stringify([state.gate.on, state.blocks.post3.model, state.capture.selectedSlot])')) === before, JSON.stringify([await soundWrites(n0), before]));
  await home();
  // Save and Save as are for the sound they were asked for.
  n0 = await mark();
  await js(`(async () => { ${busyLink} void __nanoAgentUI.doSave(); await new Promise(r => setTimeout(r, 60)); ${devicePreset(awayPreset)} })()`);
  await checkSoon('Save says so when the pedal changed presets before it went out', async () => /went to another preset, so preset \d+ was not saved/.test(await toastText()), toastText);
  check('… and nothing was saved', !(await soundWrites(n0)).some(t => /save preset/.test(t)), JSON.stringify(await soundWrites(n0)));
  await home();
  n0 = await mark();
  await js(`window.__savedAs = __nanoAgentUI.doSaveAs(40, { name: 'Race Copy' }); 0`);
  await waitFor(() => js('!!document.querySelector(".modal-bg .btn.primary")'));
  await js(devicePreset(awayPreset)); await loaded(); await settle();
  await js('document.querySelector(".modal-bg .btn.primary").click()');
  const savedAs = await js('window.__savedAs');
  check('Save as is refused when the pedal changed presets while its dialog was open', !!savedAs.error && /went to another preset/.test(savedAs.error) && !(await soundWrites(n0)).some(t => /save preset/.test(t)), JSON.stringify([savedAs, await soundWrites(n0)]));
  await home();
  // The expression assignments are written as a whole set: never the last preset's.
  n0 = await mark();
  await js(`(() => { const was = state.exp.preset, loadedBefore = state.exp.loaded; state.exp.loaded = true; state.exp.preset = ${awayPreset}; __exp.commit(); state.exp.preset = was; state.exp.loaded = loadedBefore; })()`);
  await settle();
  check('the last preset’s expression assignments are not written to this one', !(await soundWrites(n0)).some(t => /Save expression/.test(t)), JSON.stringify(await soundWrites(n0)));
  // Refresh reads the same preset again: a model choice and a save that still wait go out.
  for (const [what, run, sent] of [
    ['an effect model', `void setFXModel('post3', ${JSON.stringify(spareModel)})`, /model select/],
    ['a save', 'void savePreset()', /save preset/],
  ]) {
    await home();
    n0 = await mark();
    await js(`(async () => { state.protocol.metadataLoaded = true; ${busyLink} ${run}; await new Promise(r => setTimeout(r, 60)); void refreshLists(); })()`);
    await loaded(); await js('__demo.hooks.writeDelay = 0'); await settle();
    check(what + ' still waiting to be sent is kept by Refresh on the same preset', (await soundWrites(n0)).filter(t => sent.test(t)).length === 1, JSON.stringify(await soundWrites(n0)));
  }
  // What was asked for a preset stops when the pedal goes to another one while a question is open: also when that one has
  // been read completely and has edits of its own, and when the pedal comes back (the edits are gone then).
  const actionWrites = async (n) => (await txSince(n)).filter(t => /^TX (save preset|Preset change \d|Assign preset|Move preset)/.test(t));
  const dirtyHome = async () => { await home(); await js('state.presetDirty = true; render()'); await frame(); };
  const moves = [['has loaded another preset', devicePreset(awayPreset), ''], ['went away and came back', devicePreset(awayPreset), devicePreset(homePreset)]];
  const primary = 'document.querySelector(".modal-bg .btn.primary").click()';
  for (const [how, go, back] of moves) for (const [what, run, click, told] of [
    ['Save and switch', 'void __nanoAgentUI.goToPreset(12)', primary, /preset 12 was not loaded/],
    ['Don’t save and switch', 'void __nanoAgentUI.goToPreset(12)', '[...document.querySelectorAll(".modal-bg .btn")].find(b => /Don/.test(b.textContent)).click()', /preset 12 was not loaded/],
    ['Save and assign', 'void __assignFootswitch(FOOT, 11)'.replace('FOOT', '__nanoAgentUI.FOOTSWITCHES[0].key'), primary, /preset 12 was not assigned/],
    ['Save and reorder', 'void __movePresetOrder(20, 21)', primary, /presets were not reordered/],
  ]) {
    await dirtyHome();
    n0 = await mark();
    await js(run); await waitFor('!!document.querySelector(".modal-bg .btn.primary")');
    await js(go); await loaded(); if (back) { await js(back); await loaded(); }
    await settle(); await js('state.presetDirty = true');
    await js(click); await settle({ quiet: 600 });
    const toldText = await toastText();
    check(what + ' stops when the pedal ' + how + ' while the question is open', (await actionWrites(n0)).length === 0 && told.test(toldText) && /went to another preset/.test(toldText), JSON.stringify([await actionWrites(n0), toldText]));
  }
  for (const [how, go, back] of moves) {
    await dirtyHome();
    n0 = await mark();
    await js(`__demo.hooks.stopDelay = 900; __nanoAgentUI.irAudition.active = { name: 'Test IR', kind: 'user' }; void __nanoAgentUI.doSave(); 0`);
    await js(go); await loaded(); if (back) { await js(back); await loaded(); }
    await js('state.presetDirty = true');
    await waitFor('!__nanoAgentUI.irAudition.active && !__nanoAgentUI.irAudition.busy'); await settle({ quiet: 600 });
    await js('__demo.hooks.stopDelay = 0');
    check('Save stops when the pedal ' + how + ' while a preview is being stopped', (await actionWrites(n0)).length === 0 && /went to another preset, so preset \d+ was not saved/.test(await toastText()), JSON.stringify([await actionWrites(n0), await toastText()]));
  }
  await dirtyHome();
  n0 = await mark();
  await js(`(() => { const was = window.storeCabMic; window.storeCabMic = async () => { window.storeCabMic = was; ${devicePreset(awayPreset)} await waitUntil(() => !state.protocol.presetLoad && NanoLive.presetSettled(), 5000); return null; }; void __nanoAgentUI.doSave(); })()`);
  await checkSoon('Save stops when the pedal goes to another preset while the mic is stored first', async () => /was not saved/.test(await toastText()), toastText);
  check('… and nothing was saved', (await actionWrites(n0)).length === 0, JSON.stringify(await actionWrites(n0)));
  await dirtyHome();
  n0 = await mark();
  await js('__demo.hooks.writeDelay = 300; void __nanoAgentUI.doSave(); 0');
  await waitFor(async () => (await actionWrites(n0)).length === 1);
  await js(devicePreset(awayPreset));
  await checkSoon('a save that had gone out before the pedal changed presets is not called "not saved" but not confirmed', async () => /could not confirm the save of preset \d+/.test(await toastText()), toastText);
  await js('__demo.hooks.writeDelay = 0');
  // A preset's state that never comes: the user is told what to do, and it works.
  await home();
  await js('__demo.hooks.dropStateReads = true; NanoLive.hooks.readLateMs = 400');
  await js(devicePreset(awayPreset));
  await checkSoon('a preset that is never read: the user is told to press Refresh', async () => /Press Refresh/.test(await toastText()), toastText);
  await js('document.getElementById("toast").textContent = ""'); await js('document.querySelector("#saveBtn").click()'); await frame();
  check('… also when they try to save', /Press Refresh/.test(await toastText()), await toastText());
  await js('__demo.hooks.dropStateReads = false; NanoLive.hooks.readLateMs = 7000; void refreshLists(); 0'); await loaded(); await settle();
  check('… and Refresh reads it', await js('NanoLive.presetSettled()'));
  // "Save and …" goes on only when this save was confirmed: a switch or an assignment would drop the live sound.
  await js('window.__wait = window.waitForPresetState; 0');
  for (const [how, arrange, why] of [
    ['could not be sent', '__demo.hooks.refuseWrite = "save preset"', /Bluetooth write failed/],
    ['was not confirmed in time', 'window.waitForPresetState = async () => false; 0', /did not answer the check/],
    ['was refused because one is already running', 'state.saveBusy = true', /already running/],
  ]) for (const [what, run, told] of [
    ['switch', 'void __nanoAgentUI.goToPreset(12)', /Preset 12 was not loaded/],
    ['assign', 'void __assignFootswitch(__nanoAgentUI.FOOTSWITCHES[0].key, 11)', /Preset 12 was not assigned/],
    ['reorder', 'void __movePresetOrder(20, 21)', /presets were not reordered/],
  ]) {
    await dirtyHome();
    n0 = await mark();
    await js(run); await waitFor('!!document.querySelector(".modal-bg .btn.primary")');
    await js(arrange);
    await js(primary); await settle({ quiet: 600 });
    const toldText = await toastText(), kept = await js(`state.connected && state.selectedPreset === ${homePreset}${/confirmed/.test(how) ? '' : ' && state.presetDirty'}`);   // (unconfirmed: the demo pedal did take it)
    check('Save and ' + what + ' stops when the save ' + how + ': the live sound stays and the user is told', (await actionWrites(n0)).every(t => /^TX save preset/.test(t)) && kept === true && why.test(toldText) && told.test(toldText) && /edits are still there/.test(toldText), JSON.stringify([await actionWrites(n0), kept, toldText]));
    await js('__demo.hooks.refuseWrite = ""; state.saveBusy = false; window.waitForPresetState = window.__wait; 0');
  }
  await dirtyHome();
  n0 = await mark();
  await js('void __nanoAgentUI.goToPreset(12)'); await waitFor('!!document.querySelector(".modal-bg .btn.primary")'); await js(primary);
  await checkSoon('… and goes on when it was confirmed', async () => { const t = await actionWrites(n0); return t.length === 2 && /^TX save preset/.test(t[0]) && /^TX Preset change 12/.test(t[1]); }, async () => JSON.stringify(await actionWrites(n0)));
  // The edits on screen are on the pedal before it saves. The second switch waits for the read-back of the first.
  const order = async (n) => (await txSince(n)).map(t => /^TX Post FX 3 (ON|OFF)/.test(t) ? 'fx' : /^TX Gate (ON|OFF)/.test(t) ? 'gate' : /^TX save preset/.test(t) ? 'save' : /^TX Preset change/.test(t) ? 'switch' : '').filter(Boolean).join();
  for (const [what, run, want] of [['Save', 'void __nanoAgentUI.doSave()', 'fx,gate,save'], ['Save as', '', 'fx,gate,save,switch']]) {
    await home();
    if (!run) { await js(`void __nanoAgentUI.doSaveAs(40, { name: 'Order Copy' }); 0`); await waitFor('!!document.querySelector(".modal-bg .btn.primary")'); }
    n0 = await mark();
    await js(`(() => { window.__held = []; __ui.demo = false; window.waitForPresetState = () => new Promise(r => window.__held.push(r)); __nanoAgentUI.setStageOn('post3', !state.blocks.post3.on); })()`);
    await waitFor('window.__held.length === 1');
    await js(`void __nanoAgentUI.setStageOn('gate', !state.gate.on); 0`);
    await js(run || primary); await settle({ quiet: 500 });
    const held = await order(n0);
    await js('window.waitForPresetState = async () => true; window.__held.forEach(r => r(true))');
    await waitFor(async () => /save/.test(await order(n0))); await settle();
    check(what + ' waits for a switch that is on screen but still waiting for the one before it', held === 'fx' && (await order(n0)) === want, JSON.stringify([held, await order(n0)]));
    await js('__ui.demo = true; window.waitForPresetState = window.__wait; 0');
  }
  for (const [what, run] of [['Save', 'void __nanoAgentUI.doSave()'], ['Save as', '']]) {
    await dirtyHome();
    if (!run) { await js(`void __nanoAgentUI.doSaveAs(40, { name: 'Order Copy' }); 0`); await waitFor('!!document.querySelector(".modal-bg .btn.primary")'); }
    n0 = await mark();
    await js(`__demo.hooks.refuseWrite = 'Gate reduction'; __demo.hooks.writeDelay = 200; void writeC304('Tempo screen close', buildFrame([0x18, 0x00], 145)); void setGateReduction(33); ${run || primary}`);
    await settle({ quiet: 600 });
    check(what + ' does not save when an edit on screen did not reach the pedal, and says so', (await actionWrites(n0)).length === 0 && /edit did not reach the pedal, so nothing was saved/.test(await toastText()), JSON.stringify([await actionWrites(n0), await toastText()]));
    await js('__demo.hooks.refuseWrite = ""; __demo.hooks.writeDelay = 0');
  }
  n0 = await mark();
  await js('void __nanoAgentUI.doSave(); 0');
  await checkSoon('… and the next Save works', async () => /^TX save preset/.test((await actionWrites(n0))[0] || ''), async () => JSON.stringify([await actionWrites(n0), await toastText()]));
  await settle();
  // Every kind of edit, at every point while a save waits: it is either sent before the save, or what follows the save (which
  // would drop it) does not happen. And it is never lost. `tx`: the edit's own write in the log.
  const LATE_KINDS = [
    ['an amp knob', `setAmpKnob('gain', 99)`, '^Amp gain'],
    ['the capture volume', `setCaptureVolumeDb(-7)`, '^Capture volume'],
    ['the gate amount', `setGateReduction(44)`, '^Gate reduction'],
    ['a capture slot', `__nanoAgentUI.pickCaptureSlot(state.capture.selectedSlot === 3 ? 4 : 3)`, 'capture change'],
    ['a cab slot', `__nanoAgentUI.pickCabSlot(state.cabIR.selectedSlot === 3 ? 4 : 3)`, 'slot select'],
    ['an effect switch', `__nanoAgentUI.setStageOn('post3', !state.blocks.post3.on)`, '^Post FX 3 (ON|OFF)'],
    ['the gate switch', `__nanoAgentUI.setStageOn('gate', !state.gate.on)`, '^Gate (ON|OFF)'],
    ['the cab switch', `__nanoAgentUI.setStageOn('cab', false)`, '^Cab/IR bypass'],
    ['an effect model', `__nanoAgentUI.chooseModel('post3', state.blocks.post3.models.find(m => m.id && m.name !== state.blocks.post3.model).name)`, 'model select'],
    ['an effect parameter', `setFXParam('post3', state.blocks.post3.params.find(p => p.meta && p.meta.kind === 'range'))`, '^Post FX 3 param [^r]'],
    ['the cab level', `setCabIRLevelDb(-9)`, '^Cab/IR level'],
    ['the cab mic', `setCabIRMicPosition(state.cabIR.mic, state.cabIR.position === 1 ? 2 : 1)`, '^Cab mic'],
    ['an expression knob', `document.querySelector('[data-fk="exp-toe-gain"] svg').dispatchEvent(new WheelEvent('wheel', { deltaY: 1, bubbles: true, cancelable: true }))`, '^Save expression'],
    ['a tempo step before NanOS 2.3', `document.querySelector('[data-fk="tempo-up"]').click()`, '^Preset tempo', '2.2.1'],
    ['a tapped tempo before NanOS 2.3', `(__tempo.state.taps = [performance.now() - 280], __tempo.tap())`, '^Preset tempo', '2.2.1'],
    ['a tempo step', `document.querySelector('[data-fk="tempo-up"]').click()`, '^Tempo [\\d.]+ BPM', '2.3.0'],
    ['a pedal metronome setting', `__pedalMetro.set({ volume: -3 })`, '^Tempo [\\d.]+ BPM', '2.3.0'],
  ];
  await js(`window.__late = (() => {
    const kinds = { ${LATE_KINDS.map(([name, edit]) => JSON.stringify(name) + ': () => ' + edit).join(', ')} };
    const pause = (ms) => new Promise(r => setTimeout(r, ms));
    const until = async (test, ms = 6000) => { const t = Date.now(); while (!test()) { if (Date.now() - t > ms) return false; await pause(10); } return true; };
    const quiet = () => until(() => gattWriteQueue.length === 0 && !gattWritePumpRunning && !state.presetLoadTimer && !state.protocol.presetLoad && state.stateMode === 'idle');
    const tx = (from) => __ui.logs.filter(l => l.cls === 'tx' && l.seq > from).map(l => l.text.replace(/^TX /, ''));
    const real = { wait: window.waitForPresetState, mic: window.storeCabMic };
    const hooks = __demo.hooks, metronome = JSON.stringify(__pedalMetro.settings);
    // Back on the home preset, with a Gain sweep on the expression pedal and an unsaved edit; panel: the one with the knob.
    const ready = async (firmware, panel = 'exp') => {
      Object.assign(hooks, { writeDelay: 0, stopDelay: 0, refuseWrite: '', dropStateReads: false });
      window.waitForPresetState = real.wait; window.storeCabMic = real.mic; __ui.demo = true;
      await quiet(); await until(() => !state.saveBusy);
      state.firmware = firmware || '2.3.0';
      __demo.forget?.(${homePreset}); Object.assign(__pedalMetro.settings, JSON.parse(metronome)); localStorage.setItem('pedalMetronome', metronome);   // earlier rounds changed and saved both
      await selectPreset(${homePreset}); __demo.load(${homePreset}); await quiet(); await until(() => !state.exp.pending && state.exp.loaded);
      state.exp.ranges.gain = Object.assign(defaultExpRange(), { on: true });
      for (const b of Object.values(state.blocks)) b.paramsLoaded = b.model !== 'None';
      state.presetDirty = true; __ui.selected = panel; render();
      await until(() => document.querySelector(panel === 'exp' ? '[data-fk="exp-toe-gain"] svg' : '[data-fk="tempo-up"]'));
    };
    const primary = async () => { await until(() => document.querySelector('.modal-bg .btn.primary')); document.querySelector('.modal-bg .btn.primary').click(); };
    const start = { 'Save and switch': () => void __nanoAgentUI.goToPreset(12), 'Save as': () => void __nanoAgentUI.doSaveAs(40, { name: 'Late Copy' }) };
    const follow = { 'Save and switch': /^Preset change 12/, 'Save as': /^Preset change 40/ };
    const holder = () => ['post2', 'post1', 'pre2', 'pre1'].find(k => state.blocks[k].model !== 'None');
    // How to hold the save at each point; resolves once it is held, with what releases it.
    const points = {
      'while a preview is stopped first': async (go) => { hooks.stopDelay = 350; __nanoAgentUI.irAudition.active = { name: 'Test IR', kind: 'user' }; await go(); await until(() => __nanoAgentUI.irAudition.stopping); return () => {}; },
      'while it waits for another switch': async (go) => {
        const held = []; __ui.demo = false; window.waitForPresetState = () => new Promise(r => held.push(r));
        __nanoAgentUI.setStageOn(holder(), !state.blocks[holder()].on); await until(() => held.length);
        __nanoAgentUI.setStageOn(holder(), !state.blocks[holder()].on);   // waits for the read-back of the first
        await go(); await pause(120);
        return () => { window.waitForPresetState = async () => true; held.forEach(r => r(true)); };
      },
      'right before its write': async (go, what) => {
        if (what === 'Save as') { hooks.writeDelay = 250; void writeC304('Read device info', buildFrame([0x08, 0x03, 0x18, 0x01], 21)); void setAmpKnob('bass', 80); await go(); await pause(60); return () => { hooks.writeDelay = 0; }; }
        let release; window.storeCabMic = () => new Promise(r => { release = () => r(null); }); await go(); await until(() => release); return release;
      },
      'after its write, before it is confirmed': async (go, what) => {
        const m = __ui.logSeq;
        if (what === 'Save as') { hooks.writeDelay = 400; await go(); await until(() => tx(m).some(t => /^save preset/.test(t))); return () => { hooks.writeDelay = 0; }; }
        let release; window.waitForPresetState = () => new Promise(r => { release = () => r(true); }); await go(); await until(() => release); return release;
      },
    };
    const panelFor = (kind) => /expression/.test(kind) ? 'exp' : 'gate';
    async function run(what, point, kind, label, firmware) {
      await ready(firmware, panelFor(kind));
      const go = async () => { start[what](); await primary(); };
      const release = await points[point](go, what);
      const m = __ui.logSeq, all = __ui.logSeq - 400;
      const mic = () => state.cabIR.mic + state.cabIR.position, shown = mic();
      kinds[kind]();   // (in one go: a pause here could outlast the hold on a slow machine)
      const refused = /mic$/.test(kind) && mic() === shown;   // (not during a cab preview: nothing changes on screen either)
      release();
      await until(() => !state.saveBusy && !window.__saving?.() && !NanoLive.edits?.pending(), 9000); await pause(60); await until(() => tx(m).some(t => new RegExp(label).test(t)), 3500); await quiet();
      const sent = tx(m), edited = sent.findIndex(t => new RegExp(label).test(t)), after = tx(all);
      const saveAt = sent.findIndex(t => /^save preset/.test(t));   // -1: went out before the edit was made, or not at all
      return { what, point, refused, edited: edited >= 0, before: edited >= 0 && saveAt > edited, followed: sent.some(t => follow[what].test(t)), toast: document.getElementById('toast').textContent, sent: sent.map(t => t.split(':')[0].slice(0, 40)) };
    }
    // A write the pedal does not take, three tries to save: at once, again before the pedal was read, and after that.
    async function failed(kind, label, firmware, refuse) {
      await ready(firmware, panelFor(kind));
      const saves = async () => { const m = __ui.logSeq; const r = await __nanoAgentUI.doSave(); return [tx(m).some(t => /^save preset/.test(t)), document.getElementById('toast').textContent, r && r.ok]; };
      const m = __ui.logSeq;
      hooks.dropStateReads = true; hooks.refuseWrite = refuse === 'Tempo ' ? refuse + String(state.presetTempo)[0] : refuse;   // (not the opening of the tempo screen)
      kinds[kind]();
      const first = await saves();
      const tried = tx(m).filter(t => new RegExp(label).test(t)).length;
      hooks.refuseWrite = '';
      const second = await saves(); const asked = tx(m).filter(t => /^Current preset state request/.test(t)).length;
      const dirty = __isDirtyForPrompt();
      state.presetDirty = false; const dirtyByItself = __isDirtyForPrompt();
      // The pedal answers now: the state, and what comes in replies of its own.
      hooks.dropStateReads = false; hooks.cabReplies = Object.fromEntries([1, 2, 3, 4, 5].map(n => [n, [-8, 100, 9000]]));
      if (state.stateMode === 'current') state.stateMode = 'idle';
      await NanoLive.readCurrentState();
      if (/effect parameter/.test(kind)) { await until(() => !fxReads.owed && fxReads.known === fxReads.change); paramReply(); }   // (the state may be asked for once more first)
      if (/cab level/.test(kind)) void requestCabIRParamRefresh();
      await quiet(); await until(() => !state.exp.pending); await until(() => !NanoLive.edits?.failed().length, 800);
      const left = NanoLive.edits?.failed(), m2 = __ui.logSeq;
      const then = await __nanoAgentUI.doSave();
      const third = [tx(m2).some(t => /^save preset/.test(t)), then && then.ok, left];
      delete hooks.cabReplies;
      return { tried, first, second, asked, dirty, dirtyByItself, third };
    }
    function paramReply() {
      clearTimeout(state.paramRefreshDrainTimer); clearTimeout(state.pendingParamTimer); state.paramRefreshDiscardPending = false;   // (a read of an earlier round)
      state.paramRefreshQueue = ['post3']; state.pendingParamBlock = null; requestNextFXParamRefresh();
      const body = state.blocks.post3.params.flatMap(() => float32LE(0.5));
      handleFXParamRefreshResponse(new Uint8Array([body.length + 8, 0xC0, 0x08, 0x06, 0x22, body.length, ...body, 0x8A, 0, 0, 0]));
    }
    // Something reported by the pedal itself once the save went out: another value, or the one we just wrote (its echo).
    const report = (type, body) => { const d = buildFrame(body, type); window.onC305({ target: { value: { buffer: d.buffer } } }); };
    const control = (id, raw) => report(26, [0x08, 0x01, 0x18, id, ...(raw ? [0x20, ...encodeVarint(raw)] : []), 0x30, 0x01]);
    const enable = (slot, on) => report(31, [0x08, 0x01, 0x18, slot, 0x20, on ? 0 : 1]);
    const range = () => state.blocks.post3.params.find(p => p.meta && p.meta.kind === 'range');
    const param = (raw) => { const i = range().wireIndex ?? range().index; report(99, [0x08, 0x01, 0x18, 4, ...(i ? [0x20, i] : []), 0x2D, ...float32LE(raw)]); };
    const other = (raw) => raw > 120 ? raw - 40 : raw + 40;
    const reports = {
      'an amp knob': (same) => control(0, same ? state.amp.gain : other(state.amp.gain)),
      'the capture volume': (same) => control(10, same ? captureDbToRaw(state.captureVolumeDb) : other(captureDbToRaw(state.captureVolumeDb))),
      'the gate amount': (same) => control(11, same ? NanoLive.gate.raw : 150),
      'an effect value': (same) => { const raw = Math.round(paramValueToNormalized(range()) * 255); param(same ? raw : other(raw)); },
      'an effect switch': (same) => enable(8, same ? state.blocks.post3.on : !state.blocks.post3.on),
      'the tempo': (same) => report(145, [0x08, 0x01, 0x18, 0x01, 0x2D, ...float32LE(same ? state.presetTempo : state.presetTempo + 7)]),
      'the gate switch': (same) => enable(9, same ? state.gate.on : !state.gate.on),
    };
    async function reported(what, name, same) {
      await ready('');
      // Values between two of the pedal's steps, so that their echo is not exactly what is shown.
      state.amp.gain = 99; void setAmpKnob('gain', 99); void setCaptureVolumeDb(-7); void setGateReduction(44);
      const p = range(); void setFXParam('post3', p, coerceParamValue(p, p.meta.min + (p.meta.max - p.meta.min) * 0.37)); await quiet();
      const release = await points['after its write, before it is confirmed'](async () => { start[what](); await primary(); }, what);
      const m = __ui.logSeq;
      reports[name](same);
      const open = NanoLive.edits?.open();
      release();
      await until(() => !state.saveBusy && !window.__saving?.(), 9000); await pause(60); await quiet();
      const sent = tx(m);
      return { followed: sent.some(t => follow[what].test(t)), open, edits: sent.filter(t => /^(Amp|Capture volume|Gate|Post FX 3 (ON|OFF|param [^r]))/.test(t)), toast: document.getElementById('toast').textContent };
    }
    // A switch clicked here just before the save, then pressed on the pedal after it: its report is held back as an older one.
    async function heldBack(what) {
      await ready(''); const held = []; __ui.demo = false; window.waitForPresetState = () => new Promise(r => held.push(r));
      const was = state.blocks.post3.on; __nanoAgentUI.setStageOn('post3', !was); await until(() => held.length);
      if (what === 'Save as') hooks.writeDelay = 400;
      const before = __ui.logSeq; start[what](); await primary(); await until(() => tx(before).some(t => /^save preset/.test(t)));
      const m = __ui.logSeq, holds = __ui.pendingBypassTargets.has('post3');
      enable(8, was);
      hooks.writeDelay = 0; window.waitForPresetState = async () => true; held.forEach(r => r(true));
      await until(() => !state.saveBusy && !window.__saving?.(), 9000); await pause(60); await quiet();
      return { holds, followed: tx(m).some(t => follow[what].test(t)), toast: document.getElementById('toast').textContent };
    }
    return { heldBack, run, failed, reported, reports: Object.keys(reports), ready, quiet, until, tx, pause, names: Object.keys(points), hooks, real };
  })(); 0`);
  for (const what of ['Save and switch', 'Save as']) for (const point of await js('__late.names')) {
    const bad = [];
    for (const [kind, , label, firmware] of LATE_KINDS) {
      const r = await js(`__late.run(${JSON.stringify(what)}, ${JSON.stringify(point)}, ${JSON.stringify(kind)}, ${JSON.stringify(label)}, ${JSON.stringify(firmware || '')})`);
      if (r.refused ? r.edited || !/preview/.test(point) : !r.edited || (r.followed && !r.before)) bad.push([kind, r]);
    }
    check(what + ', an edit made ' + point + ': every kind is in the save, or keeps the preset', bad.length === 0, bad.length + ' of ' + LATE_KINDS.length + ' ' + JSON.stringify(bad).slice(0, 1500));
  }
  // An edit the pedal did not take: nothing is saved, at once or on a second try, until the pedal has been read again.
  {
    const bad = [], stuck = [];
    for (const [kind, , label, firmware] of LATE_KINDS) {
      const refuse = { '^Post FX 3 (ON|OFF)': 'Post FX 3 O', '^Gate (ON|OFF)': 'Gate O', 'capture change': '08C0', 'slot select': 'Cab/IR slot', 'model select': 'Post FX 3 model', '^Post FX 3 param [^r]': 'Post FX 3 param', '^Tempo [\\d.]+ BPM': 'Tempo ' }[label] || label.slice(1);
      const r = await js(`__late.failed(${JSON.stringify(kind)}, ${JSON.stringify(label)}, ${JSON.stringify(firmware || '')}, ${JSON.stringify(refuse)})`);
      if (!(r.tried >= 1 && !r.first[0] && /did not reach the pedal/.test(r.first[1]) && !r.second[0] && r.asked >= 1 && r.dirtyByItself)) bad.push([kind, r]);
      if (!r.third[0] || !r.third[1]) stuck.push([kind, r.third]);
    }
    check('an edit the pedal did not take keeps Save from saving, also the second time before the pedal was read (every kind)', bad.length === 0, bad.length + ' ' + JSON.stringify(bad).slice(0, 1800));
    check('… and once the pedal has answered, the next Save goes out (every kind)', stuck.length === 0, JSON.stringify(stuck));
    // The same when only the opening of the tempo screen failed.
    await js(`__late.ready('')`);
    const after = await js(`(async () => {
      const out = {}, hooks = __demo.hooks, save = async () => { const m = __ui.logSeq; await __nanoAgentUI.doSave(); return __late.tx(m).some(t => /^save preset/.test(t)); };
      for (const [name, edit, refuse, answer] of [
        ['opening the tempo screen', () => __tempo.commit(134), 'Tempo screen open', null],
      ]) {
        await __late.ready('');
        hooks.dropStateReads = true; hooks.refuseWrite = refuse; void edit(); const first = await save();
        hooks.refuseWrite = ''; hooks.dropStateReads = false;
        NanoLive.edits && state.stateMode === 'current' && (state.stateMode = 'idle');
        await NanoLive.readCurrentState(); if (answer) answer(); await __late.quiet(); await __late.until(() => !state.exp.pending);
        out[name] = [first, await save()];
      }
      return out;
    })()`);
    check('… also when the opening of the tempo screen failed', Object.values(after).every(([first, then]) => !first && then), JSON.stringify(after));
  }
  // Turned or switched on the pedal itself after the save went out: it is not in the save, so nothing may drop it. What the
  // pedal only repeats of our own writes doesn't count.
  for (const what of ['Save and switch', 'Save as']) {
    const moved = [], echoed = [];
    for (const name of await js('__late.reports')) {
      const run = (same) => js(`__late.reported(${JSON.stringify(what)}, ${JSON.stringify(name)}, ${same})`);
      let r = await run(false); if (r.followed || r.open || r.edits.length) moved.push([name, r]);
      r = await run(true); if (!r.followed || r.open || r.edits.length) echoed.push([name, r]);
    }
    check(what + ': a value changed on the pedal after the save went out keeps the preset', moved.length === 0, JSON.stringify(moved).slice(0, 1500));
    check('… and the echo of our own writes does not', echoed.length === 0, JSON.stringify(echoed).slice(0, 1500));
  }
  {
    const held = {}; for (const what of ['Save and switch', 'Save as']) held[what] = await js(`__late.heldBack(${JSON.stringify(what)})`);
    check('a switch clicked just before the save and pressed on the pedal after it keeps the preset', Object.values(held).every(r => r.holds && !r.followed), JSON.stringify(held));
  }
  // A switch that waits its turn and an expression knob that still settles are unsaved edits too.
  const unsaved = await js(`(async () => {
    await __late.ready(''); state.presetDirty = false; const clean = __isDirtyForPrompt();
    document.querySelector('[data-fk="exp-toe-gain"] svg').dispatchEvent(new WheelEvent('wheel', { deltaY: 1, bubbles: true, cancelable: true }));
    const knob = __isDirtyForPrompt();
    await __late.ready(''); state.presetDirty = false;
    const held = []; __ui.demo = false; window.waitForPresetState = () => new Promise(r => held.push(r));
    __nanoAgentUI.setStageOn('post3', !state.blocks.post3.on); await __late.until(() => held.length); await __late.pause(400);
    state.presetDirty = false; const between = __isDirtyForPrompt(); __nanoAgentUI.setStageOn('gate', !state.gate.on); const waiting = __isDirtyForPrompt();
    window.waitForPresetState = async () => true; held.forEach(r => r(true)); await __late.quiet();
    return { clean, knob, between, waiting };
  })()`);
  check('a knob that still settles and a switch that waits its turn count as unsaved', !unsaved.clean && unsaved.knob && !unsaved.between && unsaved.waiting, JSON.stringify(unsaved));
  // Save and Save as never run at the same time.
  const overlap = await js(`(async () => {
    await __late.ready(''); let release; window.waitForPresetState = () => new Promise(r => { release = () => r(true); });
    const m = __ui.logSeq;
    const as = __nanoAgentUI.doSaveAs(40, { name: 'Overlap' }); await __late.until(() => document.querySelector('.modal-bg .btn.primary'));
    const save = __nanoAgentUI.doSave(); await __late.until(() => release);
    document.querySelector('.modal-bg .btn.primary').click();
    const second = await as; release(); const first = await save; await __late.quiet();
    return { first: first && first.ok, second, saves: __late.tx(m).filter(t => /^save preset/.test(t)).map(t => t.split(':')[0]) };
  })()`);
  check('Save as while a Save runs is refused, and says why', overlap.first === true && /already running/.test((overlap.second || {}).error || '') && overlap.saves.length === 1 && overlap.saves[0] === 'save preset ' + homePreset, JSON.stringify(overlap));
  await js(`__late.ready('').then(() => { __ui.selected = 'gate'; state.presetDirty = false; render(); })`); await settle();
  // Reads of an effect's values (137). The demo pedal knows which effects are on: reading one that is off has crashed a
  // real pedal. Each case has a slow write in front, so that the read waits; MARK is when things change on the pedal.
  {
    await home();
    const reads = await js(`(async () => {
      const pause = (ms) => new Promise(r => setTimeout(r, ms));
      const until = async (t, ms = 8000) => { const a = Date.now(); while (!t()) { if (Date.now() - a > ms) return false; await pause(5); } return true; };
      const quiet = () => until(() => !gattWriteQueue.length && !gattWritePumpRunning && !state.presetLoadTimer && !state.protocol.presetLoad && state.stateMode === 'idle' && !state.paramRefreshDiscardPending && !state.pendingParamBlock && !state.paramRefreshQueue.length);
      const hooks = __demo.hooks, fx = __demo.fx, rx = (d) => window.onC305({ target: { value: { buffer: d.buffer } } });
      const go = async (n) => { hooks.writeDelay = 0; await selectPreset(n); __demo.load(n); await quiet(); fx.reads.length = fx.bad.length = 0; };
      const pedalPreset = (n) => rx(buildFrame([0x08, 0x01, 0x20, n - 1, 0x28, state.presetSlots.a1, 0x30, state.presetSlots.b1, 0x38, state.presetSlots.a2, 0x40, state.presetSlots.b2], MSG.SetPresetSlotsRequest));
      const pedalSwitch = (key, on) => { fx.on[key] = on; rx(buildFrame([0x08, 0x01, 0x18, blockSlotConfig[key].enableSlot, 0x20, on ? 0 : 1], 31)); };
      const slow = (ms) => { hooks.writeDelay = ms; void writeC304('Read device info', buildFrame([0x08, 0x03, 0x18, 0x01], 21)); };
      const reply = (key, v) => { const n = state.blocks[key].params.length, body = Array.from({ length: n }, () => float32LE(v)).flat(); rx(buildFrame([0x08, 0x06, 0x22, body.length, ...body], 138)); };
      const steps = (m) => __ui.logs.filter(l => l.seq > m && /param refresh:|MARK|Preset change \\d|(ON|OFF):|timed out/.test(l.text)).map(l => l.text.split(': ')[0].replace('TX ', ''));
      const out = {}, done = async (name, m) => { const s = steps(m); hooks.writeDelay = 0; await quiet(); out[name] = { steps: s, reads: fx.reads.length, bad: fx.bad.slice() }; };
      // Preset 1 has Pre FX 1 and Post FX 1 on, preset 3 has Pre FX 1 loaded and off.
      let m;
      const start = async (ms, keys = ['pre1']) => { await go(1); m = __ui.logSeq; slow(ms); NanoLive.queueFXParamReads(keys); await pause(50); };
      await start(400); await pause(600); await done('nothing changes', m);
      await start(400); log('MARK'); for (const k of FX_BLOCK_KEYS) fx.on[k] = false; pedalPreset(3); await pause(700); hooks.writeDelay = 0; __demo.load(3); await done('preset change on the pedal', m);
      await start(400); void selectPreset(3); await pause(1200); hooks.writeDelay = 0; __demo.load(3); await done('preset change in the editor', m);
      await go(1); m = __ui.logSeq; hooks.writeDelay = 500; void selectPreset(3); await pause(50); log('MARK'); for (const k of FX_BLOCK_KEYS) fx.on[k] = false;
      NanoLive.queueFXParamReads(['pre1']); await pause(900); hooks.writeDelay = 0; __demo.load(3); await done('asked for while the preset change goes out', m);
      await start(400); log('MARK'); pedalSwitch('pre1', false); await pause(700); await done('switched off on the pedal', m);
      await go(1); m = __ui.logSeq; hooks.writeDelay = 30; NanoLive.queueFXParamReads(['pre1', 'post1']); await pause(60);
      void __nanoAgentUI.setStageOn('post1', false); await pause(2600); await done('the second one switched off in the editor', m);
      await start(400); log('MARK'); cancelFXParamRefresh(); await pause(700); await done('cancelled', m);
      await start(1300); await pause(1600); await done('waits longer than the time-out', m);
      // Off and on again: the second switch waits for the read-back of the first, so the screen says on, the pedal off.
      await go(1); m = __ui.logSeq; const held = []; __ui.demo = false; const wait = window.waitForPresetState; window.waitForPresetState = () => new Promise(r => held.push(r));
      void __nanoAgentUI.setStageOn('pre1', false); await until(() => held.length); void __nanoAgentUI.setStageOn('pre1', true); await pause(50);
      const shown = state.blocks.pre1.on; NanoLive.queueFXParamReads(['pre1']); await pause(100); const early = [shown, fx.reads.length, fx.bad.length];
      window.waitForPresetState = async () => true; held.forEach(r => r(true)); await until(() => fx.on.pre1); await pause(400); __ui.demo = true; window.waitForPresetState = wait; await done('off and on again', m); out['off and on again'].early = early;
      // Whoever writes such a frame without asking through the list gets nothing sent.
      await go(1); m = __ui.logSeq; out.raw = [await writeC304('Pre FX 1 param refresh', new Uint8Array([0x08, 0xC0, 0x08, 0x03, 0x18, 0x00, 0x89, 0, 0, 0])), fx.reads.length];
      // Late replies. They don't name their effect: Pre FX 1's must not become Post FX 1's values.
      const values = () => JSON.stringify(state.blocks.post1.params.map(p => p.value));
      const late = async (name, run) => { await go(1); state.blocks.post1.paramsLoaded = false; const before = values(); await run(); out[name] = { taken: state.blocks.post1.paramsLoaded || values() !== before, reads: fx.reads.slice() }; hooks.writeDelay = 0; cancelFXParamRefresh(); await quiet(); };
      await late('late reply after a time-out', async () => { NanoLive.queueFXParamReads(['pre1', 'post1']); await until(() => !state.pendingParamBlock, 1500); await pause(500); reply('pre1', 0.9); await pause(30); });
      await late('reply before the next read was sent', async () => { NanoLive.queueFXParamReads(['pre1']); await until(() => fx.reads.length); state.pendingParamBlock = null; slow(400); state.paramRefreshQueue = ['post1']; requestNextFXParamRefresh(); await pause(30); reply('pre1', 0.9); await pause(30); });
      await late('model chosen while another read is under way', async () => { const b = state.blocks.post1; NanoLive.queueFXParamReads(['pre1']); await until(() => fx.reads.length); await setFXModel('post1', b.models.find(x => x.id && x.name !== b.model).name); b.paramsLoaded = false; const now = values(); await pause(200); reply('pre1', 0.9); await pause(30); if (values() === now && !b.paramsLoaded) Object.assign(b, { params: JSON.parse(JSON.stringify(b.params)) }); else b.paramsLoaded = true; out.model = !b.paramsLoaded && values() === now; });
      // State answers that come late. They don't say which request they are for. A real one (packets, real parser) of
      // preset 1 with these effects on; meanwhile the demo pedal answers no state request itself. waiting = the editor
      // still waits for one (the demo ends that wait after 20 ms, also when nothing came).
      const answer = (on, waiting = false) => {
        if (waiting) { state.stateMode = 'current'; state.stateBytes = []; }
        const ids = FX_BLOCK_KEYS.flatMap((k, i) => { const b = state.blocks[k], x = b.models.find(v => v.name === b.model); return x && x.id ? [...encodeVarint((48 + i) << 3), ...x.id] : []; });
        const all = [0x08, 1, 0x18, 0x7F, 0x48, 1, 0x58, 1, 0x60, 1, 0xC2, 0x01, 5, 0x32, 0x2E, 0x33, 0x2E, 0x30, 0xFA, 0x01, 5, ...FX_BLOCK_KEYS.map(k => (on.includes(k) ? 0 : 1)), ...ids, 0xC5, 0x03, ...float32LE(120), 2, 0, 0, 0];
        rx(Uint8Array.from([0xFE, 0x40, ...all.slice(0, 20)])); rx(Uint8Array.from([all.length - 20, 0x80, ...all.slice(20)]));
      };
      const ask = async () => { const n = __ui.logSeq; void requestCurrentPresetState(); await until(() => __ui.logs.some(l => l.seq > n && /TX Current preset state request/.test(l.text))); await pause(20); };
      const pedalHas = (on) => { for (const k of FX_BLOCK_KEYS) fx.on[k] = on.includes(k); };
      const read = async (key) => { cancelFXParamRefresh(); await until(() => !state.paramRefreshDiscardPending); const n = fx.reads.length; state.blocks[key].on = true; NanoLive.queueFXParamReads([key]); await pause(60); const went = fx.reads.length > n; cancelFXParamRefresh(); return went; };
      const states = async (name, run, last = true) => {
        await go(1); hooks.dropStateReads = true; const r = await run(); r.bad = fx.bad.slice();
        hooks.dropStateReads = false; if (last) { pedalHas(['pre1', 'post1']); answer(['pre1', 'post1']); }   // the newest request's
        await until(() => fxReads.owed === 0 && !fxReads.again, 2000); await quiet(); await until(() => !state.paramRefreshDiscardPending);
        r.after = await read('post1'); out[name] = r; await quiet();
      };
      // Asked, no answer in time; then the pedal loads the preset again, with Pre FX 1 off now, and the state is asked for.
      const loadedAgain = async () => {
        const gaveUp = !(await NanoLive.readCurrentState(150));
        pedalHas(['post1']); const n = __ui.logSeq; pedalPreset(1);
        await until(() => __ui.logs.some(l => l.seq > n && /TX Current preset state request/.test(l.text))); await pause(20);
        return gaveUp;
      };
      // Both answers come while the editor waits for one, in either order.
      for (const [name, first, second] of [['in order', ['pre1', 'post1'], ['post1']], ['swapped', ['post1'], ['pre1', 'post1']]]) {
        await states('late state: both, ' + name, async () => {
          await loadedAgain(); hooks.dropStateReads = false; answer(first, true); answer(second, true);
          return { early: await read('pre1') };
        }, false);
      }
      await states('late state: same preset loaded again', async () => {
        const gaveUp = await loadedAgain();
        answer(['pre1', 'post1'], true); await pause(60);                                 // the first one's answer
        return { gaveUp, early: await read('pre1') };
      });
      await states('late state: switched off since', async () => {
        await ask(); void __nanoAgentUI.setStageOn('pre1', false); await until(() => !fx.on.pre1); await pause(50); await ask();
        state.blocks.pre1.on = true; fxSwitch.switched = {}; answer(['pre1', 'post1'], true); state.blocks.pre1.on = true; await pause(60);
        return { early: await read('pre1') };
      });
      await states('late state: still to come', async () => { const before = await read('post1'); await pause(1300); await ask(); return { before, early: await read('post1') }; });
      // One answer never comes: nothing is read, also not after newer answers, until the link is new.
      await go(1); hooks.dropStateReads = true; await ask();
      const never = []; for (let i = 0; i < 3; i++) { await ask(); answer(['pre1', 'post1'], true); never.push(await read('post1')); }
      hooks.dropStateReads = false; __demo.stop(); __demo.start(); await quiet(); await go(1); out.never = { never, after: await read('post1') };
      // A footswitch is assigned: the pedal goes back to the stored preset (Pre FX 1 off), also the editor's unsaved switch-on.
      // No answer comes, so the editor has to ask for the state itself.
      await go(1); state.blocks.pre1.on = false; __demo.store(1); await go(1); pedalSwitch('pre1', true); await quiet(); await until(() => !state.paramRefreshDiscardPending);
      const stored = await read('pre1'); await go(1); pedalSwitch('pre1', true); await quiet(); await until(() => !state.paramRefreshDiscardPending); fx.reads.length = 0;
      hooks.dropAssignReplies = true; const assigned = __ui.logSeq; slow(300);
      void writeC304('Assign preset 9 to footswitch IA', __footswitchFrame('a1', 8)); NanoLive.queueFXParamReads(['pre1']);
      await until(() => __ui.logs.some(l => l.seq > assigned && /TX Assign/.test(l.text))); hooks.writeDelay = 0; await pause(350);
      const behind = fx.reads.includes('pre1'), soon = await read('pre1');
      const askedItself = await until(() => __ui.logs.some(l => l.seq > assigned && /TX Current preset state request/.test(l.text)), 1500); await quiet();
      out.assigned = { stored, behind, soon, askedItself, later: await read('pre1'), other: await read('post1'), bad: fx.bad.slice() };
      hooks.dropAssignReplies = false; __demo.forget(1);
      // A state request the link refused never went out: nothing is still to come.
      await go(1); hooks.refuseWrite = 'Current preset state request'; void requestCurrentPresetState(); await pause(60); hooks.refuseWrite = '';
      out.refused = { read: await read('post1') };
      // A switch-on still being written when the pedal reports the effect off: the report is newer.
      await go(1); pedalSwitch('pre1', false); await quiet(); await pause(50); hooks.writeDelay = 300;
      void writeC304('Pre FX 1 ON', buildFrame([0x08, 0x03, 0x18, 0x04, 0x20, 0x00], MSG.BypassControl)); await until(() => fx.on.pre1); pedalSwitch('pre1', false); await pause(400); hooks.writeDelay = 0;
      state.blocks.pre1.on = true; await quiet(); state.blocks.pre1.on = true; out.lateOn = { read: await read('pre1'), bad: fx.bad.slice() };
      return out;
    })()`);
    const all = (name) => JSON.stringify(reads[name]);
    const afterMark = (name) => { const s = reads[name].steps; return s.slice(s.indexOf('MARK') + 1); };
    const none = (name) => !afterMark(name).includes('Pre FX 1 param refresh') && reads[name].bad.length === 0;
    check('a waiting read of an effect’s values still goes out when nothing changed', reads['nothing changes'].steps.includes('Pre FX 1 param refresh') && reads['nothing changes'].reads === 1, all('nothing changes'));
    for (const name of ['preset change on the pedal', 'asked for while the preset change goes out', 'switched off on the pedal', 'cancelled']) check('… and is dropped: ' + name, none(name), all(name));
    { const s = reads['preset change in the editor'], at = s.steps.indexOf('Pre FX 1 param refresh'), change = s.steps.indexOf('Preset change 3'); check('… a preset change in the editor: never after it', s.bad.length === 0 && change >= 0 && at < change, JSON.stringify(s)); }
    { const s = reads['the second one switched off in the editor']; check('… the next effect in the list is not read once it was switched off', s.bad.length === 0 && s.steps.includes('Post FX 1 OFF') && !s.steps.includes('Post FX 1 param refresh'), JSON.stringify(s)); }
    { const s = reads['waits longer than the time-out'].steps; check('… and its time-out starts when it is sent', s.indexOf('Pre FX 1 param refresh') === 0 && reads['waits longer than the time-out'].reads === 1, JSON.stringify(s)); }
    { const s = reads['off and on again']; check('… nor while the screen says on and the pedal is still off', s.early[0] === true && s.early[1] === 0 && s.bad.length === 0, JSON.stringify(s)); }
    check('a read nobody asked for through the list is not sent', reads.raw[0] === false && reads.raw[1] === 0, JSON.stringify(reads.raw));
    check('a late reply after a time-out is not taken for the next effect', !reads['late reply after a time-out'].taken, all('late reply after a time-out'));
    check('… nor one that comes before the next read was sent', !reads['reply before the next read was sent'].taken, all('reply before the next read was sent'));
    check('… nor for a model chosen while another effect was read', reads.model === true, JSON.stringify(reads.model));
    { const s = reads['late state: same preset loaded again']; check('a late answer to an earlier state request does not count for the same preset loaded again', s.gaveUp && !s.early && s.bad.length === 0, JSON.stringify(s)); }
    for (const name of ['in order', 'swapped']) { const s = reads['late state: both, ' + name]; check('… nor does either of two answers that came together, ' + name, !s.early && s.bad.length === 0, JSON.stringify(s)); }
    { const s = reads['late state: switched off since']; check('… nor for an effect switched off since', !s.early && s.bad.length === 0, JSON.stringify(s)); }
    { const s = reads['late state: still to come']; check('… and no values are read while one is still to come', s.before && !s.early, JSON.stringify(s)); }
    check('… once all have come, they are read again', Object.keys(reads).filter(k => k.startsWith('late state')).every(k => reads[k].after === true), JSON.stringify(Object.keys(reads).filter(k => k.startsWith('late state')).map(k => reads[k].after)));
    check('… and when one never comes, not before the connection is made again', reads.never.never.length === 3 && !reads.never.never.includes(true) && reads.never.after, JSON.stringify(reads.never));
    check('assigning a footswitch puts the stored preset back: no read of an effect that is off there, and the state is asked for without an answer', reads.assigned.stored && !reads.assigned.behind && !reads.assigned.soon && reads.assigned.askedItself && !reads.assigned.later && reads.assigned.other && reads.assigned.bad.length === 0, JSON.stringify(reads.assigned));
    check('a state request the link refused is not waited for', reads.refused.read === true, JSON.stringify(reads.refused));
    check('a switch-on that ends after the pedal reported the effect off does not count as on', !reads.lateOn.read && reads.lateOn.bad.length === 0, JSON.stringify(reads.lateOn));
    await home();
  }
  // The cab's level and filters come after the state, and only for a cab that is on and in a slot. Until then they are
  // another cab's: shown as "?" and never a starting point.
  await home();
  const cabDump = (n, slot, name) => `state.stateBytes = [0x08, 1, 0x18, 0x7F, 0x48, 1, ${slot ? '0x60, ' + slot + ',' : ''} 0x68, ${n - 1}, 0x8A, 0x02, ${name.length + 2}, 0x12, ${name.length}, ...new TextEncoder().encode(${JSON.stringify(name)}), 0xAD, 0x03, ...float32LE(158 / 255), 0xC5, 0x03, ...float32LE(120)]; parseBufferedCurrentState();`;
  const irName = (slot) => js(`state.irNames.get(${slot})`);
  const cabKnob = (fk = 'cab-level') => js(`document.querySelector('[data-fk="${fk}"] .val').textContent`);
  const cabWrites = async (n) => (await txSince(n)).filter(t => /^TX Cab\/IR (level|high pass|low pass)/.test(t));
  const wheelCab = () => js(`document.querySelector('[data-fk="cab-level"] svg').dispatchEvent(new WheelEvent('wheel', { deltaY: 1, bubbles: true, cancelable: true }))`);
  await js(`__ui.selected = 'cab'; __ui.demo = false; __demo.hooks.dropStateReads = true; __demo.hooks.cabReplies = { 2: [-8, 100, 9000], 3: [-20, 200, 5000] }; render()`); await frame();
  await js(devicePreset(awayPreset)); await asked(); await js(cabDump(awayPreset, 2, await irName(2)));
  await checkSoon('a new preset’s cab values are read and shown', async () => (await cabKnob()) === '-8.0 dB' && (await cabKnob('cab-hp')) === '100 Hz', async () => JSON.stringify([await cabKnob(), await cabKnob('cab-hp')]));
  n0 = await mark();
  await wheelCab(); await sleep(250); await settle();
  check('… and the knob starts from them', /^TX Cab\/IR level -(8\.[1-9]|9\.|1\d\.)/.test((await cabWrites(n0))[0] || ''), JSON.stringify(await cabWrites(n0)));
  await js(devicePreset(homePreset)); await asked(); await js(cabDump(homePreset, 6, 'Library Cab')); await settle(); await frame();
  n0 = await mark();
  const libKnobs = [await cabKnob(), await cabKnob('cab-hp'), await cabKnob('cab-lp')];
  await wheelCab();
  await js(`document.querySelector('[data-fk="cab-level"]').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true }))`);
  await sleep(250); await settle();
  check('a cab straight from the library shows no level or filters of the last cab', libKnobs.join() === '?,?,?', libKnobs.join());
  check('… and its level knob does not turn from the last cab’s', (await cabWrites(n0)).length === 0 && /type a value/.test(await toastText()), JSON.stringify([await cabWrites(n0), await toastText()]));
  n0 = await mark();
  await click('[data-fk="cab-level"] .val');
  const emptyField = await js('document.querySelector("[data-fk=cab-level] input").value');
  await type('-12'); await key('Return'); await settle(); await frame();
  check('… a typed level is sent and known from then on, the filters stay unknown', emptyField === '' && (await cabWrites(n0)).length === 1 && /level -12\.0 dB/.test((await cabWrites(n0))[0]) && (await cabKnob()) === '-12.0 dB' && (await cabKnob('cab-hp')) === '?', JSON.stringify([emptyField, await cabWrites(n0), await cabKnob(), await cabKnob('cab-hp')]));
  n0 = await mark();
  await wheelCab(); await sleep(250); await settle();
  check('… so the knob turns from it', /^TX Cab\/IR level -1[2-9]\./.test((await cabWrites(n0))[0] || ''), JSON.stringify(await cabWrites(n0)));
  // Off (the values are not reported), then switched on: read before they are used.
  await js(devicePreset(awayPreset)); await asked(); await js(cabDump(awayPreset, 2, await irName(2))); await settle();
  await js(devicePreset(homePreset)); await asked(); await js(cabDump(homePreset, 0, await irName(3))); await settle(); await frame();
  check('a cab that is off shows "?" instead of the last preset’s level', (await cabKnob()) === '?', await cabKnob());
  n0 = await mark();
  await js(`state.cabIR.lastActiveSlot = 3; __nanoAgentUI.setStageOn('cab', true); Object.assign(state.currentIR, { shortName: ${JSON.stringify(await irName(3))}, inBank: true, slot: 3 }); render()`); await frame();
  const onSoon = await cabKnob();
  await wheelCab(); await sleep(250);
  check('… nor does switching it on make the old level usable', onSoon === '?' && (await cabWrites(n0)).length === 0, JSON.stringify([onSoon, await cabWrites(n0)]));
  await checkSoon('… until its own was read', async () => (await cabKnob()) === '-20.0 dB', cabKnob);
  // A reply for the slot that was left does not count for the new one.
  await js('__demo.hooks.cabReplies = null; void requestCabIRParamRefresh(); 0'); await settle();
  await js(`void __nanoAgentUI.pickCabSlot(2); 0`); await frame();
  await js(`window.onC305({ target: { value: { buffer: buildFrame([0x08, 0x06, 0x18, 0x01, 0x42, 5, 0x0D, ...float32LE(0.5)], 96).buffer } } })`); await frame();
  check('a cab reply for the slot that was left is not taken for the new one', (await cabKnob()) === '?', await cabKnob());
  // The first state of a connection: the request goes out while it is read, before the load has a number. Its one reply counts.
  for (const [what, before, n] of [
    ['on a new connection', 'NanoLive.reset();', homePreset],
    ['when the read itself shows another preset', '', awayPreset],
  ]) {
    await js('__demo.hooks.cabReplies = { 2: [-8, 100, 9000] }; 0');
    if (before) await sleep(3000);   // the pick above reads its slot once more; a reply that never came doesn't count for long
    await js(`(() => { ${before} requestCurrentPresetState(); })()`); await settle();
    n0 = await mark();
    const noNumber = await js('NanoLive.presetToken()');
    await js(cabDump(n, 2, await irName(2))); await settle(); await frame();
    const asks = (await txSince(n0)).filter(t => /^TX Cab\/IR param refresh/.test(t)).length;
    check('the cab’s level is known ' + what + ', from one request and one reply', (before ? noNumber === null : noNumber !== null) && asks === 1 && (await cabKnob()) === '-8.0 dB', JSON.stringify([noNumber, asks, await cabKnob()]));
  }
  await answersAgain(); await js('__ui.demo = true; render()');
  await home();
  await checkSoon('after the cab checks no answer of the pedal is missing, so no notice moves the page later', NONE_MISSING);
  await gateDump(178);
  await js(`__ui.selected = ${JSON.stringify(selectedBeforeGate)}; render()`); await frame();
  await js('state.stateBytes = Array.from(bytesFromHex("08 01 18 7F 20 7F 28 7F 30 7F 38 7F 40 36 48 03 C2 01 05 32 2E 33 2E 30 AD 03 B3 B2 32 3F")); parseBufferedCurrentState()'); await frame();
  check('firmware is read from the state dump (field 24)', (await js('state.firmware')) === '2.3.0', String(await js('state.firmware')));
  await js('state.firmware = "2.2.1"; render()');
  // Capture position 6 in bank 5 and cab slot 6: both straight from the library (PROTOCOL-NOTES §8, native repo).
  // fields: 9 bank 5, 11 position 6, 12 cab 6, 13 current preset, 32 {2: capture name}, 33 {2: IR short name}
  n0 = await txCount();
  await js(`(() => {
    const enc = (s) => Array.from(new TextEncoder().encode(s));
    const sub = (s) => [0x12, enc(s).length, ...enc(s)];
    const cap = sub('Rodent+SV 3'), ir = sub('110 US PRN C10R');
    state.stateBytes = [0x48, 5, 0x58, 6, 0x60, 6, 0x68, state.selectedPreset - 1, 0x82, 0x02, cap.length, ...cap, 0x8A, 0x02, ir.length, ...ir];
    parseBufferedCurrentState();
  })()`);
  await frame();
  await waitFor(async () => (await js('document.querySelector("[data-stage=cab] .sub").textContent')) === 'From the library: 110 US PRN C10R'); await settle();
  check('state dump: capture position 6 means "from the library", not slot 26', await js('state.capture.fromLibrary && state.capture.on && state.capture.activeSlot === null') && (await js('document.querySelector("[data-stage=capture] .sub").textContent')) === 'From the library: Rodent+SV 3', await js('document.querySelector("[data-stage=capture] .sub").textContent'));
  check('state dump: cab slot 6 means "from the library"', await js('state.cabIR.fromLibrary') && (await js('document.querySelector("[data-stage=cab] .sub").textContent')) === 'From the library: 110 US PRN C10R', await js('document.querySelector("[data-stage=cab] .sub").textContent'));
  check('state dump: no cab settings request for a library cab', !(await txSince(n0)).some(t => /Cab\/IR param refresh/.test(t)) && await js('__ui.logs.some(l => /param refresh skipped: the cab comes straight from the library/.test(l.text))'), JSON.stringify(await txSince(n0)));
  await js('state.stateBytes = [0x48, 2, 0x58, 3, 0x60, 2, 0x68, state.selectedPreset - 1]; parseBufferedCurrentState()'); await frame();
  await checkSoon('state dump: bank 2 position 3 is capture slot 8 and clears the library flags', '!state.capture.fromLibrary && !state.cabIR.fromLibrary && state.capture.selectedSlot === 8', () => js('String(state.capture.selectedSlot)'));
  await settle();
  await js('__demo.load(state.selectedPreset)'); await frame(); await settle();

  // ---------------------------------------------------------------- capture upload (Cortex Cloud → pedal)
  // Framing: a message that fits in one write is the ordinary `len C0 … type` frame.
  check('single-write stream frame equals the classic frame', (await js('[...NanoTransfer.chunks([1, 2, 3], 13)[0]].join(",")')) === '7,192,1,2,3,13,0,0,0');
  const fr = await js('NanoTransfer.chunks(Array.from({ length: 1100 }, (_, i) => i & 255), 13).map(c => [c.length, c[0], c[1]])');
  check('1.1 KB message streams as 3 writes of 500 bytes, last one padded', JSON.stringify(fr) === JSON.stringify([[500, 242, 0x41], [500, 242, 0x01], [500, 108, 0x80]]), JSON.stringify(fr));
  const meta = { hash: 'ab'.repeat(32), name: 'Test Capture', cloudUUID: '00000000-0000-4000-8000-000000000001', authorId: 'x', authorName: 'Tester', deviceType: 'pedal', gainType: 3, instrumentType: 'guitar', version: '1', tags: ['#test'] };
  n0 = await mark();
  // Not returned: executeJavaScript would otherwise wait for the whole upload flow (which waits for our keypress).
  await js('window.__uploadDone = __uploadCapture({ cns: btoa(String.fromCharCode(...Array.from({ length: 1200 }, (_, i) => i & 255))), meta: ' + JSON.stringify(meta) + ' }); 0');
  await checkSoon('upload asks for confirmation first', '!!document.querySelector(".modal") && /Send Test Capture/.test(document.querySelector(".modal h2").textContent)');
  await key('Return');
  tx = (await txWait(n0, tx => tx.filter(t => /^TX Capture upload/.test(t)).length >= 3)).filter(t => /^TX Capture upload/.test(t));
  check('upload streams the capture in 500-byte writes (first 0x41, last 0x80)', tx.length === 3 && /^TX Capture upload "Test Capture" 1\/3: [0-9A-F]{2} 41 /.test(tx[0]) && /^TX Capture upload "Test Capture" 3\/3: [0-9A-F]{2} 8[01] /.test(tx[2]), JSON.stringify(tx.map(t => t.slice(0, 60))));
  await checkSoon('(demo) pedal accepts and the reply is parsed', '__ui.logs.some(l => /Capture upload accepted: "Test Capture" user index 2/.test(l.text))', async () => JSON.stringify(await js('__ui.logs.slice(-6).map(l => l.text.slice(0, 90))')));
  await checkSoon('library is refreshed and lists it under user captures with that index', '(state.library.user.find(x => x.name === "Test Capture") || {}).index === 2');
  await checkSoon('then offers to load it into a slot', '!!document.querySelector(".modal") && /Load Test Capture/.test(document.querySelector(".modal h2").textContent)');
  await key('Return');
  await checkSoon('slot chooser opens for the new capture', '!!document.querySelector(".modal .slots")');
  await click('.modal [data-fk="pickslot-3"]'); n0 = await txCount();
  await key('Return');
  tx = await txWait(n0, tx => tx.some(t => /^TX Load library capture "Test Capture"/.test(t)), { timeout: 10000 });
  await checkSoon('new capture loads into slot 3 (user id 2)', async () => tx.some(t => /^TX Load library capture "Test Capture" into slot 3: .* 2A .* 08 02 12 /.test(t)) && (await js('state.captureNames.get(3)')) === 'Test Capture', JSON.stringify(tx));
  await checkSoon('upload flow finished cleanly', '!document.querySelector(".modal") && !__ui.uploading');
  await settle();

  // ---------------------------------------------------------------- live capture preview and keep-alive
  // Use the real preview transfer and timer, with the demo pedal answering the same type 151/149/92 messages.
  const previewMeta = { hash: 'cd'.repeat(32), name: 'Test Preview', cloudUUID: '00000000-0000-4000-8000-000000000002', authorId: 'x', authorName: 'Tester', deviceType: 'pedal', gainType: 3, instrumentType: 'guitar', version: '1', tags: ['#test'] };
  const previewSlot = await js('state.capture.selectedSlot');
  await js(`(() => {
    const originalSetInterval = window.setInterval;
    const originalClearInterval = window.clearInterval;
    window.__previewTimerTest = { originalSetInterval, originalClearInterval, callback: null, ms: null, id: null, cleared: false };
    window.setInterval = (fn, ms) => { __previewTimerTest.callback = fn; __previewTimerTest.ms = ms; __previewTimerTest.id = 9171; return __previewTimerTest.id; };
    window.clearInterval = id => { if (id === __previewTimerTest.id) __previewTimerTest.cleared = true; };
  })()`);
  n0 = await mark();
  const previewResult = await js(`__previewCapture({ cns: [1, 2, 3, 4], meta: ${JSON.stringify(previewMeta)} })`);
  await settle();
  tx = await txSince(n0);
  check('live preview sends the type-150 transfer', previewResult === true && tx.some(t => /^TX Capture preview "Test Preview" 1\/1: .* 96 00 00 00$/.test(t)), JSON.stringify(tx));
  check('live preview becomes active without changing the loaded slot', await js('__ui.previewing && !__ui.previewBusy') && (await js('state.capture.selectedSlot')) === previewSlot);
  check('live preview starts a 20-second keep-alive timer', await js('__previewTimerTest.ms === 20000 && typeof __previewTimerTest.callback === "function"'), await js('String(__previewTimerTest.ms)'));
  n0 = await mark();
  await js('__previewTimerTest.callback()');
  tx = await txWait(n0, t => t.some(x => /^TX Preview keep-alive:/.test(x)));
  check('keep-alive sends the confirmed type-91 frame', tx.length === 1 && tx[0] === 'TX Preview keep-alive: 06 C0 08 03 5B 00 00 00', JSON.stringify(tx));
  await checkSoon('keep-alive type-92 response is acknowledged', '__ui.logs.some(l => l.text === "Live preview keep-alive acknowledged.")');
  n0 = await mark();
  const stopResult = await js('__stopCapturePreview()');
  await settle();
  tx = await txSince(n0);
  check('stopping preview sends type 148 and receives confirmation', stopResult === true && tx.some(t => /^TX Stop capture preview: .* 94 00 00 00$/.test(t)) && await js('__ui.logs.some(l => /Capture preview stop confirmed/.test(l.text))'), JSON.stringify(tx));
  check('stopping preview clears the keep-alive timer', await js('__previewTimerTest.cleared && !__ui.previewing && !__ui.previewBusy'));
  await js('__previewTimerTest.callback()'); await settle();
  check('a stopped preview does not send another keep-alive', !(await txSince(n0)).some(t => /^TX Preview keep-alive:/.test(t)));
  await js('window.setInterval = __previewTimerTest.originalSetInterval; window.clearInterval = __previewTimerTest.originalClearInterval; delete window.__previewTimerTest');

  // ---------------------------------------------------------------- streamed transfers: one at a time
  check('MD5 for the 150/15 messages matches the reference (empty, "abc")', (await js('NanoTransfer.md5Hex(new Uint8Array()) + " " + NanoTransfer.md5Hex(new TextEncoder().encode("abc"))')) === 'd41d8cd98f00b204e9800998ecf8427e 900150983cd24fb0d6963f7d28e17f72');
  n0 = await mark();
  const mutex = await js(`(async () => {
    const meta = ${JSON.stringify(previewMeta)};
    const preview = NanoTransfer.previewCapture({ cns: new Uint8Array(3000), meta });
    const busy = NanoTransfer.busy;
    let err = '';
    try { await NanoTransfer.downloadImpulseResponse({ wav: new Uint8Array(64), meta: { name: 'Mutex IR', productId: '00000000-0000-4000-8000-000000000003', filename: 'Mutex IR.wav' } }); }
    catch (e) { err = e.message; }
    const r = await preview;
    const stop = await NanoTransfer.stopAudition('capture');
    return { busy, err, ok: r.ok, stopped: stop.ok, after: NanoTransfer.busy };
  })()`);
  tx = await txWait(n0, t => t.some(x => /^TX Stop capture preview/.test(x)));
  check('stream mutex: a Cloud IR (15) is refused while a capture preview (150) streams; the 150 completes', mutex.busy === 'capture preview' && /Another transfer to the pedal is still running/.test(mutex.err) && mutex.ok && mutex.stopped && mutex.after === '' && !tx.some(t => /Cloud IR download/.test(t)) && (() => { const parts = tx.filter(t => /^TX Capture preview "Test Preview" \d+\/\d+:/.test(t)); const m = parts.length && /\/(\d+):/.exec(parts[0]); return parts.length > 1 && m && Number(m[1]) === parts.length; })(), JSON.stringify(mutex) + ' ' + JSON.stringify(tx.map(t => t.slice(0, 50))));

  // ---------------------------------------------------------------- Cloud IR checks in the shell (src/cloud-ir.js), no network
  {
    const cloudIR = require('../src/cloud-ir');
    const wavOf = ({ format = 3, channels = 1, rate = 48000, bits = 32, data = 16, fmt = true, extensible = false, cut = 0, riff = 'RIFF' } = {}) => {
      const fmtLen = extensible ? 40 : 16;
      const chunks = [];
      if (fmt) {
        const f = Buffer.alloc(8 + fmtLen);
        f.write('fmt ', 0); f.writeUInt32LE(fmtLen, 4);
        f.writeUInt16LE(extensible ? 0xFFFE : format, 8); f.writeUInt16LE(channels, 10); f.writeUInt32LE(rate, 12);
        f.writeUInt32LE(rate * channels * bits / 8, 16); f.writeUInt16LE(channels * bits / 8, 20); f.writeUInt16LE(bits, 22);
        if (extensible) { f.writeUInt16LE(22, 24); f.writeUInt16LE(format, 32); }
        chunks.push(f);
      }
      if (data) { const d = Buffer.alloc(8 + data); d.write('data', 0); d.writeUInt32LE(data + cut, 4); chunks.push(d); }
      else { const l = Buffer.alloc(8 + 28); l.write('LIST', 0); l.writeUInt32LE(28, 4); chunks.push(l); }
      const body = Buffer.concat(chunks);
      const head = Buffer.alloc(12); head.write(riff, 0); head.writeUInt32LE(body.length + 4, 4); head.write('WAVE', 8);
      return Buffer.concat([head, body]);
    };
    const why = (opts) => { try { cloudIR.checkWav(wavOf(opts)); return 'ok'; } catch (e) { return e.message; } };
    check('Cloud IR check: a mono 48 kHz float WAV (the traced kind) passes', why() === 'ok', why());
    check('Cloud IR check: 24-bit PCM stereo at 44.1 kHz and WAVE_FORMAT_EXTENSIBLE float pass', why({ format: 1, bits: 24, channels: 2, rate: 44100 }) === 'ok' && why({ extensible: true }) === 'ok', why({ format: 1, bits: 24, channels: 2, rate: 44100 }) + ' / ' + why({ extensible: true }));
    check('Cloud IR check: a compressed WAV (format 2) is refused with the reason', /not PCM or floating-point audio \(WAV format 2\)/.test(why({ format: 2, bits: 16 })), why({ format: 2, bits: 16 }));
    check('Cloud IR check: 6 channels are refused', /6 channels; the pedal takes mono or stereo/.test(why({ channels: 6 })), why({ channels: 6 }));
    check('Cloud IR check: a 4 kHz or 384 kHz sample rate is refused', /sample rate \(4000 Hz\)/.test(why({ rate: 4000 })) && /384000 Hz/.test(why({ rate: 384000 })), why({ rate: 4000 }));
    check('Cloud IR check: 8-bit PCM is refused', /8-bit PCM samples/.test(why({ format: 1, bits: 8 })), why({ format: 1, bits: 8 }));
    check('Cloud IR check: no format chunk, no audio, a cut-short chunk or not RIFF are refused', /no format chunk/.test(why({ fmt: false, data: 64 })) && /no audio data/.test(why({ data: 0 })) && /cut short/.test(why({ cut: 100 })) && /not a WAV file/.test(why({ riff: 'RIFX' })), [why({ fmt: false, data: 64 }), why({ data: 0 }), why({ cut: 100 }), why({ riff: 'RIFX' })].join(' / '));
    const big = (() => { try { cloudIR.decodeIRPayload('A'.repeat(1500000)); return 'ok'; } catch (e) { return e.message; } })();
    check('Cloud IR check: a payload over 1 MB is refused before decoding', /larger than 1 MB/.test(big) && cloudIR.decodeIRPayload(wavOf().toString('base64')).length === wavOf().length, big);
  }

  // ---------------------------------------------------------------- Cortex Cloud IR → the pedal's library (15 → 16), and deleting it (82 → 83)
  // A minimal valid WAV: RIFF/WAVE, fmt (float, mono, 48 kHz), 4 samples.
  const wav = (() => {
    const b = Buffer.alloc(44 + 16);
    b.write('RIFF', 0); b.writeUInt32LE(b.length - 8, 4); b.write('WAVE', 8); b.write('fmt ', 12); b.writeUInt32LE(16, 16);
    b.writeUInt16LE(3, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(48000, 24); b.writeUInt32LE(48000 * 4, 28); b.writeUInt16LE(4, 32); b.writeUInt16LE(32, 34);
    b.write('data', 36); b.writeUInt32LE(16, 40);
    return b.toString('base64');
  })();
  const irMeta = { name: 'Demo Cloud IR', productId: '00000000-0000-4000-8000-000000000004', filename: 'Demo Cloud IR.wav' };
  n0 = await mark();
  await js(`window.__irDone = __receiveCloudIR({ wav: ${JSON.stringify(wav)}, meta: ${JSON.stringify(irMeta)} }); 0`);
  await checkSoon('a Cloud IR asks for confirmation first', '!!document.querySelector(".modal") && /Send Demo Cloud IR to the pedal/.test(document.querySelector(".modal h2").textContent)');
  await key('Return');
  tx = await txWait(n0, t => t.some(x => /^TX Cloud IR download/.test(x)));
  const irOutcome = await js('window.__irDone');
  check('the IR goes out as one type-15 message and the (demo) pedal adds it (16), then the library is read again', tx.some(t => /^TX Cloud IR download "Demo Cloud IR" 1\/1: [0-9A-F]{2} C0 08 06 1A .* 0F 00 00 00$/.test(t)) && irOutcome.ok && irOutcome.refreshed && irOutcome.index === 1 && tx.some(t => /^TX Library content request/.test(t)) && await js('state.library.irUser.some(x => x.name === "Demo Cloud IR" && x.index === 1)'), JSON.stringify(irOutcome) + ' ' + JSON.stringify(tx.map(t => t.slice(0, 60))));
  n0 = await mark();
  await js(`window.__irAgain = null; __receiveCloudIR({ wav: ${JSON.stringify(wav)}, meta: ${JSON.stringify(irMeta)} }).then(r => { window.__irAgain = r; }); 0`);
  await waitFor('!!window.__irAgain || !!document.querySelector(".modal")');
  if (await js('!!document.querySelector(".modal")')) { await key('Escape'); await waitFor('!!window.__irAgain'); }
  const irAgain = await js('window.__irAgain');
  await settle();
  check('sending it again finds it on the pedal by name and sends nothing', irAgain.alreadyOnNano === true && await js('!document.querySelector(".modal")') && !(await txSince(n0)).some(t => /Cloud IR download/.test(t)), JSON.stringify(irAgain));

  // Delete it again: right-click → Delete…; the library is read again right before the 82, which carries the user index and name.
  await key('5'); await frame();
  const userRow = '[...document.querySelectorAll(".cab-library-section .library-row")].find(r => r.querySelector(".library-item span")?.textContent === "Demo Cloud IR")';
  await waitFor(`!!(${userRow})`);
  await js('state.irNames.set(5, "Demo Cloud IR"); render()'); await frame();
  await js(`(() => { const r = ${userRow}; r.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 200, clientY: 300 })); })()`);
  await waitFor('!!document.querySelector(".ctx")');
  await js(ctxItem('Delete') + '.click()');
  await checkSoon('Delete asks first and says an IR slot holds that IR', '!!document.querySelector(".modal") && /Delete IR “Demo Cloud IR” from the pedal/.test(document.querySelector(".modal h2").textContent) && /IR slot 5/.test(document.querySelector(".modal").textContent)', () => js('document.querySelector(".modal")?.textContent'));
  n0 = await mark();
  await key('Return');
  tx = (await txWait(n0, t => t.some(x => /^TX Delete IR/.test(x)))).filter(t => /^TX (Library content request|Delete IR)/.test(t));
  const del82 = frameHex([0x08, 0x02, 0x22, 2 + 2 + utf8('Demo Cloud IR').length, 0x08, 0x01, 0x12, utf8('Demo Cloud IR').length, ...utf8('Demo Cloud IR')], 82);
  check('IR delete: the library is read right before, then 82 carries the user index and name (exact bytes)', tx.length >= 2 && /^TX Library content request/.test(tx[0]) && tx[1] === 'TX Delete IR Demo Cloud IR: ' + del82, JSON.stringify(tx) + ' expected ' + del82);
  await checkSoon('the (demo) pedal confirms (83) and the IR is gone from the list', async () => (await toastText()) === 'Demo Cloud IR deleted from the pedal IR library.' && await js('!state.library.irUser.some(x => x.name === "Demo Cloud IR")'));
  await js('state.irNames.set(5, "212 Blue"); render()'); await settle();

  // ---------------------------------------------------------------- IR audition (158 → 159), and every audition stops before Save or a switch
  await waitFor('document.querySelectorAll(".cab-library-section .library-preview").length >= 6');
  const firstPreview = '.cab-library-section .library-row .library-preview';
  n0 = await mark();
  await click(firstPreview);
  tx = await txWait(n0, t => t.some(x => /^TX Preview IR/.test(x)));
  const play412 = frameHex([0x1A, 4 + utf8('412 V30').length, 0x08, 0x00, 0x12, utf8('412 V30').length, ...utf8('412 V30'), 0x40, 0x01], 158);
  check('previewing a factory cab sends 158 with the record in field 3 (exact bytes), nothing else', tx.length === 1 && tx[0] === 'TX Preview IR "412 V30": ' + play412, JSON.stringify(tx));
  await checkSoon('the (demo) pedal accepts it (159): the row plays, the keep-alive runs', async () => await js('!!document.querySelector(".cab-library-section .library-row.previewing .library-preview.playing")') && await js(`__ui.logs.some(l => l.seq > ${n0} && /Live preview keep-alive started/.test(l.text))`));
  const userPlay = await js('hex(__irPreviewRequest({ kind: "irUser", index: 0, name: "OwnHammer 412 Mix" }))');
  check('a user IR goes in field 4 instead (exact bytes)', userPlay === frameHex([0x22, 4 + utf8('OwnHammer 412 Mix').length, 0x08, 0x00, 0x12, utf8('OwnHammer 412 Mix').length, ...utf8('OwnHammer 412 Mix'), 0x40, 0x01], 158), userPlay);
  // Save while it plays: the stop (148 with field 4 = 0, confirmed by a 149 with the same transaction) goes first.
  await js('state.presetDirty = false; document.activeElement.blur(); render()');
  n0 = await mark();
  await key('s', [MOD]);
  tx = (await txWait(n0, t => t.some(x => /^TX save preset/.test(x)))).filter(t => /^TX (Stop IR preview|save preset|Preview keep-alive)/.test(t));
  check('Save during an IR audition sends the stop first (148 {2:tx 4:0}), then saves', tx.length === 2 && /^TX Stop IR preview: [0-9A-F]{2} C0 10 ([0-9A-F]{2} )+20 00 94 00 00 00$/.test(tx[0]) && /^TX save preset/.test(tx[1]), JSON.stringify(tx));
  await checkSoon('… the audition is over: row back to Play, keep-alive stopped', async () => await js('!document.querySelector(".library-preview.playing")') && await js(`__ui.logs.some(l => l.seq > ${n0} && /Live preview keep-alive stopped/.test(l.text))`));
  await settle();
  // The pedal doesn't confirm the stop: Save and a preset switch are refused and the audition stays shown as playing.
  n0 = await mark();
  await click(firstPreview);
  await checkSoon('previewing again', '!!document.querySelector(".library-preview.playing")');
  await js('__demo.hooks.refuseStop = true; state.presetDirty = false; render()');
  n0 = await mark();
  await key('s', [MOD]);
  await txWait(n0, t => t.some(x => /^TX Stop IR preview/.test(x)));
  check('a refused stop refuses Save: nothing saved, the IR still shows as playing, the user is told', !(await txSince(n0)).some(t => /^TX save preset/.test(t)) && await js('!!document.querySelector(".library-preview.playing")') && /did not confirm stopping the preview, so Save did not happen/.test(await toastText()), (await toastText()) + ' ' + JSON.stringify(await txSince(n0)));
  const presetBefore = await js('state.selectedPreset');
  const otherPreset = presetBefore === 1 ? 2 : 1;
  n0 = await mark();
  await click(`.preset-row[data-n="${otherPreset}"]`);
  await txWait(n0, t => t.some(x => /^TX Stop IR preview/.test(x)));
  check('… and refuses a preset switch: no 29 sent, still on the same preset', !(await txSince(n0)).some(t => /^TX Preset change/.test(t)) && (await js('state.selectedPreset')) === presetBefore && /the preset switch did not happen/.test(await toastText()), (await toastText()) + ' ' + JSON.stringify(await txSince(n0)));
  await js('__demo.hooks.refuseStop = false');
  n0 = await mark();
  await click(`.preset-row[data-n="${otherPreset}"]`);
  tx = (await txWait(n0, t => t.some(x => /^TX Preset change/.test(x)))).filter(t => /^TX (Stop IR preview|Preset change \d)/.test(t));
  check('once the pedal confirms, the switch goes ahead: stop first, then the preset change', tx.length === 2 && /^TX Stop IR preview/.test(tx[0]) && /^TX Preset change \d+:/.test(tx[1]) && (await js('state.selectedPreset')) === otherPreset, JSON.stringify(tx));
  await settle();
  // A preset change on the pedal itself (footswitch) during an audition: it is stopped and forgotten.
  await click(firstPreview);
  await checkSoon('previewing once more', '!!document.querySelector(".library-preview.playing")');
  n0 = await mark();
  await js('window.onC305({ target: { value: { buffer: buildFrame([0x18, 0x00, 0x20, state.selectedPreset - 1], MSG.SetPresetSlotsRequest).buffer } } })');
  tx = await txWait(n0, t => t.some(x => /^TX Stop IR preview/.test(x)));
  await checkSoon('a footswitch preset change ends the audition (stop sent, keep-alive off, row back to Play)', async () => tx.some(t => /^TX Preset change ack/.test(t)) && await js('!document.querySelector(".library-preview.playing")') && await js(`__ui.logs.some(l => l.seq > ${n0} && /Live preview keep-alive stopped/.test(l.text))`), () => JSON.stringify(tx));
  await settle();
  // Capture preview: a refused stop keeps it honest (still previewing) and the toolbar shows Stop Preview with the error.
  n0 = await mark();
  check('capture preview starts', (await js(`__previewCapture({ cns: [1, 2, 3, 4], meta: ${JSON.stringify(previewMeta)} })`)) === true && await js('__previewToolbar().active && __previewToolbar().phase === "active"'));
  await js('__demo.hooks.refuseStop = true');
  const refusedStop = await js('__stopCapturePreview()');
  check('a refused capture-preview stop leaves it previewing and the toolbar on Stop Preview, with the reason', refusedStop === false && await js('__ui.previewing && !__ui.previewBusy && __previewToolbar().active && __previewToolbar().phase === "active" && /did not confirm/.test(__previewToolbar().error)'), JSON.stringify(await js('__previewToolbar()')));
  await js('__demo.hooks.refuseStop = false');
  check('a confirmed stop sets the toolbar back to idle', (await js('__stopCapturePreview()')) === true && await js('!__ui.previewing && !__previewToolbar().active && __previewToolbar().phase === "idle"'), JSON.stringify(await js('__previewToolbar()')));
  await key('4'); await frame(); await settle();

  // ---------------------------------------------------------------- after a capture preview stops, the state is read again
  // While the pedal plays a preview its state names the previewed capture; the native edition kept showing that name
  // after the stop until the next state read (seen on the pedal, 2026-10-24). The demo pedal reports it the same way.
  const nodeModel = (k) => js(`document.querySelector('[data-fk="node-${k}"] .model')?.textContent || ''`);
  const ownCapture = await nodeModel('capture');
  check('a capture preview starts (re-read)', (await js(`__previewCapture({ cns: [1, 2, 3, 4], meta: ${JSON.stringify(previewMeta)} })`)) === true && ownCapture !== '' && ownCapture !== 'Test Preview', ownCapture);
  n0 = await mark();
  await js('window.onC305({ target: { value: { buffer: buildFrame([0x08, 0x01], 31).buffer } } })');   // "something changed": one state read
  await txWait(n0, t => t.some(x => /^TX Current preset state request/.test(x)));
  await checkSoon('during a preview a state read names the previewed capture (as the pedal reports it)', async () => (await nodeModel('capture')) === 'Test Preview', async () => await nodeModel('capture'));
  await js('__demo.hooks.refuseStop = true');
  n0 = await mark();
  check('a refused stop (re-read)', (await js('__stopCapturePreview({ quiet: true })')) === false);
  await settle();
  check('… reads nothing: the preview may still be playing', !(await txSince(n0)).some(t => /^TX Current preset state request/.test(t)) && (await nodeModel('capture')) === 'Test Preview', JSON.stringify(await txSince(n0)));
  await js('__demo.hooks.refuseStop = false');
  n0 = await mark();
  check('stopping the preview (re-read)', (await js('__stopCapturePreview()')) === true);
  tx = (await txWait(n0, t => t.some(x => /^TX Current preset state request/.test(x)))).filter(t => /^TX (Stop capture preview|Current preset state request)/.test(t));
  const confirmedAt = await js(`(__ui.logs.find(l => l.seq > ${n0} && /^Capture preview stop confirmed/.test(l.text)) || {}).seq || 0`);
  const readAt = await js(`(__ui.logs.find(l => l.seq > ${n0} && /^TX Current preset state request/.test(l.text)) || {}).seq || 0`);
  check('after a confirmed capture-preview stop the state is read again: 148, the 149, then one state request', tx.length === 2 && /^TX Stop capture preview/.test(tx[0]) && /^TX Current preset state request: 0C C0 08 03 18 01 20 01 28 01 01 00 00 00$/.test(tx[1]) && confirmedAt > 0 && readAt > confirmedAt, JSON.stringify(tx) + ' ' + confirmedAt + '/' + readAt);
  check('… and the chain shows the preset\'s own capture again, not the previewed one', (await nodeModel('capture')) === ownCapture, await nodeModel('capture'));
  await settle();

  // ---------------------------------------------------------------- quitting during an audition (src/quit-guard.js)
  // The shell's guard with the real page: the page reports whether anything is auditioned (nanoShell.auditionState;
  // here __auditionShown()), and the guard runs __stopAuditionsForQuit() as main does with executeJavaScript.
  {
    const { createQuitGuard, QUIT_CAP_MS, QUIT_LINES } = require('../src/quit-guard');
    const quitEvent = () => ({ prevented: false, preventDefault() { this.prevented = true; } });
    const makeGuard = (opts = {}) => {
      const g = { quits: 0, lines: [], shown: false, t0: 0, quitAt: 0, nexts: 0 };
      g.guard = createQuitGuard({
        isAuditioning: () => g.shown,
        stopAuditions: opts.stop || (() => js('__stopAuditionsForQuit()')),
        quit: () => { g.quits++; g.quitAt = Date.now(); },
        log: (line) => g.lines.push(line),
        ...(opts.capMs ? { capMs: opts.capMs } : {}),
      });
      g.sync = async () => { g.shown = await js('__auditionShown()'); return g.shown; };
      g.quit = () => { g.t0 = Date.now(); const e = quitEvent(); g.guard.intercept(e); return e; };
      return g;
    };
    check('the quit guard waits at most 1.5 s', QUIT_CAP_MS === 1500);
    check('quit lines, word for word the native edition\'s: "Quit: stopped the preview first (the pedal confirmed in N ms).", "Quit: the pedal did not confirm stopping the preview; quitting anyway.", "Quit: the pedal did not answer the preview stop within 1.5 s; quitting anyway."',
      QUIT_LINES.stopped(42.4) === 'Quit: stopped the preview first (the pedal confirmed in 42 ms).' && QUIT_LINES.notConfirmed === 'Quit: the pedal did not confirm stopping the preview; quitting anyway.' && QUIT_LINES.timedOut(QUIT_CAP_MS) === 'Quit: the pedal did not answer the preview stop within 1.5 s; quitting anyway.');
    const stoppedLine = (lines) => lines.length === 1 && /^Quit: stopped the preview first \(the pedal confirmed in \d+ ms\)\.$/.test(lines[0]);
    let g = makeGuard();
    n0 = await mark();
    await g.sync();
    let e = g.quit();
    check('quitting with nothing auditioned is not held (no stop, no line)', !g.shown && !e.prevented && g.quits === 0 && g.lines.length === 0 && (await txSince(n0)).length === 0);

    // A Live Preview playing: the quit waits for the stop and the pedal's confirmation, then quits once.
    check('a capture preview starts (quit)', (await js(`__previewCapture({ cns: [1, 2, 3, 4], meta: ${JSON.stringify(previewMeta)} })`)) === true);
    check('… and the page has told the shell that something is auditioned', await g.sync());
    n0 = await mark();
    e = g.quit();
    const again = quitEvent(); g.guard.intercept(again);   // ⌘Q again, or the window's close that follows
    check('quitting during a Live Preview is held (and so is a second quit or the window close meanwhile)', e.prevented && again.prevented && g.quits === 0);
    await waitFor(() => g.quits > 0, { timeout: 4000 });
    tx = await txWait(n0, t => t.some(x => /^TX Stop capture preview/.test(x)));
    check('… the page sends the stop (148) once, the pedal confirms (149), then the app quits, once', g.quits === 1 && tx.filter(t => /^TX Stop capture preview: .* 94 00 00 00$/.test(t)).length === 1 && await js(`__ui.logs.some(l => l.seq > ${n0} && /^Capture preview stop confirmed/.test(l.text))`) && g.quitAt - g.t0 < QUIT_CAP_MS, JSON.stringify(tx) + ' ' + (g.quitAt - g.t0) + ' ms');
    check('… with one Activity line: "Quit: stopped the preview first (the pedal confirmed in N ms)."', stoppedLine(g.lines), JSON.stringify(g.lines));
    check('… no state read on the way out, the keep-alive stopped, nothing auditioned any more', !tx.some(t => /^TX Current preset state request/.test(t)) && await js(`!__ui.previewing && !__ui.previewBusy && __ui.logs.some(l => l.seq > ${n0} && /Live preview keep-alive stopped/.test(l.text))`) && !(await g.sync()), JSON.stringify(tx));
    e = g.quit();
    check('once it has run, the next quit goes through', !e.prevented && g.quits === 1);

    // A library IR audition: the IR stop (148 with field 4).
    g = makeGuard();
    check('an IR audition starts (quit)', (await js('__previewIR({ kind: "irFactory", index: 0, name: "412 V30" })')) === true && await g.sync());
    n0 = await mark();
    e = g.quit();
    await waitFor(() => g.quits > 0, { timeout: 4000 });
    tx = await txWait(n0, t => t.some(x => /^TX Stop IR preview/.test(x)));
    check('quitting during an IR audition sends the IR stop (148 {2:tx 4:0}) and quits after the confirmation', e.prevented && g.quits === 1 && tx.filter(t => /^TX Stop IR preview: [0-9A-F]{2} C0 10 ([0-9A-F]{2} )+20 00 94 00 00 00$/.test(t)).length === 1 && stoppedLine(g.lines) && await js('!document.querySelector(".library-preview.playing")'), JSON.stringify(tx) + ' ' + JSON.stringify(g.lines));
    await settle();

    // A pedal that refuses the stop: quit anyway, at once, and say so.
    g = makeGuard();
    await js(`__previewCapture({ cns: [1, 2, 3, 4], meta: ${JSON.stringify(previewMeta)} })`);
    await g.sync();
    await js('__demo.hooks.refuseStop = true');
    e = g.quit();
    await waitFor(() => g.quits > 0, { timeout: 4000 });
    check('a pedal that refuses the stop: the app still quits, without waiting out the 1.5 s, and the line says the pedal did not confirm', e.prevented && g.quits === 1 && g.quitAt - g.t0 < QUIT_CAP_MS && JSON.stringify(g.lines) === JSON.stringify([QUIT_LINES.notConfirmed]), (g.quitAt - g.t0) + ' ms ' + JSON.stringify(g.lines));
    await js('__demo.hooks.refuseStop = false');
    check('(the preview is stopped for real afterwards)', (await js('__stopCapturePreview({ quiet: true })')) === true);
    await settle();

    // A slow pedal: one that answers within 1.5 s is waited for; one that doesn't is not.
    g = makeGuard();
    await js(`__previewCapture({ cns: [1, 2, 3, 4], meta: ${JSON.stringify(previewMeta)} })`);
    await g.sync();
    await js('__demo.hooks.stopDelay = 400');
    e = g.quit();
    await waitFor(() => g.quits > 0, { timeout: 4000 });
    check('a slow pedal (answers after 0.4 s): the quit waits for it, then quits with "Quit: stopped the preview first (the pedal confirmed in N ms)."', e.prevented && g.quits === 1 && g.quitAt - g.t0 >= 380 && g.quitAt - g.t0 < QUIT_CAP_MS && stoppedLine(g.lines) && Number(/in (\d+) ms/.exec(g.lines[0])[1]) >= 380, (g.quitAt - g.t0) + ' ms ' + JSON.stringify(g.lines));
    await settle();
    g = makeGuard();
    await js(`__previewCapture({ cns: [1, 2, 3, 4], meta: ${JSON.stringify(previewMeta)} })`);
    await g.sync();
    await js('__demo.hooks.stopDelay = 2600');
    e = g.quit();
    await waitFor(() => g.quits > 0, { timeout: 4000 });
    check('a pedal that answers after 2.6 s: the app quits at the 1.5 s cap, with "Quit: the pedal did not answer the preview stop within 1.5 s; quitting anyway."', e.prevented && g.quits === 1 && g.quitAt - g.t0 >= QUIT_CAP_MS - 50 && g.quitAt - g.t0 < QUIT_CAP_MS + 1000 && JSON.stringify(g.lines) === JSON.stringify([QUIT_LINES.timedOut(QUIT_CAP_MS)]), (g.quitAt - g.t0) + ' ms ' + JSON.stringify(g.lines));
    await waitFor('!__ui.previewing && !__ui.previewBusy', { timeout: 4000 });
    await js('__demo.hooks.stopDelay = 0');
    check('(that preview ends when the late confirmation arrives)', await js('!__ui.previewing && !__ui.previewBusy'));
    await settle();

    // The page is gone or hung: never blocks quitting.
    g = makeGuard({ stop: () => Promise.reject(new Error('Render frame was disposed before WebFrameMain could be accessed')) });
    g.shown = true;
    e = g.quit();
    await waitFor(() => g.quits > 0, { timeout: 1000 });
    check('the editor page gone (executeJavaScript fails): quits at once, "did not confirm" line', e.prevented && g.quits === 1 && g.quitAt - g.t0 < 300 && JSON.stringify(g.lines) === JSON.stringify([QUIT_LINES.notConfirmed]), (g.quitAt - g.t0) + ' ms');
    g = makeGuard({ stop: () => new Promise(() => {}), capMs: 250 });
    g.shown = true;
    e = g.quit();
    await waitFor(() => g.quits > 0, { timeout: 2000 });
    check('a page that never answers: quits at the cap ("did not answer … within 0.3 s")', e.prevented && g.quits === 1 && g.quitAt - g.t0 >= 240 && JSON.stringify(g.lines) === JSON.stringify(['Quit: the pedal did not answer the preview stop within 0.3 s; quitting anyway.']), (g.quitAt - g.t0) + ' ms');
    g = makeGuard({ stop: () => Promise.resolve({ active: false, ok: true }) });
    g.shown = true;   // the shell thought so, but the page says nothing plays: quit, no line
    g.quit();
    await waitFor(() => g.quits > 0, { timeout: 1000 });
    check('the page says nothing is auditioned after all: quits, no line', g.quits === 1 && g.lines.length === 0);

    // The update modal's Restart: the stop first, then the updater (which quits by itself).
    g = makeGuard();
    await js(`__previewCapture({ cns: [1, 2, 3, 4], meta: ${JSON.stringify(previewMeta)} })`);
    await g.sync();
    n0 = await mark();
    await g.guard.beforeRestart(() => { g.nexts++; });
    tx = await txWait(n0, t => t.some(x => /^TX Stop capture preview/.test(x)));
    e = g.quit();
    check('Restart (update) during an audition: the stop goes first, then the updater runs; its quit is not held again', g.nexts === 1 && g.quits === 0 && !e.prevented && tx.some(t => /^TX Stop capture preview/.test(t)) && stoppedLine(g.lines), JSON.stringify(tx));
    g = makeGuard();
    await g.sync();
    await g.guard.beforeRestart(() => { g.nexts++; });
    check('Restart with nothing auditioned runs the updater at once', g.nexts === 1 && g.lines.length === 0);
    await settle();
  }

  // ---------------------------------------------------------------- write coalescing
  // Deterministic: the first write leaves at once, the next five queue behind it under one key and merge.
  n0 = await mark();
  await js('(async () => { const w = []; for (let i = 0; i < 6; i++) w.push(setAmpKnob("gain", 100 + i)); await Promise.all(w); })()');
  const burst = await txWait(n0, tx => tx.length >= 2);
  check('6 rapid writes to one knob coalesce to first + latest', burst.length === 2 && /Amp gain = 100:/.test(burst[0]) && /Amp gain = 105:/.test(burst[1]), JSON.stringify(burst));
  await js('__ui.sideSig = ""; render()'); await frame();

  // ---------------------------------------------------------------- drawer, shortcuts
  await key('l', [MOD]);
  check('Ctrl/⌘L opens activity', await js('document.getElementById("drawer").classList.contains("open")'));
  await js('document.getElementById("toast").classList.add("show"); document.getElementById("toast").textContent = "Placement check"');
  await stable('JSON.stringify([document.getElementById("toast").getBoundingClientRect(), document.getElementById("drawer").getBoundingClientRect()])');   // both have finished sliding in
  check('toast sits above the open Activity drawer', await js('document.getElementById("toast").getBoundingClientRect().bottom <= document.getElementById("drawer").getBoundingClientRect().top'));
  await shot('10-activity');
  await js('document.getElementById("toast").classList.remove("show")');
  await key('l', [MOD]);
  await js('document.activeElement.blur()');
  await key('?');
  check('? opens shortcuts', await js('!!document.querySelector(".modal .keys")'));
  check('(dev tools on) the shortcuts sheet lists ⌘L', await js('[...document.querySelectorAll(".modal .keys kbd")].some(k => /^(⌘|Ctrl\\+)L$/.test(k.textContent) && k.nextElementSibling.textContent === "Show Bluetooth activity")'));
  check('(dev tools on) the shortcuts sheet lists Record', await js('[...document.querySelectorAll(".modal .keys kbd")].some(k => k.textContent === "Record" && k.nextElementSibling.textContent === "In the status bar: record every packet, then save it as JSON")'));
  check('the shortcuts sheet lists each shortcut once (Settings appears a single time)', await js('(() => { const k = [...document.querySelectorAll(".modal .keys kbd")].map(x => x.textContent + "|" + x.nextElementSibling.textContent); return new Set(k).size === k.length && k.filter(x => x.endsWith("|Settings")).length === 1; })()'));
  check('the shortcuts sheet ends with "Full manual…" pointing at the manual', (await js('(() => { const a = document.querySelector(\'[data-fk="keys-manual"]\'); return a ? a.textContent + "|" + a.href : ""; })()')) === 'Full manual\u2026|' + LINKS.manual);
  await shot('11-shortcuts');
  await key('Escape');

  // ---------------------------------------------------------------- settings
  const settingsOpen = () => js('!!document.querySelector(".modal.settings-modal")');
  await js('document.activeElement.blur()');
  await key(',', [MOD]);
  await checkSoon('Ctrl/⌘, opens Settings', settingsOpen);
  check('Settings has Appearance, Metronome, Connection and Advanced', (await js('[...document.querySelectorAll(".settings h3")].map(h => h.textContent).join("|")')) === 'Appearance|Metronome|Connection|Advanced');
  check('the accent offers the seven Cortex Control colours, Purple selected', (await js('[...document.querySelectorAll(".swatch")].map(b => b.getAttribute("aria-label")).join(",")')) === 'Purple,Teal,Green,Orange,Yellow,Red,Blue' && await js('document.querySelector(".swatch.on").getAttribute("aria-label") === "Purple"'));
  await shot('17-settings');
  await key('Escape');
  await checkSoon('Esc closes Settings', async () => !(await settingsOpen()));
  check('Settings sits in the status bar, left of Shortcuts', await js('document.getElementById("settingsBtn").nextElementSibling.id === "keysBtn" && !!document.getElementById("settingsBtn").closest(".status")'));
  await click('#settingsBtn');
  await checkSoon('the status-bar Settings button opens it', settingsOpen);

  // accent
  const purpleRow = await js('getComputedStyle(document.querySelector(".preset-row.active")).backgroundColor');
  check('active preset row is the old purple by default (#2a2456)', (() => { const c = rgbOf(purpleRow); return !!c && Math.abs(c[0] - 42) <= 6 && Math.abs(c[1] - 36) <= 6 && Math.abs(c[2] - 86) <= 8; })(), purpleRow);
  await click('[data-fk="accent-orange"]');
  await checkSoon('choosing Orange sets --accent on :root', async () => (await js('getComputedStyle(document.documentElement).getPropertyValue("--accent").trim()')) === '#ff7000');
  check('--accent-hi and --focus follow it (lighter shades)', await js('(() => { const s = getComputedStyle(document.documentElement); const h = s.getPropertyValue("--accent-hi").trim(), f = s.getPropertyValue("--focus").trim(); return /^#ff[89a-f][0-9a-f][0-9a-f]{2}$/.test(h) && /^#ff[a-f][0-9a-f][0-9a-f]{2}$/.test(f) && h !== f; })()'), await js('getComputedStyle(document.documentElement).getPropertyValue("--accent-hi") + " " + getComputedStyle(document.documentElement).getPropertyValue("--focus")'));
  check('the choice is stored (settings.accent)', (await js('JSON.parse(localStorage.getItem("settings.accent"))')) === '#ff7000');
  check('Orange shows as selected', await js('document.querySelector(".swatch.on").getAttribute("aria-label") === "Orange"'));
  await key('Escape'); await waitFor(async () => !(await settingsOpen()));
  await js('state.presetDirty = true; render()'); await frame();
  check('the Save button\'s background follows the accent', (await js('getComputedStyle(document.getElementById("saveBtn")).backgroundColor')) === 'rgb(255, 112, 0)', await js('getComputedStyle(document.getElementById("saveBtn")).backgroundColor'));
  check('text on the light accent turns dark for contrast', (await js('getComputedStyle(document.getElementById("saveBtn")).color')) === 'rgb(18, 18, 18)', await js('getComputedStyle(document.getElementById("saveBtn")).color'));
  await shot('18-orange-accent');
  await js('state.presetDirty = false; render()'); await frame();
  const orangeRow = rgbOf(await js('getComputedStyle(document.querySelector(".preset-row.active")).backgroundColor'));
  check('the active preset row colour follows the accent', !!orangeRow && orangeRow[0] > orangeRow[1] && orangeRow[1] > orangeRow[2] && orangeRow[0] > 50, JSON.stringify(orangeRow));
  const orangeNum = rgbOf(await js('getComputedStyle(document.querySelector(".preset-row.active .n")).color'));
  check('the active row number follows it too', !!orangeNum && orangeNum[0] > 240 && orangeNum[2] < orangeNum[1], JSON.stringify(orangeNum));
  const led = rgbOf(await js('getComputedStyle(document.querySelector(".brand .brand-led")).stroke'));
  check('the header mark\'s LED arc follows the accent', !!led && led[0] === 255 && led[2] < 80, JSON.stringify(led));

  // metronome
  await click('#settingsBtn'); await waitFor(settingsOpen);
  check('Connection: reconnect at launch is shown disabled, with the reason, outside the desktop app', await js('document.querySelector(\'[data-fk="set-autoconnect"]\').disabled && /Web Bluetooth/.test(document.querySelector(\'[data-fk="set-pedal"]\').textContent)'));
  const soundRows = () => js('[...document.querySelectorAll(\'[data-fk^="set-snd-"]\')].map(r => r.querySelector(".set-label").textContent + ": " + [...r.querySelector("select").options].map(o => o.textContent).join(",")).join(" | ")');
  check('Metronome → Sounds: Accent, Main beat and Subdivision, each with Click, Woodblock, Low Woodblock, Warm Click, Tick, Beep, Cowbell and Custom sample…',
    (await soundRows()) === ['Accent', 'Main beat', 'Subdivision'].map(l => l + ': Click,Woodblock,Low Woodblock,Warm Click,Tick,Beep,Cowbell,Custom sample…').join(' | ') && (await js('document.querySelector(".set-sub").textContent')) === 'Sounds', await soundRows());
  check('a sound row without a custom sample is just its menu and ▶ (no stray text)', await js('[...document.querySelectorAll(\'[data-fk^="set-snd-"] .set-ctl\')].every(c => c.childNodes.length === 2 && c.children.length === 2 && c.textContent === c.querySelector("select").textContent)'));
  check('outside the desktop app "Custom sample…" is disabled', await js('[...document.querySelectorAll(\'[data-fk^="set-sound-"] option[value=pick]\')].every(o => o.disabled)'));
  await setSel('set-sound-main', 'tick');
  await click('[data-fk="set-play-main"]');
  await checkSoon('▶ plays that role\'s sound', async () => (await js('__metro.state.lastVoice')) === 'tick');
  await setSel('set-sound-main', 'lowWoodblock');
  await click('[data-fk="set-play-main"]');
  await checkSoon('▶ plays Low Woodblock', async () => (await js('__metro.state.lastVoice')) === 'lowWoodblock');
  await setSel('set-sound-main', 'warmClick');
  await click('[data-fk="set-play-main"]');
  await checkSoon('▶ plays Warm Click', async () => (await js('__metro.state.lastVoice')) === 'warmClick');
  check('subdivision pitch ratio is 1.25 (major third)', await M('m.ROLE_MIX.sub.pitch === 1.25'), await M('String(m.ROLE_MIX.sub.pitch)'));
  // Offline render check: peak <= 0.95 across all 7 voices at 48 kHz & 44.1 kHz, >= +6 dB click RMS lift, preserved accent/normal contrast (>= 2.0 dB), lower pitch for new voices, and capped sample normalization.
  const dsp = await js(`(async () => {
    const stats = (buf) => {
      const d = buf.getChannelData(0);
      let sum = 0, peak = 0, zc = 0;
      const z0 = Math.round(buf.sampleRate * 0.012), z1 = Math.min(d.length, Math.round(buf.sampleRate * 0.05));
      for (let i = 0; i < d.length; i++) {
        const x = d[i]; sum += x * x; const a = Math.abs(x); if (a > peak) peak = a;
        if (i > z0 && i < z1 && ((d[i - 1] < 0 && x >= 0) || (d[i - 1] >= 0 && x < 0))) zc++;
      }
      return { rms: Math.sqrt(sum / d.length), peak, zc, finite: Number.isFinite(sum) && Number.isFinite(peak) };
    };
    const oldClick = async (accent) => {
      const ctx = new OfflineAudioContext(1, 12000, 48000);
      const g = ctx.createGain();
      g.gain.setValueAtTime(0.0001, 0);
      g.gain.linearRampToValueAtTime(accent ? 1 : 0.7, 0.002);
      g.gain.exponentialRampToValueAtTime(0.0001, 0.06);
      g.connect(ctx.destination);
      const o = ctx.createOscillator(); o.type = 'square'; o.frequency.setValueAtTime(accent ? 1200 : 800, 0);
      o.connect(g); o.start(0); o.stop(0.07);
      return stats(await ctx.startRendering());
    };
    const voices = {};
    const voices44 = {};
    for (const id of __metro.VOICE_IDS) {
      voices[id] = {
        norm: stats(await __metro.renderVoiceOffline(id, { accent: false, vol: 1, sampleRate: 48000 })),
        acc: stats(await __metro.renderVoiceOffline(id, { accent: true, vol: 1, sampleRate: 48000 })),
      };
      voices44[id] = {
        norm: stats(await __metro.renderVoiceOffline(id, { accent: false, vol: 1, sampleRate: 44100 })),
        acc: stats(await __metro.renderVoiceOffline(id, { accent: true, vol: 1, sampleRate: 44100 })),
      };
    }
    const oc = await oldClick(false), oca = await oldClick(true);
    const liftNorm = 20 * Math.log10(voices.click.norm.rms / oc.rms);
    const liftAcc = 20 * Math.log10(voices.click.acc.rms / oca.rms);
    const contrastClick = 20 * Math.log10(voices.click.acc.rms / voices.click.norm.rms);
    const contrastClick60 = 20 * Math.log10(
      stats(await __metro.renderVoiceOffline('click', { accent: true, vol: 0.6 })).rms /
      stats(await __metro.renderVoiceOffline('click', { accent: false, vol: 0.6 })).rms
    );
    // Quiet buffer peak-normalizes to ~0.95; very quiet (-60 dBFS) caps at +30 dB; near-silence stays untouched.
    const quiet = new AudioBuffer({ numberOfChannels: 1, length: 1000, sampleRate: 48000 });
    quiet.getChannelData(0).fill(0.2);
    const qNorm = __metro.prepSample(quiet).getChannelData(0)[100];
    const veryQuiet = new AudioBuffer({ numberOfChannels: 1, length: 1000, sampleRate: 48000 });
    veryQuiet.getChannelData(0).fill(0.001);
    const vqNorm = __metro.prepSample(veryQuiet).getChannelData(0)[100];
    const silent = new AudioBuffer({ numberOfChannels: 1, length: 1000, sampleRate: 48000 });
    silent.getChannelData(0).fill(0.00001);
    const sNorm = __metro.prepSample(silent).getChannelData(0)[100];
    return { voices, voices44, liftNorm, liftAcc, contrastClick, contrastClick60, qNorm, vqNorm, sNorm, maxGain: __metro.SAMPLE_MAX_GAIN };
  })()`);
  const allBounded = [...Object.values(dsp.voices), ...Object.values(dsp.voices44)].every(v => v.norm.finite && v.acc.finite && v.norm.peak <= 0.95 && v.acc.peak <= 0.95 && v.norm.rms > 0.01);
  check('metronome voice bus keeps all 7 voices bounded at 48 kHz and 44.1 kHz (peak <= 0.95, finite, audible)', allBounded, JSON.stringify({
    r48: Object.fromEntries(Object.entries(dsp.voices).map(([k, v]) => [k, { pN: +v.norm.peak.toFixed(3), pA: +v.acc.peak.toFixed(3), rN: +v.norm.rms.toFixed(3) }])),
    r44: Object.fromEntries(Object.entries(dsp.voices44).map(([k, v]) => [k, { pN: +v.norm.peak.toFixed(3), pA: +v.acc.peak.toFixed(3) }])),
  }));
  check('metronome loudness lift is >= +6 dB RMS on normal and accent click vs old graph', dsp.liftNorm >= 6 && dsp.liftAcc >= 6, `norm=+${dsp.liftNorm.toFixed(1)}dB acc=+${dsp.liftAcc.toFixed(1)}dB`);
  check('metronome preserves accent vs normal contrast (>= 2.0 dB at 100% and 60%)', dsp.contrastClick >= 2.0 && dsp.contrastClick60 >= 2.0, `100%=${dsp.contrastClick.toFixed(2)}dB 60%=${dsp.contrastClick60.toFixed(2)}dB`);
  check('lowWoodblock and warmClick are lower-pitched than woodblock and click', dsp.voices.lowWoodblock.norm.zc < dsp.voices.woodblock.norm.zc && dsp.voices.warmClick.norm.zc < dsp.voices.click.norm.zc, `zc lowWood=${dsp.voices.lowWoodblock.norm.zc} vs wood=${dsp.voices.woodblock.norm.zc}, warm=${dsp.voices.warmClick.norm.zc} vs click=${dsp.voices.click.norm.zc}`);
  check('prepSample peak-normalizes quiet sample to ~0.95, caps gain at +30 dB, and leaves near-silence untouched', Math.abs(dsp.qNorm - 0.95) < 1e-4 && Math.abs(dsp.vqNorm - 0.001 * dsp.maxGain) < 1e-5 && dsp.vqNorm < 0.05 && Math.abs(dsp.sNorm - 0.00001) < 1e-6, `q=${dsp.qNorm} vq=${dsp.vqNorm} s=${dsp.sNorm}`);
  await setSel('set-sound-main', 'woodblock');
  check('each role\'s sound is stored with the metronome settings', await js('(() => { const m = JSON.parse(localStorage.getItem("metronome")); return m.sounds.main === "woodblock" && m.sounds.accent === "click" && m.sounds.sub === "click" && !("sound" in m); })()'));
  await js('{ const b = document.querySelector(\'[data-fk="set-bpm"]\'); b.value = "200"; b.dispatchEvent(new Event("change")); const v = document.querySelector(\'[data-fk="set-volume"]\'); v.value = "0.4"; v.dispatchEvent(new Event("input")); }');
  check('default tempo and volume land in the overlay\'s stored keys', await js('(() => { const m = JSON.parse(localStorage.getItem("metronome")); return m.bpm === 200 && m.volume === 0.4; })()'));
  await click('[data-fk="set-drawer"]');
  check('"Show the Activity drawer at launch" is stored', (await js('JSON.parse(localStorage.getItem("settings.drawerAtLaunch"))')) === true);
  // advanced metronome defaults
  const metroLabels = await js('[...[...document.querySelectorAll(".settings section")].find(x => x.querySelector("h3").textContent === "Metronome").querySelectorAll(".set-label")].map(l => l.textContent)');
  check('Settings → Metronome adds Opens in, Pattern, Subdivision, Count-in and the three levels', ['Opens in', 'Pattern', 'Subdivision', 'Count-in', 'Accent level', 'Main ticks level', 'Subdivisions level'].every(l => metroLabels.includes(l)), metroLabels.join('|'));
  check('Settings shows the levels set in the popover', await js('document.querySelector(\'[data-fk="set-lvl-accent"]\').value === "0.5" && document.querySelector(\'[data-fk="set-lvl-sub"]\').value === "0.25"'));
  check('Opens in defaults to Simple', (await js('document.querySelector(\'[data-fk="set-opens"]\').value')) === 'simple');
  for (const [fk, v] of [['set-opens', 'advanced'], ['set-pattern', '7/8'], ['set-subdiv', '3'], ['set-countin', '2']]) await js(`{ const s = document.querySelector('[data-fk="${fk}"]'); s.value = "${v}"; s.dispatchEvent(new Event("change")); }`);
  await js('{ const r = document.querySelector(\'[data-fk="set-lvl-main"]\'); r.value = "0.8"; r.dispatchEvent(new Event("input")); }');
  check('Settings pattern, subdivision and count-in set the advanced setup', await js('(() => { const m = JSON.parse(localStorage.getItem("metronome")); return m.opensIn === "advanced" && m.adv.beats === 7 && m.adv.note === 8 && m.adv.sub === 3 && m.adv.countIn === 2; })()'));
  check('the Settings level sliders are the same levels (stored)', (await js('JSON.parse(localStorage.getItem("metronome")).levels.main')) === 0.8);
  await key('Escape'); await waitFor(async () => !(await settingsOpen()));
  await js('document.activeElement.blur()');
  await key('n'); await waitFor('__metro.state.open'); await toComputerTab();
  check('the metronome overlay shows the settings (200 BPM, volume 0.4)', await js('document.getElementById("metroBpm").value === "200" && document.getElementById("metroVol").value === "0.4"'));
  check('Settings "Opens in: Advanced" is honoured', await js('__metro.state.mode === "advanced" && !document.getElementById("metroAdv").hidden && document.querySelectorAll(".metro-cell").length === 7'));
  await key(' ');
  await checkSoon('the metronome schedules each role\'s sound (main beats: Woodblock, accents: Click) and still runs',
    '__metro.state.running && __metro.state.count >= 1 && __metro.state.scheduled.some(e => e.role === "accent") && __metro.state.scheduled.some(e => e.role === "normal") && __metro.state.scheduled.every(e => e.sound === ({ accent: "click", normal: "woodblock", soft: "woodblock", sub: "click", mute: null })[e.role])',
    () => js('JSON.stringify({ r: __metro.state.running, c: __metro.state.count, ev: __metro.state.scheduled.slice(0, 8).map(e => e.role + ":" + e.sound) })'));
  await key(' ');
  await checkSoon('and still stops', '!__metro.state.running');
  await key('Escape'); await waitFor('!__metro.state.open');

  // persistence across a reload
  await reloadPage();
  check('the accent survives a reload', (await js('getComputedStyle(document.documentElement).getPropertyValue("--accent").trim()')) === '#ff7000' && (await js('getComputedStyle(document.querySelector(".preset-row.active")).boxShadow')).includes('rgb(255, 112, 0)'));
  check('the sounds and tempo survive a reload', await js('__metro.state.sounds.main === "woodblock" && __metro.state.sounds.accent === "click" && __metro.state.bpm === 200'));
  check('the Activity drawer opens at launch when set', await js('document.getElementById("drawer").classList.contains("open")'));
  check('the advanced setup, levels and Opens in survive a reload', await js('(() => { const s = __metro.state; return s.opensIn === "advanced" && s.adv.pattern.join() === "accent,soft,normal,soft,normal,soft,soft" && s.adv.note === 8 && s.adv.sub === 3 && s.adv.countIn === 2 && s.levels.accent === 0.5 && s.levels.main === 0.8 && s.levels.sub === 0.25; })()'));
  await js('document.activeElement.blur()');
  await key('n'); await waitFor('__metro.state.open'); await toComputerTab();
  await checkSoon('after a reload the overlay opens in Advanced with the remembered pattern', () => js('__metro.state.mode === "advanced" && document.querySelector(\'[data-fk="metro-pattern"]\').value === "7/8" && document.querySelector(\'[data-fk="metro-sub-3"]\').classList.contains("on")'));
  await key('Escape'); await waitFor('!__metro.state.open');
  // back to the defaults for the rest of the run (and the next one)
  await js('__accent.set("#6954ff"); localStorage.removeItem("settings.drawerAtLaunch"); __metro.state.sounds = { accent: "click", main: "click", sub: "click" }; __metro.state.volume = 0.6; __metro.state.opensIn = "simple"; __metro.state.mode = "simple"; __metro.state.adv = __metro.normSetup({}); Object.assign(__metro.state.levels, { accent: 1, main: 1, sub: 1 }); __metro.setBpm(100)');
  await key('l', [MOD]);
  check('Purple restores the original colours', (await js('getComputedStyle(document.documentElement).getPropertyValue("--accent-hi").trim()')) === '#7b68ff' && (await js('getComputedStyle(document.documentElement).getPropertyValue("--on-accent").trim()')) === '#ffffff');

  // ---------------------------------------------------------------- custom metronome samples
  // The shell's side (src/metro-samples.js) with a temporary folder and a stub file dialog. The test carries the page's
  // requests to it as the IPC does: the page's bridge (set through __metro.samples.setBridge, which also runs the
  // launch-time load) queues { op, role }, the pump below answers with the real module, bytes as base64.
  {
    const { createMetroSamples, EXTS, MAX_BYTES } = require('../src/metro-samples');
    const sdir = path.join(OUT, 'metronome-sounds'), srcDir = path.join(OUT, 'sample-sources');
    for (const d of [sdir, srcDir]) fs.rmSync(d, { recursive: true, force: true });
    fs.mkdirSync(srcDir, { recursive: true });
    // Test files, generated here: 16-bit PCM WAV (by default a decaying 1 kHz tone) and 16-bit AIFF (a known ramp).
    const tone = (i, _c, rate) => Math.round(12000 * Math.sin(2 * Math.PI * 1000 * i / rate) * Math.exp(-8 * i / rate));
    const wavBytes = (seconds, channels = 1, rate = 44100, value = tone) => {
      const n = Math.round(seconds * rate), data = Buffer.alloc(n * channels * 2);
      for (let i = 0; i < n; i++) for (let c = 0; c < channels; c++) data.writeInt16LE(value(i, c, rate), (i * channels + c) * 2);
      const h = Buffer.alloc(44);
      h.write('RIFF', 0); h.writeUInt32LE(36 + data.length, 4); h.write('WAVEfmt ', 8); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(channels, 22);
      h.writeUInt32LE(rate, 24); h.writeUInt32LE(rate * channels * 2, 28); h.writeUInt16LE(channels * 2, 32); h.writeUInt16LE(16, 34); h.write('data', 36); h.writeUInt32LE(data.length, 40);
      return Buffer.concat([h, data]);
    };
    const aiffBytes = (seconds, rate = 44100) => {
      const n = Math.round(seconds * rate), data = Buffer.alloc(n * 2);
      for (let i = 0; i < n; i++) data.writeInt16BE(-16000 + (i % 100) * 10, i * 2);
      const comm = Buffer.alloc(26), e = Math.floor(Math.log2(rate));
      comm.write('COMM', 0); comm.writeUInt32BE(18, 4); comm.writeUInt16BE(1, 8); comm.writeUInt32BE(n, 10); comm.writeUInt16BE(16, 14);
      comm.writeUInt16BE(16383 + e, 16); comm.writeBigUInt64BE(BigInt(rate) << BigInt(63 - e), 18);   // the rate as an 80-bit float
      const ssnd = Buffer.alloc(16); ssnd.write('SSND', 0); ssnd.writeUInt32BE(8 + data.length, 4);
      const body = Buffer.concat([Buffer.from('AIFF'), comm, ssnd, data]), form = Buffer.alloc(8);
      form.write('FORM', 0); form.writeUInt32BE(body.length, 4);
      return Buffer.concat([form, body]);
    };
    const source = (name, bytes) => { const f = path.join(srcDir, name); fs.writeFileSync(f, bytes); return f; };
    const stored = () => fs.existsSync(sdir) ? fs.readdirSync(sdir).sort().join(',') : '';
    let nextPick = null;
    const dialogs = [];
    const shell = createMetroSamples({ dir: sdir, choose: async (role, opts) => { dialogs.push({ role, ...opts }); return nextPick; } });
    let pumping = true;
    const pump = (async () => {
      while (pumping) {
        let q = [];
        try { q = await js('typeof __sb === "undefined" ? [] : __sb.q.splice(0)'); } catch { /* reloading */ }
        for (const c of q) {
          const r = await shell.handle(c.op, c.role);
          const out = r && r.bytes ? { ...r, bytes: Buffer.from(r.bytes).toString('base64') } : r;
          try { await js(`__sb.done(${c.id}, ${JSON.stringify(out)})`); } catch { /* reloading */ }
        }
        await sleep(15);
      }
    })();
    // The bridge, as the preload's nanoShell.metroSample would be; resolves to the roles the launch-time load gave up on.
    const connectShell = () => js(`(() => {
      window.__sb = { n: 0, q: [], wait: {}, done(id, r) { if (r && r.bytes) r.bytes = Uint8Array.from(atob(r.bytes), c => c.charCodeAt(0)); this.wait[id](r); delete this.wait[id]; } };
      return __metro.samples.setBridge((op, role) => new Promise((res) => { const id = ++__sb.n; __sb.wait[id] = res; __sb.q.push({ id, op, role }); }));
    })()`);
    // Every buffer the page starts, with the gain it goes through, and every toast.
    const instrument = () => js(`(() => {
      window.__plays = []; window.__toasts = []; window.__cuts = [];
      new MutationObserver(() => __toasts.push(document.getElementById('toast').textContent)).observe(document.getElementById('toast'), { childList: true, characterData: true, subtree: true });
      const P = AudioContext.prototype, make = P.createBufferSource;
      if (P.__wrapped) return; P.__wrapped = true;
      P.createBufferSource = function () {
        const n = make.call(this), connect = n.connect.bind(n), start = n.start.bind(n);
        let gain = null;
        n.connect = (d, ...a) => { if (d instanceof GainNode) gain = d.gain.value; return connect(d, ...a); };
        const stop = n.stop.bind(n), play = { buffer: null, at: 0, gain: null, stop: null };
        n.start = (at, ...a) => { Object.assign(play, { buffer: n.buffer, at, gain }); __plays.push(play); if (__plays.length > 1000) __plays.shift(); return start(at, ...a); };
        n.stop = (t) => { play.stop = t; return stop(t); };
        return n;
      };
      const ramp = AudioParam.prototype.linearRampToValueAtTime;   // a cut is the only ramp to exactly 0
      AudioParam.prototype.linearRampToValueAtTime = function (v, t) { if (v === 0) __cuts.push(t); return ramp.call(this, v, t); };
    })()`);
    const toastNow = () => js('document.getElementById("toast").classList.contains("show") ? document.getElementById("toast").textContent : ""');
    const refusal = () => js('(() => { const m = document.querySelector(\'[data-fk="set-sound-msg"]\'); return m && !m.hidden && m.getClientRects().length ? m.textContent : ""; })()');
    const metroStore = () => js('JSON.parse(localStorage.getItem("metronome") || "{}")');
    const openSet = async () => { await click('#settingsBtn'); await waitFor(settingsOpen); };
    const closeSet = async () => { await key('Escape'); await waitFor(async () => !(await settingsOpen())); };
    const choose = async (role, file) => {   // "Custom sample…" in the role's menu, with the stub dialog answering `file`
      nextPick = file;
      const before = dialogs.length;
      await setSel('set-sound-' + role, 'pick');
      await waitFor(async () => dialogs.length > before && await js(`!document.querySelector('[data-fk="set-sound-${role}"]').disabled`));
      await frame();
    };

    await instrument();
    check('samples: the launch-time load has nothing to do on a fresh install', (await connectShell()).length === 0 && (await js('__toasts.length')) === 0);
    await openSet();
    check('samples: in the desktop app "Custom sample…" is enabled', await js('[...document.querySelectorAll(\'[data-fk^="set-sound-"] option[value=pick]\')].every(o => !o.disabled)'));

    // Pick a WAV for the main beat: copied into the data folder, stored, shown, decoded once and used.
    const clickWav = wavBytes(0.25);
    const clickSrc = source('My Click.wav', clickWav);
    await choose('main', clickSrc);
    await checkSoon('samples: picking a WAV for Main beat copies it to metronome-sounds/main.wav', async () => stored() === 'main.wav' && fs.readFileSync(path.join(sdir, 'main.wav')).equals(clickWav), stored);
    check('samples: the dialog is the shell\'s, for that role, filtered to the audio types', dialogs.length === 1 && dialogs[0].role === 'main' && dialogs[0].title === 'Custom sample: Main beat'
      && JSON.stringify(dialogs[0].filters) === JSON.stringify([{ name: 'Audio', extensions: EXTS }]) && ['wav', 'aif', 'aiff', 'mp3', 'm4a', 'aac', 'flac', 'ogg', 'opus'].every(x => EXTS.includes(x)), JSON.stringify(dialogs[0]));
    check('samples: the choice is stored with the metronome settings (file name only)', JSON.stringify((await metroStore()).samples) === '{"main":{"name":"My Click.wav"}}', JSON.stringify((await metroStore()).samples));
    check('samples: the row shows "Custom", the file name and Reset', await js('(() => { const r = document.querySelector(\'[data-fk="set-snd-main"]\'); return r.querySelector("select").value === "custom" && r.querySelector(\'[data-fk="set-file-main"]\').textContent === "My Click.wav" && r.querySelector(\'[data-fk="set-reset-main"]\').textContent === "Reset"; })()'));
    check('samples: no toast for a sample under 2 s', !/trimmed/.test(await toastNow()), await toastNow());
    check('samples: decoded once into an AudioBuffer (0.25 s, mono)', await js('(() => { const b = __metro.samples.buffers.main; return b instanceof AudioBuffer && Math.abs(b.duration - 0.25) < 0.002 && b.numberOfChannels === 1; })()'));
    check('samples: main and soft beats use it, accents and subdivisions keep their built-in sound', await M('m.soundFor("normal").buffer === m.samples.buffers.main && m.soundFor("soft").buffer === m.samples.buffers.main && m.soundFor("normal").id === "sample" && m.soundFor("accent").id === "click" && m.soundFor("sub").id === "click"'));
    await js('__plays.length = 0');
    await click('[data-fk="set-play-main"]');
    await checkSoon('samples: ▶ plays the sample at the main level and the volume', () => js('__plays.some(p => p.buffer === __metro.samples.buffers.main && Math.abs(p.gain - __metro.state.volume * __metro.state.levels.main) < 1e-6)'), () => js('JSON.stringify(__plays.map(p => p.gain))'));

    // Subdivision too; a long stereo file for the accent is cut to its first 2 s, with a toast, and mixed to mono.
    await choose('sub', source('Sub Tick.wav', wavBytes(0.1)));
    const longHit = wavBytes(3, 2, 48000, (_i, c) => (c ? -8192 : 16384));   // left +0.5, right −0.25
    await choose('accent', source('Long Hit.wav', longHit));
    await checkSoon('samples: a 3 s file is trimmed to 2 s, and says so', async () => (await toastNow()) === '“Long Hit.wav” is trimmed to its first 2 seconds.', toastNow);
    check('samples: stereo is mixed to mono by averaging and peak-normalised to ~0.95 (+0.5 and −0.25 → +0.95), faded out where cut',
      await js('(() => { const b = __metro.samples.buffers.accent, d = b.getChannelData(0); return b.numberOfChannels === 1 && b.length === 96000 && Math.abs(d[1000] - 0.95) < 1e-3 && Math.abs(d[95999]) < 1e-3 && d[95700] > 0.9; })()'),
      await js('(() => { const b = __metro.samples.buffers.accent, d = b.getChannelData(0); return b.numberOfChannels + " ch, " + b.length + ", " + d[1000] + " … " + d[95999]; })()'));
    check('samples: the copy is the whole file', fs.readFileSync(path.join(sdir, 'accent.wav')).equals(longHit), stored());
    await js('document.querySelector(\'[data-fk="set-snd-sub"]\').scrollIntoView({ block: "center" })');
    await shot('metro-samples-settings');
    // Picking a built-in sound while a sample is set drops the sample (and its copy).
    await setSel('set-sound-accent', 'beep');
    await checkSoon('samples: choosing a built-in sound instead deletes the copy', async () => stored() === 'main.wav,sub.wav' && await js('!__metro.samples.buffers.accent && __metro.state.sounds.accent === "beep" && !__metro.state.samples.accent && !document.querySelector(\'[data-fk="set-reset-accent"]\')'), stored);
    await setSel('set-sound-accent', 'click');
    await closeSet();

    // The scheduler plays the samples like the built-ins: same times, the role's level times the volume.
    await js('Object.assign(__metro.state.levels, { accent: 1, main: 0.5, sub: 0.25 }); __metro.state.adv = __metro.normSetup({ beats: 4, pattern: ["accent", "normal", "soft", "normal"], sub: 2 }); __metro.setBpm(240)');
    await js('document.activeElement.blur()');
    await key('n'); await waitFor('__metro.state.open'); await toComputerTab();
    await click('[data-fk="metro-mode-advanced"]');
    await js('__plays.length = 0; __cuts.length = 0');
    await key(' ');
    await waitFor(() => M('s.scheduled.filter(e => e.role === "soft").length >= 2 && s.scheduled.filter(e => e.role === "sub").length >= 8'));
    await key(' '); await waitFor('!__metro.state.running');
    const run = await js(`(() => {
      const B = __metro.samples.buffers, v = __metro.state.volume, ev = __metro.state.scheduled.slice(), plays = __plays.slice();
      const want = { normal: [B.main, v * 0.5], soft: [B.main, v * 0.5 * 0.45], sub: [B.sub, v * 0.25 * 0.5] };
      const bad = [];
      for (const e of ev) {
        if (e.role === 'accent') { if (e.sound !== 'click') bad.push('accent ' + e.sound); continue; }
        const [buf, gain] = want[e.role];
        const p = plays.filter(p => p.buffer === buf && Math.abs(p.at - e.at) < 1e-6);
        if (e.sound !== 'sample' || p.length !== 1 || Math.abs(p[0].gain - gain) > 1e-6) bad.push(e.role + '@' + e.at + ' ' + e.sound + ' ' + p.map(x => x.gain));
      }
      return { n: ev.length, bad };
    })()`);
    check('samples: every main, soft and sub event starts its sample exactly at the scheduled time, at level × volume (soft quieter)', run.n >= 12 && run.bad.length === 0, JSON.stringify(run).slice(0, 300));
    const cuts = await js(`(() => {
      const ev = __metro.state.scheduled.filter(e => e.gain > 0), plays = __plays.slice(), bad = [];
      ev.slice(0, -1).forEach((e, i) => {
        const want = ev[i + 1].at + 0.005;
        if (Math.abs((e.cut || 0) - want) > 1e-9) bad.push(e.role + '@' + e.at + ' cut ' + e.cut);
        if (!__cuts.some(t => Math.abs(t - want) < 1e-9)) bad.push('no fade to 0 at ' + want);
        const p = plays.find(p => Math.abs(p.at - e.at) < 1e-9 && p.buffer && p.buffer.length > 4000);
        if (e.sound === 'sample' && (!p || Math.abs(p.stop - want) > 1e-9)) bad.push(e.role + '@' + e.at + ' stop ' + (p && p.stop));
      });
      return { n: ev.length, bad };
    })()`);
    check('samples: each click, sample or built-in, is cut where the next one starts (5 ms fade; a sample stops there)', cuts.n >= 12 && cuts.bad.length === 0, JSON.stringify(cuts).slice(0, 300));
    await js('Object.assign(__metro.state.levels, { accent: 1, main: 1, sub: 1 }); __metro.state.adv = __metro.normSetup({}); __metro.setBpm(100)');
    await click('[data-fk="metro-mode-simple"]');
    await key('Escape'); await waitFor('!__metro.state.open');

    // Re-picking replaces the copy (an AIFF now: Chromium can't decode it, the page reads it itself).
    await openSet();
    await choose('main', source('Clave.aiff', aiffBytes(0.2)));
    await checkSoon('samples: re-picking overwrites the role\'s copy (main.wav → main.aiff)', async () => stored() === 'main.aiff,sub.wav' && (await js('__metro.state.samples.main.name')) === 'Clave.aiff', stored);
    check('samples: uncompressed AIFF is read (0.2 s at 44.1 kHz, peak-normalised to ~0.95 with exact ratios)', await js('(() => { const b = __metro.samples.buffers.main, d = b.getChannelData(0); return b.sampleRate === 44100 && b.length === 8820 && Math.abs(d[0] + 0.95) < 1e-5 && Math.abs(d[1] + 0.95 * (15990 / 16000)) < 1e-5; })()'),
      await js('(() => { const b = __metro.samples.buffers.main; return b && b.sampleRate + " " + b.length + " " + b.getChannelData(0)[0]; })()'));
    // Rejected files change nothing.
    const unchanged = async () => stored() === 'main.aiff,sub.wav' && await js('__metro.state.samples.main.name === "Clave.aiff" && __metro.samples.buffers.main.length === 8820 && document.querySelector(\'[data-fk="set-sound-main"]\').value === "custom"');
    await js('__toasts.length = 0');
    await choose('main', source('not-audio.mp3', Buffer.from('these are notes, not audio\n'.repeat(40))));
    await checkSoon('samples: a file that isn\'t audio is refused, the reason in a line under the rows', async () => (await refusal()) === '“not-audio.mp3” isn’t audio the metronome can play.', refusal);
    check('samples: … not as a toast, and the current sample stays', await unchanged() && (await js('__toasts.length')) === 0, stored());
    await js('document.querySelector(\'[data-fk="set-sound-msg"]\').scrollIntoView({ block: "center" })');
    await shot('metro-samples-refused');
    const huge = source('huge.wav', Buffer.concat([wavBytes(0.1), Buffer.alloc(MAX_BYTES)]));
    await choose('main', huge);
    await checkSoon('samples: a file over 5 MB is refused with its reason', async () => (await refusal()) === '“huge.wav” is larger than 5 MB.', refusal);
    check('samples: … before it is read, and the current sample stays', MAX_BYTES === 5 * 1024 * 1024 && fs.statSync(huge).size > MAX_BYTES && await unchanged() && (await js('__toasts.length')) === 0, stored());
    await choose('main', null);
    check('samples: cancelling the dialog changes nothing, quietly', await unchanged() && (await js('__toasts.length')) === 0);
    // Reset: back to the built-in sound, the copy deleted.
    await click('[data-fk="set-reset-main"]');
    await checkSoon('samples: Reset returns Main beat to its built-in sound and deletes the copy (and clears the refusal line)', async () => stored() === 'sub.wav' && await M('!s.samples.main && !m.samples.buffers.main && m.soundFor("normal").id === "click"') && !(await refusal())
      && await js('document.querySelector(\'[data-fk="set-sound-main"]\').value === "click" && !document.querySelector(\'[data-fk="set-file-main"]\')'), stored);

    // The shell side only takes a known role and operation; the page never names a path.
    const guards = [await shell.handle('pick', '../../etc/passwd'), await shell.handle('load', 'main/../../x'), await shell.handle('read', 'main'), await shell.handle('save', 'main')];
    check('samples: the shell refuses unknown roles and operations, and a save without a pick', guards.map(g => g.error).join() === 'role,role,op,nothing' && dialogs.every(d => ['accent', 'main', 'sub'].includes(d.role)), JSON.stringify(guards));

    // The copy survives the original moving away.
    await choose('main', clickSrc);
    await waitFor(async () => stored() === 'main.wav,sub.wav');
    await closeSet();
    fs.rmSync(srcDir, { recursive: true, force: true });
    await reloadPage(); await instrument();
    const lost0 = await connectShell();
    check('samples: at launch the copies are decoded (the originals are gone), no toast', lost0.length === 0 && (await js('__toasts.length')) === 0 && await M('m.samples.buffers.main.length === 12000 && m.samples.buffers.sub instanceof AudioBuffer && m.soundFor("normal").id === "sample"'), JSON.stringify(lost0));

    // Missing or broken copies at launch: the built-in sound, one quiet toast, and the setting goes back.
    fs.rmSync(path.join(sdir, 'main.wav'));
    fs.writeFileSync(path.join(sdir, 'sub.wav'), 'not a wave');
    await reloadPage(); await instrument();
    const lost = await connectShell();
    check('samples: a missing and an unreadable copy at launch fall back to the built-in sounds', lost.join() === 'main,sub' && await M('m.soundFor("normal").id === "click" && m.soundFor("sub").id === "click" && Object.keys(s.samples).length === 0') && JSON.stringify((await metroStore()).samples) === '{}', JSON.stringify(lost));
    await waitFor('__toasts.length > 0');
    check('samples: … with one toast', (await js('__toasts.length')) === 1 && (await js('__toasts[0]')) === 'Couldn’t load the custom metronome sounds for Main beat and Subdivision; using the built-in ones.', await js('JSON.stringify(__toasts)'));
    check('samples: … and the broken copy is deleted', stored() === '', stored());
    await reloadPage(); await instrument();
    check('samples: the next launch is quiet', (await connectShell()).length === 0 && (await js('__toasts.length')) === 0);

    pumping = false; await Promise.race([pump, sleep(3000)]);
    await js('delete window.__sb');
    for (const d of [sdir, srcDir]) fs.rmSync(d, { recursive: true, force: true });
  }

  // the Dock / window icon, rendered the way the shell does it
  const { renderAccentIcon } = require('../src/accent-icon');
  const iconDir = path.join(OUT, 'icons');
  fs.rmSync(iconDir, { recursive: true, force: true });
  const ringPixel = (file) => { const img = nativeImage.createFromPath(file); const { width } = img.getSize(); const b = img.toBitmap(); const x = Math.round(width / 2), y = Math.round(width * 212 / 1024); const i = (y * width + x) * 4; return { size: width, rgb: [b[i + 2], b[i + 1], b[i]] }; };
  const orangeIcon = await renderAccentIcon('#FF7000', iconDir);
  const op = ringPixel(orangeIcon);
  check('the accent icon renders the LED ring in the accent (orange)', op.size === 1024 && op.rgb[0] > 200 && op.rgb[1] > 60 && op.rgb[1] < 170 && op.rgb[2] < 80, JSON.stringify(op));
  const pp = ringPixel(await renderAccentIcon('#6954ff', iconDir));
  check('the purple icon keeps the purple ring', pp.rgb[2] > 200 && pp.rgb[0] < 150, JSON.stringify(pp));
  const t0 = Date.now(); const again = await renderAccentIcon('#ff7000', iconDir);
  check('icons are cached per colour', again === orangeIcon && Date.now() - t0 < 100 && fs.readdirSync(iconDir).length === 2, fs.readdirSync(iconDir).join(','));

  // ---------------------------------------------------------------- expression pedal assignments
  // Bodies are the phone app's, byte for byte (trace 2026-10-09, docs/INVESTIGATION.md §10): preset 62 = index 0x3D.
  const expTx = async (n) => (await txSince(n)).filter(t => /^TX Save expression assignments/.test(t)).map(t => t.split(': ').pop());
  const expReads = async (n) => (await txSince(n)).filter(t => /^TX Expression assignments request/.test(t)).map(t => t.split(': ').pop());
  await js('state.presetDirty = false; render()'); await frame();
  await click('.preset-row[data-n="2"]'); await waitFor('state.selectedPreset === 2'); await settle();
  check('the chain has an EXP pill ahead of In', await js('(() => { const p = document.getElementById("expBtn").getBoundingClientRect(), o = document.querySelector(".chain-row .io").getBoundingClientRect(); return p.right < o.left && Math.abs((p.top + p.bottom) / 2 - (o.top + o.bottom) / 2) < 4; })()'));
  await checkSoon('the EXP pill counts preset 2\'s demo assignment', async () => (await js('document.getElementById("expCount").textContent')) === '1');
  n0 = await mark();
  await click('#expBtn');
  await waitFor(async () => (await expReads(n0)).length > 0); await settle();
  check('opening the Expression panel reads the set (60 {1:3 3:1})', (await expReads(n0)).some(h => h === '08 C0 08 03 18 01 3C 00 00 00'), JSON.stringify(await expReads(n0)));
  await waitFor('!!document.querySelector(\'[data-fk="exp-row-range-gain"]\')');
  check('the Expression panel opens in the inspector', (await js('document.querySelector(".insp-head h1").textContent')) === 'Expression pedal' && await js('document.getElementById("expBtn").classList.contains("selected")'));
  check('the panel names the preset', (await js('document.querySelector(".exp-preset").textContent')) === 'Preset 2 \u00b7 JP2C Lead');
  check('the demo Gain sweep is listed with Heel 0% / Toe 100% and its capture', await js('(() => { const r = document.querySelector(\'[data-fk="exp-row-range-gain"]\'); return !!r && r.querySelector(".exp-name").textContent === "Gain" && r.querySelector(".exp-sub").textContent === state.currentCapture.name && document.querySelector(\'[data-fk="exp-heel-gain"] .val\').textContent === "0%" && document.querySelector(\'[data-fk="exp-toe-gain"] .val\').textContent === "100%"; })()'));
  await shot('17-expression');
  check('the Expression row fits the inspector', await js('(() => { const i = document.getElementById("inspector"); return i.scrollWidth <= i.clientWidth + 1; })()'));

  // switching presets re-reads (preset 62 is empty in the demo)
  n0 = await mark();
  await click('.preset-row[data-n="62"]');
  await waitFor(async () => (await expReads(n0)).includes('08 C0 08 03 18 3D 3C 00 00 00')); await settle();
  await waitFor('!!document.querySelector(\'[data-fk="exp-empty"]\')');
  check('switching presets re-reads the assignments (60 {1:3 3:61})', (await expReads(n0)).includes('08 C0 08 03 18 3D 3C 00 00 00'), JSON.stringify(await expReads(n0)));
  check('an empty set shows the empty state', (await js('document.querySelector(\'[data-fk="exp-empty"]\')?.textContent || ""')) === 'No expression assignments. Plug an expression pedal into EXP/MIDI and assign a knob here.');
  check('the panel stays open across the switch', (await js('document.querySelector(".insp-head h1").textContent')) === 'Expression pedal');
  check('the EXP pill count is gone on an empty preset', await js('document.getElementById("expCount").hidden'));
  check('nothing marked dirty yet', await js('document.getElementById("dirtyMark").hidden'));

  const addTarget = async (name) => {
    await click('[data-fk="exp-add"]');
    const i = await waitFor(async () => { const k = await js(`[...document.querySelectorAll('.pop-item')].findIndex(e => e.textContent.startsWith(${JSON.stringify(name)}))`); return k >= 0 ? k + 1 : 0; }) - 1;
    if (i < 0) throw new Error('no Expression target ' + name);
    await click(`.pop-item[data-i="${i}"]`);
  };
  // Every expression edit sends one 62 with the whole set; wait for it and for the writes to settle.
  const expWait = async (n) => { await waitFor(async () => (await expTx(n)).length > 0); await settle(); return expTx(n); };
  n0 = await mark();
  await addTarget('Gain');
  await expWait(n0);
  check('adding a Gain sweep sends exactly the app\'s 62 (gain 0–255)', JSON.stringify(await expTx(n0)) === JSON.stringify(['0F C0 18 3D 22 07 08 00 10 00 18 FF 01 3E 00 00 00']), JSON.stringify(await expTx(n0)));
  await checkSoon('an expression edit marks the preset dirty', '!document.getElementById("dirtyMark").hidden');
  await checkSoon('the demo pedal answers 115 dirty', 'state.presetDirty === true');
  n0 = await mark();
  await addTarget('Bass');
  await expWait(n0);
  check('adding Bass sends the whole set again (gain + bass)', JSON.stringify(await expTx(n0)) === JSON.stringify(['18 C0 18 3D 22 07 08 00 10 00 18 FF 01 2A 07 08 00 10 00 18 FF 01 3E 00 00 00']), JSON.stringify(await expTx(n0)));
  n0 = await mark();
  await drag('[data-fk="exp-toe-bass"] svg', -40);
  const dragTx = await expWait(n0);
  check('dragging a range knob sends one 62 when released', dragTx.length === 1 && /2A 07 08 00 10 00 18 [0-9A-F]{2} /.test(dragTx[0]) && !/2A 07 08 00 10 00 18 FF 01/.test(dragTx[0]), JSON.stringify(dragTx));
  check('the Toe value follows the drag', (await js('state.exp.ranges.bass.max')) < 100, String(await js('state.exp.ranges.bass.max')));
  n0 = await mark();
  await click('[data-fk="exp-invert-range-bass"]');
  await expWait(n0);
  check('Invert sets field 1 of the range', /2A 07 08 01 10 00 18 /.test((await expTx(n0)).pop() || ''), JSON.stringify(await expTx(n0)));
  n0 = await mark();
  await click('[data-fk="exp-target-range-bass"]'); await waitFor('[...document.querySelectorAll(".pop-item")].some(e => e.textContent === "Mid")');
  { const i = await js('[...document.querySelectorAll(".pop-item")].findIndex(e => e.textContent === "Mid")'); await click(`.pop-item[data-i="${i}"]`); }
  await expWait(n0);
  check('the target menu moves the row to Mid, keeping its settings', /^.. C0 18 3D 22 07 08 00 10 00 18 FF 01 32 07 08 01 10 00 18 /.test((await expTx(n0)).pop() || '') && JSON.stringify(await js('__exp.assigned()')) === JSON.stringify(['range-gain', 'range-mid']), JSON.stringify(await expTx(n0)));
  n0 = await mark();
  await addTarget('Capture volume');
  await expWait(n0);
  check('Capture volume shows dB (heel −24.0 dB, toe +12.0 dB)', (await js('document.querySelector(\'[data-fk="exp-heel-level"] .val\').textContent')) === '-24.0 dB' && (await js('document.querySelector(\'[data-fk="exp-toe-level"] .val\').textContent')) === '+12.0 dB');
  check('Capture volume is field 13', /6A 07 08 00 10 00 18 FF 01 3E 00 00 00$/.test((await expTx(n0)).pop() || ''), JSON.stringify(await expTx(n0)));
  await click('[data-fk="exp-remove-range-level"]');
  await click('[data-fk="exp-remove-range-mid"]');
  await addTarget('Bass');
  n0 = await mark();
  await click('[data-fk="exp-remove-range-bass"]');
  await expWait(n0);
  check('Remove sends the set without it', JSON.stringify(await expTx(n0)) === JSON.stringify(['0F C0 18 3D 22 07 08 00 10 00 18 FF 01 3E 00 00 00']), JSON.stringify(await expTx(n0)));
  n0 = await mark();
  await click('[data-fk="exp-clear"]');
  await expWait(n0);
  check('Clear all sends the bare preset index (62 {3:61})', JSON.stringify(await expTx(n0)) === JSON.stringify(['06 C0 18 3D 3E 00 00 00']), JSON.stringify(await expTx(n0)));
  await checkSoon('after Clear all the empty state is back', '!!document.querySelector(\'[data-fk="exp-empty"]\')');
  await checkSoon('a cleared set reports the preset clean again (115)', 'state.presetDirty === false');
  await checkSoon('reverting the expression edits clears the UI dirty state', '!!document.getElementById("dirtyMark").hidden && !!document.getElementById("discardBtn").hidden && !state.presetDirty');
  const revertedPreset = await js('state.selectedPreset');
  await click(`.preset-row[data-n="${revertedPreset + 1}"]`);
  await checkSoon('switching after reverting does not ask for confirmation', async () => (await js('state.selectedPreset')) === revertedPreset + 1 && await js('!document.querySelector(".modal")'));
  await click(`.preset-row[data-n="${revertedPreset}"]`);
  await checkSoon('returning after the clean switch restores the preset', async () => (await js('state.selectedPreset')) === revertedPreset);
  await settle();

  n0 = await mark();
  await addTarget('Capture on/off');
  await expWait(n0);
  check('a Capture bypass defaults to heel-toe 600 ms, as the app sends it', JSON.stringify(await expTx(n0)) === JSON.stringify(['0F C0 18 3D 72 07 0A 05 08 00 10 D8 04 3E 00 00 00']), JSON.stringify(await expTx(n0)));
  await click('[data-fk="exp-remove-bypass-capture"]');
  n0 = await mark();
  await addTarget('Pre FX 2 on/off');
  await click('[data-fk="exp-mode-pre2-switch"]');
  await waitFor(async () => (await expTx(n0)).pop() === '0F C0 18 3D 8A 01 06 12 04 08 00 10 00 3E 00 00 00'); await settle();
  check('Pre FX 2 bypass as a switch sends latch off', (await expTx(n0)).pop() === '0F C0 18 3D 8A 01 06 12 04 08 00 10 00 3E 00 00 00', JSON.stringify(await expTx(n0)));
  n0 = await mark();
  await click('[data-fk="exp-latch-pre2"]');
  await expWait(n0);
  check('the Latch toggle sends the app\'s latch-on body', JSON.stringify(await expTx(n0)) === JSON.stringify(['0F C0 18 3D 8A 01 06 12 04 08 00 10 01 3E 00 00 00']), JSON.stringify(await expTx(n0)));
  await checkSoon('the Latch switch shows On', async () => (await js('document.querySelector(\'[data-fk="exp-latch-pre2"]\').getAttribute("aria-checked")')) === 'true');
  await shot('18-expression-switch');
  await key('b');
  check('B on the Expression panel does nothing (no stage to bypass)', (await js('document.querySelector(".insp-head h1").textContent')) === 'Expression pedal');

  // the demo pedal keeps the set per preset until a reload drops unsaved edits
  await js('state.presetDirty = false; render()'); await frame(); await settle();
  await click('.preset-row[data-n="2"]');
  await checkSoon('preset 2 still has its own Gain sweep', async () => JSON.stringify(await js('__exp.assigned()')) === JSON.stringify(['range-gain']), async () => JSON.stringify(await js('__exp.assigned()')));
  await settle();
  await key('1');
  check('1 leaves the Expression panel for the Gate', (await js('document.querySelector(".insp-head h1").textContent')) === 'Gate');
  n0 = await mark();
  await key('e');
  await waitFor(async () => (await expReads(n0)).length > 0); await settle();
  check('E opens the Expression panel and reads the set', (await js('document.querySelector(".insp-head h1").textContent')) === 'Expression pedal' && (await expReads(n0)).length === 1, JSON.stringify(await expReads(n0)));
  n0 = await mark();
  await js(`document.querySelector('[data-fk="exp-toe-gain"] svg').dispatchEvent(new WheelEvent('wheel', { deltaY: 1, bubbles: true, cancelable: true })); void __nanoAgentUI.doSave(); 0`);
  await waitFor(async () => (await txSince(n0)).some(t => /^TX save preset/.test(t))); await settle();
  const expSave = (await txSince(n0)).map(t => /^TX Save expression/.test(t) ? 'expression' : /^TX save preset/.test(t) ? 'save' : '').filter(Boolean).join();
  check('Save right after a knob was turned: the expression assignment goes out first', expSave === 'expression,save', expSave);
  await key('4');
  // ---------------------------------------------------------------- Settings → Device, capture info
  // Bodies from the phone-app trace 2026-10-09 (docs/INVESTIGATION.md §11).
  const BRIGHT_153 = '0E C0 08 01 20 99 01 75 00 00 C0 C0 43 00 00 00';   // 67 {1:1 4:153 14:-6.0}
  const MUTE_INPUT_ON = '08 C0 08 01 60 01 43 00 00 00';                    // 67 {1:1 12:1} → 66.15
  const MUTE_OUTPUT_ON = '08 C0 08 01 68 01 43 00 00 00';                   // 67 {1:1 13:1} → 66.16
  const val = (fk) => js(`document.querySelector('[data-fk="${fk}"]')?.textContent || ''`);
  await js('document.activeElement.blur()');
  n0 = await mark();
  await click('#settingsBtn'); await waitFor(settingsOpen);
  check('Settings has General, Device and About tabs, General first (there is no AI tab)', (await js('[...document.querySelectorAll(".settings-tabs [role=tab]")].map(b => b.textContent + (b.classList.contains("on") ? "*" : "")).join("|")')) === 'General*|Device|About');
  await settle();
  check('nothing is read from the pedal before the Device tab opens', (await txSince(n0)).length === 0);
  await click('[data-fk="set-tab-device"]');
  let sent = await txWait(n0, tx => tx.some(t => /^TX Read device settings/.test(t)) && tx.some(t => /^TX Read device info/.test(t)));
  check('opening the Device tab reads the settings (65) and the device info (46 with the clock)', sent.some(t => /^TX Read device settings: 06 C0 08 03 41 00 00 00$/.test(t)) && sent.some(t => /^TX Read device info: 0C C0 08 03 18( [0-9A-F]{2}){5} 2E 00 00 00$/.test(t)), JSON.stringify(sent));
  check('the General sections are hidden on the Device tab', await js('document.querySelector(".settings").hidden && !document.querySelector(".dev-page").hidden'));
  await checkSoon('Device: About shows the name, firmware (from the keep-alive 92) and serial', async () => (await val('dev-name')) === 'Neural DSP Nano Cortex' && (await val('dev-firmware')) === '2.3.0+demo' && (await val('dev-serial')) === 'NP00XXXXXX', async () => [await val('dev-name'), await val('dev-firmware'), await val('dev-serial')].join(' / '));
  check('Device: the hash is shortened, the full one in the tooltip', /^[0-9a-f]{8}…[0-9a-f]{6}$/.test(await val('dev-hash')) && (await js('document.querySelector(\'[data-fk="dev-hash"]\').title.length')) === 40);
  await checkSoon('Device: LED brightness reads 153 = 60 %, USB playback −6.0 dB', () => js('document.querySelector(\'[data-fk="dev-brightness"]\').value === "153" && document.querySelector(\'[data-fk="dev-brightness"]\').nextElementSibling.textContent === "60%" && document.querySelector(\'[data-fk="dev-usb-num"]\').value === "-6.0"'));
  check('Device: Raw settings is collapsed and lists the 66 fields', await js('(() => { const d = document.querySelector(\'[data-fk="dev-raw"]\'); return !d.open && /6=153/.test(d.textContent) && /17=-6(?![\\d.])/.test(d.textContent) && /13=129/.test(d.textContent); })()'), await js('document.querySelector(\'[data-fk="dev-raw"]\').textContent'));
  check('Device: no stray text above About', (await js('document.querySelector(".dev-page").firstChild.tagName')) === 'SECTION');
  check('Device: monitoring readback starts unmuted', await js('__dev.settings.muteInput === false && __dev.settings.muteOutput === false && document.querySelector(\'[data-fk="dev-mute-input"]\').getAttribute("aria-checked") === "false" && document.querySelector(\'[data-fk="dev-mute-output"]\').getAttribute("aria-checked") === "false"'));
  check('Device: brightness, USB volume and monitoring switches are editable', (await js('document.querySelectorAll(".dev-page input").length')) === 3 && await js('document.querySelectorAll(".dev-page [role=switch]").length === 2 && document.querySelector(\'[data-fk="dev-mute-input"]\').textContent === "Mute Input" && document.querySelector(\'[data-fk="dev-mute-output"]\').textContent === "Mute Outputs 1L/2R"'));
  await shot('xx-device');
  // brightness by keyboard: one step up and back to 153
  await js('document.querySelector(\'[data-fk="dev-brightness"]\').focus()');
  n0 = await mark();
  await key('Right'); await waitFor(async () => (await txSince(n0)).length >= 1);
  await key('Left');
  sent = await txWait(n0, tx => /LED brightness 153/.test(tx[tx.length - 1] || ''));
  check('LED brightness 154 is sent with the USB volume (67 {4:154 14:-6.0})', /: 0E C0 08 01 20 9A 01 75 00 00 C0 C0 43 00 00 00$/.test(sent[0] || ''), JSON.stringify(sent));
  check('moving LED brightness to 153 sends exactly 08 01 20 99 01 75 00 00 C0 C0', (sent[sent.length - 1] || '').endsWith(': ' + BRIGHT_153) && /LED brightness 153/.test(sent[sent.length - 1]), JSON.stringify(sent));
  check('the % follows the slider', (await js('document.querySelector(\'[data-fk="dev-brightness"]\').nextElementSibling.textContent')) === '60%');
  // USB volume: typed
  n0 = await mark();
  await click('[data-fk="dev-usb-num"]');
  await key('a', [MOD]); await type('-8.2'); await key('Return');
  sent = await txWait(n0);
  await waitFor('document.querySelector(\'[data-fk="dev-usb-num"]\').value === "-8.0"');
  check('typing −8.2 dB rounds to the 0.5 dB step and sends −8.0 (f32 00 00 00 C1)', sent.length === 1 && sent[0].endsWith(': 0E C0 08 01 20 99 01 75 00 00 00 C1 43 00 00 00') && (await js('document.querySelector(\'[data-fk="dev-usb-num"]\').value')) === '-8.0', JSON.stringify(sent));
  check('Enter in the dB field doesn\'t close Settings', await settingsOpen());
  n0 = await mark();
  await key('a', [MOD]); await type('-6'); await key('Return');
  sent = await txWait(n0);
  check('USB playback −6.0 dB sends exactly 08 01 20 99 01 75 00 00 C0 C0', sent.length === 1 && sent[0].endsWith(': ' + BRIGHT_153), JSON.stringify(sent));
  await checkSoon('the slider follows the typed value', async () => (await js('document.querySelector(\'[data-fk="dev-usb"]\').value')) === '-6');
  n0 = await mark();
  await js('{ const r = document.querySelector(\'[data-fk="dev-usb"]\'); for (let i = 1; i <= 10; i++) { r.value = String(-6 - i * 0.5); r.dispatchEvent(new Event("input")); } }');
  sent = await txWait(n0, tx => tx.some(t => t.includes('USB playback -11.0 dB')));
  check('dragging the USB slider coalesces the writes, the last value wins', sent.length >= 1 && sent.length <= 3 && sent[sent.length - 1].includes('USB playback -11.0 dB'), JSON.stringify(sent));
  await checkSoon('the pedal acknowledged every write (68)', async () => (await js('__ui.logs.filter(l => /Device settings confirmed/.test(l.text)).length')) >= 4);
  // read again: the (demo) pedal reports what was written
  n0 = await mark();
  await click('[data-fk="dev-read"]');
  sent = await txWait(n0, tx => tx.length >= 3);
  check('Read again re-sends 65, 46 and the keep-alive 91', sent.length === 3 && /Read device settings/.test(sent[0]) && /Read device info/.test(sent[1]) && /Keep-alive: 06 C0 08 03 5B 00 00 00$/.test(sent[2]), JSON.stringify(sent));
  await checkSoon('the read-back shows the stored values (153, −11.0 dB)', () => js('document.querySelector(\'[data-fk="dev-brightness"]\').value === "153" && document.querySelector(\'[data-fk="dev-usb-num"]\').value === "-11.0"'));

  // Monitoring: one-field writes, ACK-triggered readback, external updates and rapid stale reports.
  await js('state.presetDirty = false; render()'); await frame();
  n0 = await mark();
  await click('[data-fk="dev-mute-input"]');
  sent = await txWait(n0, tx => tx.some(t => t.endsWith(': ' + MUTE_INPUT_ON)));
  check('Mute Input writes only field 12 with an explicit 1', sent.some(t => t.endsWith(': ' + MUTE_INPUT_ON)) && sent.some(t => /^TX Device monitoring: Mute Input ON/.test(t)), JSON.stringify(sent));
  check('Mute Input ACK is logged and does not dirty the preset', await js('__ui.logs.some(l => /Device settings confirmed/.test(l.text)) && state.presetDirty === false'), await js('JSON.stringify({ dirty: state.presetDirty, value: __dev.settings.muteInput })'));
  await checkSoon('Mute Input readback updates the switch', () => js('__dev.settings.muteInput === true && document.querySelector(\'[data-fk="dev-mute-input"]\').getAttribute("aria-checked") === "true"'));
  n0 = await mark();
  await click('[data-fk="dev-mute-output"]');
  sent = await txWait(n0, tx => tx.some(t => t.endsWith(': ' + MUTE_OUTPUT_ON)));
  check('Mute Outputs 1L/2R writes only field 13 with an explicit 1', sent.some(t => t.endsWith(': ' + MUTE_OUTPUT_ON)) && sent.some(t => /^TX Device monitoring: Mute Outputs 1L\/2R ON/.test(t)), JSON.stringify(sent));
  await checkSoon('Mute Outputs 1L/2R readback updates the switch without dirty state', () => js('__dev.settings.muteOutput === true && document.querySelector(\'[data-fk="dev-mute-output"]\').getAttribute("aria-checked") === "true" && state.presetDirty === false'));
  n0 = await mark();
  await click('[data-fk="dev-mute-output"]');
  sent = await txWait(n0, tx => tx.some(t => t.endsWith(': 08 C0 08 01 68 00 43 00 00 00')));
  check('Mute Outputs 1L/2R writes an explicit 0 when turned off', sent.some(t => t.endsWith(': 08 C0 08 01 68 00 43 00 00 00')), JSON.stringify(sent));

  // An unsolicited type-66 report is authoritative when no local write is pending.
  await js('__devDemo.store.muteInput = false; __devDemo.store.muteOutput = false; __devDemo.emitSettings(); 0');
  await checkSoon('external monitoring updates apply to both switches', () => js('__dev.settings.muteInput === false && __dev.settings.muteOutput === false && document.querySelector(\'[data-fk="dev-mute-input"]\').getAttribute("aria-checked") === "false" && document.querySelector(\'[data-fk="dev-mute-output"]\').getAttribute("aria-checked") === "false"'));

  // Two clicks and an older incoming report occur synchronously; the stale report must not block or undo the latest click.
  n0 = await mark();
  await js('(() => { const b = document.querySelector(\'[data-fk="dev-mute-input"]\'); b.click(); __devDemo.store.muteInput = false; __devDemo.emitSettings(); document.querySelector(\'[data-fk="dev-mute-input"]\').click(); })()');
  sent = await txWait(n0, tx => tx.filter(t => /^TX Device monitoring: Mute Input /.test(t)).length >= 2);
  check('rapid Mute Input toggles stay responsive and preserve the latest value', sent.filter(t => /^TX Device monitoring: Mute Input /.test(t)).length === 2 && sent.some(t => t.endsWith(': ' + MUTE_INPUT_ON)) && sent.some(t => t.endsWith(': 08 C0 08 01 60 00 43 00 00 00')) && await js('__dev.settings.muteInput === false && document.querySelector(\'[data-fk="dev-mute-input"]\').getAttribute("aria-checked") === "false"'), JSON.stringify(sent));

  await click('[data-fk="dev-usb-num"]');
  n0 = await txCount();
  await key('a', [MOD]); await type('-6'); await key('Return'); await txWait(n0);
  await key('Escape');
  await checkSoon('Esc closes Settings from the Device tab', async () => !(await settingsOpen()));
  await js('__openSettings("device"); 0');
  await checkSoon('Settings can open straight on the Device tab', () => js('document.querySelector(\'[data-fk="set-tab-device"]\').classList.contains("on") && !!document.querySelector(".dev-page:not([hidden])")'));
  await key('Escape'); await waitFor(async () => !(await settingsOpen())); await settle();

  // ---------------------------------------------------------------- outside links: support, About, manual
  // Every one opens in the default browser: no shell bridge here, so the page calls window.open, which the
  // handler in this file records and denies (the app's handler gives it to shell.openExternal).
  check('the links file matches package.json\'s version', LINKS.version === require('../package.json').version, LINKS.version);
  check('"♥ Support" sits at the right end of the status bar, after Activity', await js('(() => { const b = document.getElementById("supportBtn"); return !!b && b.textContent === "\u2665 Support" && b.previousElementSibling.id === "drawerBtn" && !b.nextElementSibling && b.title === "Support the project on Buy Me a Coffee (opens your browser)"; })()'));
  check('"♥ Support" is styled like the other status-bar buttons (no accent, no fill)', await js(`(() => {
    const s = getComputedStyle(document.getElementById("supportBtn")), k = getComputedStyle(document.getElementById("keysBtn"));
    const acc = getComputedStyle(document.documentElement).getPropertyValue("--accent").trim();
    return s.color === k.color && s.backgroundColor === k.backgroundColor && s.fontWeight === k.fontWeight && s.fontSize === k.fontSize && !s.color.includes(acc) && s.backgroundColor === "rgba(0, 0, 0, 0)"; })()`), await js('JSON.stringify([getComputedStyle(document.getElementById("supportBtn")).color, getComputedStyle(document.getElementById("supportBtn")).backgroundColor])'));
  opened.length = 0;
  n0 = await mark();
  await click('#supportBtn');
  await checkSoon('clicking "♥ Support" opens exactly the Buy Me a Coffee link, outside the app', () => opened.length === 1 && opened[0] === LINKS.support, () => JSON.stringify(opened));
  check('Support sends nothing to the pedal and changes nothing on screen', (await txSince(n0)).length === 0 && await js('!document.querySelector(".modal-bg") && !document.querySelector(".pop")') && BrowserWindow.getAllWindows().length === 1);
  await js('__openSettings("about"); 0');
  await waitFor('!!document.querySelector(\'[data-fk="about-page"]:not([hidden])\')');
  check('Settings → About shows the name and version', (await js('document.querySelector(".about-name")?.textContent')) === 'Nano Cortex Editor ' + LINKS.version && (await js('document.querySelector(\'[data-fk="about-version"]\').textContent')) === LINKS.version);
  check('Settings → About says who made it and carries the trademark note and licence', /Made by AJs Creations/.test(await js('document.querySelector(".about-page").textContent')) && /not affiliated with or endorsed by Neural DSP/.test(await val('about-trademark')) && /MIT/.test(await val('about-license')));
  const aboutLinks = await js('[...document.querySelectorAll(".about-links a")].map(a => a.textContent + "|" + a.href)');
  check('Settings → About links: repository, manual, native edition, Buy me a coffee', JSON.stringify(aboutLinks) === JSON.stringify(['GitHub repository|' + LINKS.repo, 'Manual|' + LINKS.manual, 'Native macOS edition|' + LINKS.mac, 'Buy me a coffee|' + LINKS.support]), JSON.stringify(aboutLinks));
  await shot('xx-settings-about');
  opened.length = 0;
  await click('[data-fk="about-support"]');
  await checkSoon('About → Buy me a coffee opens the link outside the app (Settings stays open)', async () => opened.length === 1 && opened[0] === LINKS.support && await settingsOpen(), () => JSON.stringify(opened));
  opened.length = 0;
  await click('[data-fk="about-manual"]');
  await checkSoon('About → Manual opens the manual', () => opened[0] === LINKS.manual, () => JSON.stringify(opened));
  await key('Escape'); await waitFor(async () => !(await settingsOpen())); await settle();

  // capture info from the slot grid and the chain node
  await click('[data-fk="node-capture"]');
  await rightClick('[data-fk="capslot-1"]');
  check('the capture slot menu offers Info…', await js(ctxItem('Info') + ' && !' + ctxItem('Info') + '.disabled'));
  n0 = await mark();
  await js(ctxItem('Info') + '.click()');
  sent = await txWait(n0);
  check('Info… on slot 1 sends 17 {3:0 5:1} (08 C0 18 00 28 01 11 00 00 00)', sent.length === 1 && sent[0].endsWith(': 08 C0 18 00 28 01 11 00 00 00'), JSON.stringify(sent));
  await waitFor('!!document.querySelector(\'[data-fk="cap-author"]\') && !!document.querySelector(\'[data-fk="cap-tags"] .chip\')');
  await stable('JSON.stringify(document.querySelector(".pop.cap-info")?.getBoundingClientRect())');
  check('capture info is a popover by the slot: Capture 1A, name, author and kind icons', await js('(() => { const p = document.querySelector(".pop.cap-info"), a = document.querySelector(\'[data-fk="capslot-1"]\').getBoundingClientRect(), r = p && p.getBoundingClientRect(); return !!p && p.querySelector(".cap-eyebrow").textContent === "Capture 1A" && p.querySelector(".cap-name").textContent === "Silver Jubilee Ch1" && Math.abs(r.top - a.bottom - 6) < 2; })()') && (await val('cap-author')) === 'by Neural DSP' && await js('!!document.querySelector(\'[data-fk="cap-type"] .kind\') && !!document.querySelector(\'[data-fk="cap-instrument"] .kind\')'), (await val('cap-author')) + ' / ' + (await js('document.querySelector(".cap-kinds")?.textContent')));
  check('capture info shows the tags as chips', (await js('[...document.querySelectorAll(\'[data-fk="cap-tags"] .chip\')].map(c => c.textContent).join(",")')) === 'Marshall,Jubilee,Crunch');
  check('capture info shows the description and the full hash', /slot 1/.test(await val('cap-desc')) && /^[0-9a-f]{8}…[0-9a-f]{6}$/.test(await val('cap-hash')) && (await js('document.querySelector(\'[data-fk="cap-hash"]\').title.length')) === 64 && await js('!!document.querySelector(\'[data-fk="cap-copy"]\')'));
  await shot('xx-capture-info');
  await key('Escape');
  await checkSoon('Esc closes capture info', '!document.querySelector(".cap-info")');
  // Slot 2 answers "null" for its description, as a real pedal does for a capture without one: nothing is shown.
  await rightClick('[data-fk="capslot-2"]');
  await js(ctxItem('Info') + '.click()');
  await waitFor('!!document.querySelector(\'[data-fk="cap-author"]\') && !!document.querySelector(\'[data-fk="cap-tags"] .chip\')');
  check('a capture whose description is "null" shows no description (no empty paragraph either)', await js('!document.querySelector(\'[data-fk="cap-desc"]\') && ![...document.querySelectorAll(".cap-info p")].some(p => /null/i.test(p.textContent) || !p.textContent.trim()) && !/null/i.test(document.querySelector(".cap-info").textContent)'), await js('document.querySelector(".cap-info")?.textContent'));
  await key('Escape'); await waitFor('!document.querySelector(".cap-info")');
  // Slot 4 answers an empty description, like the traced pedal reply: no "null" either (the panel used to make one).
  await rightClick('[data-fk="capslot-4"]');
  await js(ctxItem('Info') + '.click()');
  await waitFor('!!document.querySelector(\'[data-fk="cap-author"]\') && !!document.querySelector(\'[data-fk="cap-tags"] .chip\')');
  check('a capture with an empty description shows no description and no stray "null"', await js('!document.querySelector(\'[data-fk="cap-desc"]\') && !/null/i.test(document.querySelector(".cap-info").textContent) && [...document.querySelector(".cap-body").childNodes].every(n => n.nodeType === 1)'), await js('document.querySelector(".cap-info")?.textContent'));
  await key('Escape'); await waitFor('!document.querySelector(".cap-info")');
  // Slot 5's description is just a Cortex Cloud product ID, as some captures on a real pedal have ("Darkglass
  // MT900V2 1", 2026-10-24). No bare ID is shown; in the desktop app "Open in Cortex Cloud" takes its place.
  const DEMO_CLOUD_ID = '5d3e0c10-0d00-4a11-8c55-0000000000a5';
  const openInfo = async (slot) => {
    await rightClick(`[data-fk="capslot-${slot}"]`);
    await js(ctxItem('Info') + '.click()');
    await waitFor('!!document.querySelector(\'[data-fk="cap-author"]\') && !!document.querySelector(\'[data-fk="cap-tags"] .chip\')');
    await stable('JSON.stringify(document.querySelector(".pop.cap-info")?.getBoundingClientRect())');
  };
  const cloudOf = (v) => js(`NanoText.captureCloudId(${JSON.stringify(v)})`);
  const NT = require('../pro/capture-text');
  check('captureCloudId: the whole (trimmed) description must be one UUID; returned in lowercase',
    (await cloudOf(' 4CD7F0D5-B0E2-4C8C-AA79-A9B856D71CF5 ')) === '4cd7f0d5-b0e2-4c8c-aa79-a9b856d71cf5' && (await cloudOf('4cd7f0d5-b0e2-4c8c-aa79-a9b856d71cf5')) === '4cd7f0d5-b0e2-4c8c-aa79-a9b856d71cf5'
    && (await cloudOf('See 4cd7f0d5-b0e2-4c8c-aa79-a9b856d71cf5')) === null && (await cloudOf('4cd7f0d5-b0e2-4c8c-aa79-a9b856d71cf5 4cd7f0d5-b0e2-4c8c-aa79-a9b856d71cf5')) === null
    && (await cloudOf('4cd7f0d5b0e24c8caa79a9b856d71cf5')) === null && (await cloudOf('4cd7f0d5-b0e2-4c8c-aa79-a9b856d71cf')) === null && (await cloudOf('zcd7f0d5-b0e2-4c8c-aa79-a9b856d71cf5')) === null
    && (await cloudOf('')) === null && (await cloudOf(null)) === null && (await cloudOf('null')) === null && NT.captureCloudId('4CD7F0D5-B0E2-4C8C-AA79-A9B856D71CF5') === '4cd7f0d5-b0e2-4c8c-aa79-a9b856d71cf5');
  const shownOf = (v) => js(`NanoText.captureDescription(${JSON.stringify(v)})`);
  check('a description that is a bare Cloud ID counts as no description (shown, searched); a real text with an ID in it is kept',
    (await shownOf(' 4cd7f0d5-b0e2-4c8c-aa79-a9b856d71cf5 ')) === '' && (await shownOf('From 4cd7f0d5-b0e2-4c8c-aa79-a9b856d71cf5')) === 'From 4cd7f0d5-b0e2-4c8c-aa79-a9b856d71cf5' && NT.captureDescription('4CD7F0D5-B0E2-4C8C-AA79-A9B856D71CF5') === '');
  check('… but it is still stored and sent as it is: a capture record keeps its Cloud ID as field 5 (only "null" and blanks go out empty)', await js(`(() => { const m = { hash: 'ab', name: 'N', cloudUUID: 'u', authorId: 'a', authorName: 'b', deviceType: 'pedal', tags: [], instrumentType: 'guitar', version: '1' };
    return new TextDecoder().decode(Uint8Array.from(NanoTransfer.captureRecord({ ...m, description: '4CD7F0D5-B0E2-4C8C-AA79-A9B856D71CF5' }))).includes('4CD7F0D5-B0E2-4C8C-AA79-A9B856D71CF5'); })()`) && NT.storedDescription(' NULL ') === '' && NT.storedDescription('4cd7f0d5-b0e2-4c8c-aa79-a9b856d71cf5') === '4cd7f0d5-b0e2-4c8c-aa79-a9b856d71cf5');
  await openInfo(5);
  check('without the desktop shell (the web preview) a Cloud-ID description shows nothing: no ID, no button', await js(`!document.querySelector('[data-fk="cap-desc"]') && !document.querySelector('[data-fk="cap-cloud-link"]') && !/${DEMO_CLOUD_ID}/i.test(document.querySelector(".cap-info").textContent)`), await js('document.querySelector(".cap-info")?.textContent'));
  await key('Escape'); await waitFor('!document.querySelector(".cap-info")');
  // The desktop app's opener (nanoShell.openCloudCapture → main), recorded here instead.
  await js('window.__cloudOpened = []; __setCloudCaptureOpener((id) => { __cloudOpened.push(id); return Promise.resolve(true); }); 0');
  await openInfo(5);
  const cloudBtn = await js(`(() => { const b = document.querySelector('[data-fk="cap-cloud-link"]'); if (!b) return null; const by = document.querySelector('[data-fk="cap-author"]').getBoundingClientRect();
    const r = document.createRange(); r.selectNodeContents(b); const t = r.getBoundingClientRect(), s = getComputedStyle(b);
    return { text: b.textContent, cls: b.className, tag: b.tagName, title: b.title, textLeft: Math.round(t.left), byLeft: Math.round(by.left), size: s.fontSize, bg: s.backgroundColor, color: s.color,
      dim: getComputedStyle(document.documentElement).getPropertyValue('--dim').trim(), panelText: document.querySelector('.cap-info').textContent, desc: !!document.querySelector('[data-fk="cap-desc"]'),
      afterTags: !!b.previousElementSibling && b.previousElementSibling.matches('[data-fk="cap-tags"]') }; })()`);
  check('a capture whose description is its Cloud ID: Info shows "Open in Cortex Cloud" where the description would be (a small ghost button, no ID)',
    !!cloudBtn && cloudBtn.text === 'Open in Cortex Cloud' && cloudBtn.tag === 'BUTTON' && /\bbtn\b/.test(cloudBtn.cls) && /\bghost\b/.test(cloudBtn.cls) && /\bsmall\b/.test(cloudBtn.cls) && !cloudBtn.desc && cloudBtn.afterTags
    && !new RegExp(DEMO_CLOUD_ID, 'i').test(cloudBtn.panelText) && cloudBtn.size === '12px' && cloudBtn.bg === 'rgba(0, 0, 0, 0)' && cloudBtn.title === 'Open this capture\u2019s page in the Cortex Cloud tab', JSON.stringify(cloudBtn));
  check('… link-style: its text lines up with "by …" above it', !!cloudBtn && Math.abs(cloudBtn.textLeft - cloudBtn.byLeft) <= 1, JSON.stringify(cloudBtn && [cloudBtn.textLeft, cloudBtn.byLeft]));
  await shot('xx-capture-info-cloud');
  {
    const r = await js('(() => { const b = document.querySelector(".pop.cap-info").getBoundingClientRect(); return { x: Math.floor(b.left) - 12, y: Math.floor(b.top) - 12, width: Math.ceil(b.width) + 24, height: Math.ceil(b.height) + 24 }; })()');
    fs.writeFileSync(path.join(OUT, 'xx-capture-info-cloud-panel.png'), (await wc.capturePage(r)).toPNG());
  }
  n0 = await mark();
  await click('[data-fk="cap-cloud-link"]');
  await checkSoon('clicking it asks the shell to open exactly that capture (lowercase ID) and closes Info', async () => JSON.stringify(await js('__cloudOpened')) === JSON.stringify([DEMO_CLOUD_ID]) && await js('!document.querySelector(".cap-info")'), async () => JSON.stringify(await js('__cloudOpened')));
  await settle();
  check('… and nothing is sent to the pedal', (await txSince(n0)).length === 0, JSON.stringify(await txSince(n0)));
  await openInfo(1);
  check('a capture with a real description keeps it and has no Cloud button', /slot 1/.test(await val('cap-desc')) && await js('!document.querySelector(\'[data-fk="cap-cloud-link"]\')'));
  {
    // The description comes from the reply (18.8), else from the capture record it carries (field 5), as in the native
    // edition: a Cloud ID in the record counts the same.
    const ID = '4cd7f0d5-b0e2-4c8c-aa79-a9b856d71cf5';
    const recBytes = [0x0A, 0x02, ...utf8('ab'), 0x12, 0x09, ...utf8('Darkglass'), 0x2A, 36, ...utf8(ID.toUpperCase())];
    const reply = (desc) => frameHex([0x08, 0x06, 0x18, 0x01, ...(desc === null ? [] : [0x42, utf8(desc).length, ...utf8(desc)]), 0x52, 0x09, ...utf8('Darkglass'), 0x5A, recBytes.length, ...recBytes], 18);
    const details = (h) => js(`(() => { let got = null; __dev.capWait = (i) => { got = i; }; const b = Uint8Array.from(${JSON.stringify(h)}.split(' ').map(x => parseInt(x, 16))); onC305({ target: { value: { buffer: b.buffer } } }); return got; })()`);
    const viaNull = await details(reply('null')), viaNone = await details(reply(null)), viaText = await details(reply('Tight and dry'));
    check('Info: 18.8 "null" or missing → the record\'s field 5; a Cloud ID there gives "Open in Cortex Cloud" too; a real 18.8 wins',
      !!viaNull && viaNull.description === '' && viaNull.cloudId === ID && !!viaNone && viaNone.cloudId === ID && !!viaText && viaText.description === 'Tight and dry' && viaText.cloudId === null,
      JSON.stringify([viaNull && [viaNull.description, viaNull.cloudId], viaNone && viaNone.cloudId, viaText && [viaText.description, viaText.cloudId]]));
  }
  await key('Escape'); await waitFor('!document.querySelector(".cap-info")');
  await js('__setCloudCaptureOpener(null); delete window.__cloudOpened; 0');
  // Library rows (the Cab / IR inspector's list): a description that is only a Cloud ID is neither shown nor searched.
  await click('[data-fk="node-cab"]');
  await js(`state.library.irUser.push({ index: 99, name: 'Cloud ID IR', description: '${DEMO_CLOUD_ID.toUpperCase()}' }); render()`);
  const idRow = await waitFor(() => js(`(() => { const r = [...document.querySelectorAll('.cab-library-section .library-row')].find(x => x.textContent.includes('Cloud ID IR')); return r ? { search: r.dataset.search, text: r.textContent, title: r.title || '', titles: [...r.querySelectorAll('[title]')].map(e => e.title).join(' ') } : null; })()`));
  check('a library row whose description is a bare Cloud ID: no ID in its detail line, tooltip or search text', !!idRow && !new RegExp(DEMO_CLOUD_ID, 'i').test(idRow.search + ' ' + idRow.text + ' ' + idRow.title + ' ' + idRow.titles) && /cloud id ir/.test(idRow.search), JSON.stringify(idRow));
  await js(`state.library.irUser = state.library.irUser.filter(x => x.index !== 99); render()`); await frame();
  await click('[data-fk="node-capture"]');
  const descOf = (v) => js(`NanoText.captureDescription(${JSON.stringify(v)})`);
  check('a description of "null" (any case), blanks or nothing counts as none; real text is kept', (await descOf('null')) === '' && (await descOf(' NULL ')) === '' && (await descOf('Null')) === '' && (await descOf('   ')) === '' && (await descOf(null)) === '' && (await js('NanoText.captureDescription(undefined)')) === '' && (await descOf('Not null at all')) === 'Not null at all' && require('../pro/capture-text').captureDescription(' null ') === '');
  check('sending a capture never writes "null" as its description (field 5 goes out empty)', await js(`(() => { const m = { hash: 'ab', name: 'N', cloudUUID: 'u', authorId: 'a', authorName: 'b', deviceType: 'pedal', tags: [], instrumentType: 'guitar', version: '1' };
    const a = NanoTransfer.captureRecord({ ...m, description: 'null' }), b = NanoTransfer.captureRecord({ ...m, description: '' }), c = NanoTransfer.captureRecord({ ...m, description: 'Warm' });
    return JSON.stringify(a) === JSON.stringify(b) && !new TextDecoder().decode(Uint8Array.from(a)).includes('null') && new TextDecoder().decode(Uint8Array.from(c)).includes('Warm'); })()`));
  const curSlot = await js('state.capture.selectedSlot');
  await rightClick('[data-fk="node-capture"]');
  n0 = await mark();
  await js(ctxItem('Info') + '?.click()');
  sent = await txWait(n0);
  await waitFor('!!document.querySelector(".cap-info")');
  check('Info… on the capture node asks for the active slot', sent.length === 1 && sent[0].endsWith(': 08 C0 18 ' + (curSlot - 1).toString(16).toUpperCase().padStart(2, '0') + ' 28 01 11 00 00 00') && await js('!!document.querySelector(".cap-info")'), curSlot + ' ' + JSON.stringify(sent));
  await key('Escape'); await waitFor('!document.querySelector(".cap-info")');
  await js('state.capture.fromLibrary = true; render()'); await frame();
  await rightClick('[data-fk="node-capture"]');
  check('Info… is greyed out when the capture comes straight from the library', await js(ctxItem('Info') + '?.disabled === true'));
  await key('Escape'); await js('state.capture.fromLibrary = false; render()'); await frame();
  // the real pedal's long reply (flags C1: the length's ninth bit), copied from a recorded phone-app session
  // (factory capture "CA John's Ch1 1"; the 64-hex capture hash replaced by a synthetic one of the same length)
  const reply18 = { hex: '2E C1 08 06 18 01 3A 16 0A 09 4E 65 75 72 61 6C 44 53 50 12 09 4E 65 75 72 61 6C 44 53 50 42 00 4A 40 30 31 32 33 34 35 36 37 38 39 61 62 63 64 65 66 30 31 32 33 34 35 36 37 38 39 61 62 63 64 65 66 30 31 32 33 34 35 36 37 38 39 61 62 63 64 65 66 30 31 32 33 34 35 36 37 38 39 61 62 63 64 65 66 52 0F 43 41 20 4A 6F 68 6E 27 73 20 43 68 31 20 31 5A B6 01 0A 40 30 31 32 33 34 35 36 37 38 39 61 62 63 64 65 66 30 31 32 33 34 35 36 37 38 39 61 62 63 64 65 66 30 31 32 33 34 35 36 37 38 39 61 62 63 64 65 66 30 31 32 33 34 35 36 37 38 39 61 62 63 64 65 66 12 0F 43 41 20 4A 6F 68 6E 27 73 20 43 68 31 20 31 22 16 0A 09 4E 65 75 72 61 6C 44 53 50 12 09 4E 65 75 72 61 6C 44 53 50 32 08 61 6D 70 5F 68 65 61 64 3A 0A 4D 65 73 61 62 6F 6F 67 69 65 3A 04 4A 50 32 43 3A 04 4D 65 73 61 3A 06 42 6F 6F 67 69 65 3A 04 4A 6F 68 6E 3A 08 50 65 74 72 75 63 63 69 40 04 52 06 67 75 69 74 61 72 58 01 62 01 31 68 00 12 00 00 00' };
  const parsed = await js(`(() => { let got = null; __dev.capWait = (i) => { got = i; }; const b = Uint8Array.from(${JSON.stringify(reply18.hex)}.split(' ').map(h => parseInt(h, 16))); onC305({ target: { value: { buffer: b.buffer } } }); return got; })()`);
  check('the traced 18 reply parses: name, author, amp_head, guitar, tags', !!parsed && parsed.name === "CA John's Ch1 1" && parsed.author === 'NeuralDSP' && parsed.type === 'amp_head' && parsed.instrument === 'guitar' && parsed.tags.join(',') === 'Mesaboogie,JP2C,Mesa,Boogie,John,Petrucci' && parsed.hash === '0123456789abcdef'.repeat(4), JSON.stringify(parsed));
  // a type-66 settings reply from the same session (device name, LED brightness 153, USB −6 dB)
  const reply66 = { hex: '36 C0 08 01 18 01 2A 16 4E 65 75 72 61 6C 20 44 53 50 20 4E 61 6E 6F 20 43 6F 72 74 65 78 30 99 01 38 01 40 01 58 00 60 01 68 81 01 70 01 8D 01 00 00 C0 C0 42 00 00 00' };
  const devBefore = await js('JSON.stringify(__dev.settings)');
  await js(`(() => { const b = Uint8Array.from(${JSON.stringify(reply66.hex)}.split(' ').map(h => parseInt(h, 16))); onC305({ target: { value: { buffer: b.buffer } } }); })()`);
  check('the traced 66 reply parses: name, brightness 153, USB −6.0 dB', await js('__dev.settings.name === "Neural DSP Nano Cortex" && __dev.settings.brightness === 153 && __dev.settings.usbDb === -6'), await js('JSON.stringify(__dev.settings)'));
  await js(`__dev.settings = ${devBefore}`);

  // ---------------------------------------------------------------- developer tools: off again, live
  for (const f of fs.readdirSync(OUT)) if (/^nano-session-.*\.json$/.test(f)) fs.unlinkSync(path.join(OUT, f));
  await js('document.activeElement.blur()');
  await click('#recBtn');
  await key('l', [MOD]);
  check('(dev tools on) recording and the Activity drawer are running', await js('__rec.on && __ui.drawerOpen'));
  await key(',', [MOD]); await waitFor(settingsOpen);
  await click('[data-fk="set-devtools"]');
  check('turning Developer tools off stops the recording and closes the drawer', await js('!__rec.on && !__ui.drawerOpen && !document.getElementById("drawer").classList.contains("open")'));
  check('turning it off hides the Activity-at-launch row live', !(await shown('[data-fk="set-drawer"]')) && (await js('localStorage.getItem("settings.devTools")')) === 'false');
  await key('Escape'); await waitFor(async () => !(await settingsOpen()));
  check('turning it off hides Record, Activity and "Sent: …" at once', !(await shown('#recBtn')) && !(await shown('#drawerBtn')) && !/^Sent: /.test(await js('document.getElementById("lastAction").textContent')));
  const stopped = await waitFor(async () => fs.readdirSync(OUT).find(f => { if (!/^nano-session-.*\.json$/.test(f)) return false; try { JSON.parse(fs.readFileSync(path.join(OUT, f), 'utf8')); return true; } catch { return false; } }));
  check('the stopped recording is saved, as clicking Record would', !!stopped, String(stopped));
  await js('document.activeElement.blur()');
  await key('l', [MOD]);
  check('⌘L does nothing again', await js('!__ui.drawerOpen'));
  await settle();

  // ---------------------------------------------------------------- unsaved-changes prompts: an edit still on its way counts
  // The pedal's 115 comes after an edit lands. An edit write queued or in flight, or sent < 300 ms ago without a 115
  // since, makes the switch prompt ask (the header's mark stays the pedal's).
  await js('state.presetDirty = false; __demo.hooks.quiet115 = true; render()'); await settle();
  check('an edit write that just went out counts as unsaved for the prompts, before any 115', await js('(() => { setAmpKnob("bass", 141); return __isDirtyForPrompt() && !state.presetDirty; })()'));
  await sleep(450);
  check('… and no longer once 300 ms pass without a 115 (the pedal says clean)', await js('!__isDirtyForPrompt() && !state.presetDirty'));
  await js('__demo.hooks.writeDelay = 1500'); await frame();
  const latencyFrom = await js('state.selectedPreset');
  const latencyTo = latencyFrom === 1 ? 2 : 1;
  await js('__ui.selected = "capture"; render()'); await frame();
  await click('[data-fk="amp-bass"] .label');
  n0 = await txCount();
  await key('Up');
  await click(`.preset-row[data-n="${latencyTo}"]`);
  await checkSoon('switching right after an edit (its write still in flight) asks "Save changes to …?"', '!!document.querySelector(".modal h2") && /^Save changes to /.test(document.querySelector(".modal h2").textContent)');
  await key('Escape');
  await checkSoon('… Escape keeps the preset', async () => (await js('state.selectedPreset')) === latencyFrom && await js('!document.querySelector(".modal")'));
  await js('__demo.hooks.writeDelay = 0; __demo.hooks.quiet115 = false; state.presetDirty = false; render()'); await settle();
  await waitFor('!__isDirtyForPrompt()');   // the held write has landed and its 300 ms are over

  // ---------------------------------------------------------------- preset reordering (143 → 144, then list and state read back)
  // Real mouse input: press on a row (its name, or with `grip` its ⋮⋮ grip), move in steps, release on another row.
  // The list is scrolled first so both rows are on screen and clear of the auto-scroll edges.
  const rowSel = (n, part = '') => `#presetList .preset-row[data-n="${n}"]${part ? ' ' + part : ''}`;
  const centreOf = (sel) => js(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (!e) return null; const b = e.getBoundingClientRect(); return { x: Math.round(b.left + b.width / 2), y: Math.round(b.top + b.height / 2) }; })()`);
  async function dragRow(from, to, { grip = false, beforeUp = null } = {}) {
    const fit = await js(`(() => {
      const l = document.getElementById('presetList'), a = l.querySelector('.preset-row[data-n="${from}"]'), b = l.querySelector('.preset-row[data-n="${to}"]');
      if (!a || !b) return 'missing';
      const lb = l.getBoundingClientRect(), ra = a.getBoundingClientRect(), rb = b.getBoundingClientRect();
      l.scrollTop += (Math.min(ra.top, rb.top) + Math.max(ra.bottom, rb.bottom)) / 2 - (lb.top + lb.bottom) / 2;
      // Both rows whole on screen, and their centres (where the pointer goes) out of the auto-scroll edges unless the
      // list can't scroll that way anyway.
      const canUp = l.scrollTop > 0, canDown = l.scrollTop < l.scrollHeight - l.clientHeight - 1;
      const rows = [a, b].map(r => r.getBoundingClientRect());
      const ok = rows.every(r => r.top >= lb.top - 0.5 && r.bottom <= lb.bottom + 0.5 && (!canUp || r.top + r.height / 2 >= lb.top + 28) && (!canDown || r.top + r.height / 2 <= lb.bottom - 28));
      return ok ? 'ok' : 'too far apart for the list (' + Math.round(lb.height) + ' px)';
    })()`);
    if (fit !== 'ok') check('drag harness: rows ' + from + ' and ' + to + ' fit on screen together', false, fit);
    await frame();
    const a = await centreOf(rowSel(from, grip ? '.grip' : '.t')), b = await centreOf(rowSel(to, '.t'));
    wc.sendInputEvent({ type: 'mouseMove', x: a.x, y: a.y }); await frame();
    wc.sendInputEvent({ type: 'mouseDown', x: a.x, y: a.y, button: 'left', clickCount: 1 });
    const steps = 10;
    for (let k = 1; k <= steps; k++) {
      wc.sendInputEvent({ type: 'mouseMove', x: Math.round(a.x + (b.x - a.x) * k / steps), y: Math.round(a.y + (b.y - a.y) * k / steps), button: 'left' });
      await sleep(12);
    }
    await frame();
    if (beforeUp) await beforeUp(b);
    wc.sendInputEvent({ type: 'mouseUp', x: b.x, y: b.y, button: 'left', clickCount: 1 });
    await sleep(40); await frame();
  }
  // Text dragged in from elsewhere (an HTML5 drop, not a press on a row).
  const dropText = (to, text) => js(`(() => {
    const dt = new DataTransfer(); dt.setData('text/plain', ${JSON.stringify(String(text))});
    const dst = document.querySelector('#presetList .preset-row[data-n="${to}"]');
    dst.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt }));
    dst.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
    return true;
  })()`);
  const allNames = () => js('[...Array(64).keys()].map(i => state.presetNames.get(i + 1))');
  const namesBefore = await allNames();
  // A taller window for this section: the move back drags row 2 onto row 22 with the filter off, both on screen.
  win.setContentSize(1400, 1000);
  await waitFor('innerHeight === 1000'); await frame();
  await js('document.activeElement.blur()');
  await js('{ const f = document.getElementById("presetFilter"); f.value = ""; f.dispatchEvent(new Event("input")); f.blur(); }'); await frame();
  // The grip: ⋮⋮ on the row under the mouse only. Rows show the arrow; the open hand only over the grip.
  const gripInfo = (n) => js(`(() => {
    const r = document.querySelector('#presetList .preset-row[data-n="${n}"]'), g = r && r.querySelector('.grip'), s = g && g.querySelector('svg');
    if (!s) return null;
    const rb = r.getBoundingClientRect(), sb = s.getBoundingClientRect(), gb = g.getBoundingClientRect();
    return { vis: getComputedStyle(g).visibility, color: getComputedStyle(g).color, row: getComputedStyle(r).cursor, name: getComputedStyle(r.querySelector('.t')).cursor, grip: getComputedStyle(g).cursor,
      w: Math.round(sb.width), h: Math.round(sb.height), right: Math.round(rb.right - sb.right), dy: Math.round((sb.top + sb.bottom - rb.top - rb.bottom) / 2),
      hitW: Math.round(gb.width), hitH: Math.round(gb.height), hitRight: Math.round(rb.right - gb.right), nameRight: Math.round(rb.right - r.querySelector('.t').getBoundingClientRect().right) };
  })()`);
  await js(`document.getElementById('presetList').scrollTop = 0`); await frame();
  let pt = await centreOf(rowSel(3, '.t'));
  wc.sendInputEvent({ type: 'mouseMove', x: pt.x, y: pt.y }); await frame();
  let gr3 = await gripInfo(3), gr4 = await gripInfo(4);
  check('preset rows: the ⋮⋮ grip is hidden on a row the mouse is not over', gr4 && gr4.vis === 'hidden', JSON.stringify(gr4));
  check('preset rows: the grip shows on the row under the mouse: right end (8 px in), 6 × 10, centred, faint', gr3 && gr3.vis === 'visible' && gr3.w === 6 && gr3.h === 10 && gr3.right === 8 && Math.abs(gr3.dy) <= 1 && gr3.color === 'rgb(97, 97, 97)' && gr3.nameRight === 20, JSON.stringify(gr3));
  check('preset rows: a row shows the arrow cursor, not the pointing hand', gr3.row === 'default' && gr3.name === 'default', JSON.stringify(gr3));
  pt = await centreOf(rowSel(3, '.grip'));
  wc.sendInputEvent({ type: 'mouseMove', x: pt.x, y: pt.y }); await frame();
  gr3 = await gripInfo(3);
  check('preset rows: the grip shows the open hand (a 20 × 28 target to the row\'s edge) and brightens', gr3.grip === 'grab' && gr3.hitW === 20 && gr3.hitH === 28 && gr3.hitRight === 0 && gr3.color === 'rgb(171, 171, 171)' && (await js(`document.elementFromPoint(${pt.x}, ${pt.y}).closest('.grip') !== null`)), JSON.stringify(gr3));
  await shot('xx-preset-grip');
  pt = await centreOf(rowSel(3, '.t'));
  wc.sendInputEvent({ type: 'mouseMove', x: pt.x, y: pt.y }); await frame();
  await shot('xx-preset-grip-row');
  // While dragging: the closed hand everywhere, the source dimmed, a copy of the row under the pointer, the target outlined.
  n0 = await mark();
  let during = null;
  await dragRow(3, 6, { beforeUp: async (b) => {
    during = await js(`({ html: document.documentElement.classList.contains('preset-dragging'), under: getComputedStyle(document.elementFromPoint(${b.x}, ${b.y})).cursor,
      body: getComputedStyle(document.body).cursor, drag: __presetDrag(), ghost: !!document.querySelector('.preset-ghost .preset-row'),
      src: document.querySelector('#presetList .preset-row[data-n="3"]').classList.contains('dragging'), dst: document.querySelector('#presetList .preset-row[data-n="6"]').classList.contains('drop-target'),
      grips: [...document.querySelectorAll('#presetList .grip')].every(g => getComputedStyle(g).visibility === 'hidden') })`);
    await key('Escape');
  } });
  check('dragging a preset row shows the closed hand (grabbing) all the way, with a copy of the row; the source dims, the target is outlined', during && during.html && during.under === 'grabbing' && during.body === 'grabbing' && during.drag && during.drag.active && during.drag.from === 3 && during.drag.target === 6 && during.ghost && during.src && during.dst && during.grips, JSON.stringify(during));
  await settle();
  check('Escape cancels a row drag: nothing sent, no preset loaded, the cursor and the styling are back', (await txSince(n0)).length === 0 && (await js('state.selectedPreset')) !== 6 && await js('!document.documentElement.classList.contains("preset-dragging") && !document.querySelector(".preset-ghost, #presetList .dragging, #presetList .drop-target") && !__presetDrag()'), JSON.stringify(await txSince(n0)));
  // Near the list's bottom edge it scrolls (the system drag did that too); released outside the rows, nothing moves.
  await js(`document.getElementById('presetList').scrollTop = 0`); await frame();
  const scroll0 = await js('document.getElementById("presetList").scrollTop');
  n0 = await mark();
  await dragRow(2, 3, { beforeUp: async (b) => {
    const lb = await js('(() => { const r = document.getElementById("presetList").getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.bottom - 6) }; })()');
    wc.sendInputEvent({ type: 'mouseMove', x: lb.x, y: lb.y, button: 'left' });
    await waitFor(async () => (await js('document.getElementById("presetList").scrollTop')) > scroll0 + 40);
    wc.sendInputEvent({ type: 'mouseMove', x: lb.x + 400, y: lb.y, button: 'left' });   // over the chain, off the list
    await frame();
    b.x = lb.x + 400; b.y = lb.y;
  } });
  await settle();
  check('a row dragged to the list\'s bottom edge scrolls the list; dropped off the rows, nothing is sent', (await js('document.getElementById("presetList").scrollTop')) > scroll0 + 40 && (await txSince(n0)).length === 0 && await js('!__presetDrag() && !document.querySelector(".preset-ghost")'), String(await js('document.getElementById("presetList").scrollTop')) + ' ' + JSON.stringify(await txSince(n0)));
  // No grip without rows (the filter matches nothing).
  await click('#presetFilter'); await type('zzzz'); await frame();
  check('no grip on the "No presets match" list', await js('!document.querySelector("#presetList .grip") && !!document.querySelector("#presetList .side-empty")'));
  await js('{ const f = document.getElementById("presetFilter"); f.value = ""; f.dispatchEvent(new Event("input")); f.blur(); }'); await frame();
  await click('#presetFilter'); await type('Lead'); await frame();
  const leadRows = await js('[...document.querySelectorAll(".preset-row")].map(r => Number(r.dataset.n))');
  const mvFrom = leadRows[leadRows.length - 1], mvTo = leadRows[0];
  check('a filter is active for the drag (several rows match "Lead")', leadRows.length >= 3 && mvFrom > mvTo + 1, JSON.stringify(leadRows));
  await click(`.preset-row[data-n="${mvFrom}"]`);
  await checkSoon('(the preset to move is the current one)', `state.selectedPreset === ${mvFrom} && !document.querySelector(".modal")`); await settle();
  // Text dragged in from elsewhere (not a row of this list) is ignored.
  n0 = await mark();
  await dropText(mvTo, mvFrom);
  await settle();
  check('an external text drop on a preset row sends nothing', (await txSince(n0)).length === 0, JSON.stringify(await txSince(n0)));
  // While the slot usage scan runs, rows can't be dragged (no grip, a drag does nothing) and a move is refused.
  await js('__ui.scanning = true; __ui.sideSig = ""; render()'); await frame();
  n0 = await txCount();
  let scanDrag = null;
  await dragRow(mvFrom, mvTo, { beforeUp: async (b) => { scanDrag = await js(`({ drag: __presetDrag(), html: document.documentElement.classList.contains('preset-dragging'), grip: getComputedStyle(document.querySelector('#presetList .preset-row[data-n="${mvTo}"] .grip')).visibility })`); } });
  const scanMove = await js(`__movePresetOrder(${mvFrom - 1}, ${mvTo - 1})`);
  check('reordering is refused while the slot scan runs (rows not draggable, nothing sent)', scanMove === false && await js('[...document.querySelectorAll("#presetList .preset-row")].every(r => !r.classList.contains("reorderable"))') && !scanDrag.drag && !scanDrag.html && scanDrag.grip === 'hidden' && (await txSince(n0)).filter(t => /^TX Move preset/.test(t)).length === 0 && /scan/.test(await toastText()), await toastText() + ' ' + JSON.stringify(scanDrag));
  await js('__ui.scanning = false; __ui.sideSig = ""; render()'); await frame();
  check('rows are draggable again', await js('[...document.querySelectorAll("#presetList .preset-row")].every(r => r.classList.contains("reorderable"))'));
  await click(`.preset-row[data-n="${mvFrom}"]`);   // the drag above loaded nothing, but make sure
  await checkSoon('(still on the preset to move)', `state.selectedPreset === ${mvFrom} && !document.querySelector(".modal")`); await settle();
  // The move: absolute 0-based indices even with the filter on; then the list and the state are read again.
  n0 = await mark();
  await dragRow(mvFrom, mvTo);
  tx = (await txWait(n0, t => t.some(x => /^TX Current preset state request/.test(x)), { timeout: 10000 })).filter(t => /^TX (Move preset|FE metadata request|Current preset state request)/.test(t));
  check('a real mouse drag from the row\'s name (not the grip) moves the preset: 143 goes out', tx.some(t => /^TX Move preset/.test(t)), JSON.stringify(tx));
  check('the drop sends 143 with absolute 0-based indices (exact bytes), then reads the list and the state', tx.length >= 3 && tx[0] === `TX Move preset ${mvFrom} to position ${mvTo}: ` + frameHex([0x08, 0x04, 0x18, mvFrom - 1, 0x20, mvTo - 1], 143) && /^TX FE metadata request/.test(tx[1]) && /^TX Current preset state request/.test(tx[2]), JSON.stringify(tx));
  await checkSoon('the moved preset is now at its new position and the others shifted by one (as the pedal listed them)', async () => {
    const now = await allNames();
    const want = namesBefore.slice(); const [m] = want.splice(mvFrom - 1, 1); want.splice(mvTo - 1, 0, m);
    return JSON.stringify(now) === JSON.stringify(want);
  }, async () => JSON.stringify((await allNames()).slice(0, 26)));
  await checkSoon('the current preset (the one moved) is where the pedal\'s state read says: the header follows', async () => (await js('state.selectedPreset')) === mvTo && (await js('document.querySelector(".preset-title .num").textContent')) === 'Preset ' + mvTo && /^Moved preset/.test(await toastText()), async () => (await js('state.selectedPreset')) + ' ' + await toastText());
  await settle();
  // Moving it back (filter off), but the state read after it fails: the current preset is unknown and Save & co. stay off.
  await js('{ const f = document.getElementById("presetFilter"); f.value = ""; f.dispatchEvent(new Event("input")); f.blur(); }'); await frame();
  await js('__reorderTimeouts.state = 700; __reorderTimeouts.list = 4000; __demo.hooks.dropStateReads = true');
  n0 = await mark();
  await dragRow(mvTo, mvFrom, { grip: true });
  tx = await txWait(n0, t => t.some(x => /^TX Move preset/.test(x)));
  check('dragging by the ⋮⋮ grip moves a preset too', tx.some(t => t.startsWith(`TX Move preset ${mvTo} to position ${mvFrom}: `)), JSON.stringify(tx));
  await checkSoon('a failed read after a move marks the current preset unknown (header, status bar, toast)', async () => await js('__ui.presetUnknown && document.querySelector(".preset-title .num").textContent === "Preset ?" && !document.querySelector(".preset-row.active")') && /Current preset unknown/.test(await js('document.getElementById("pcText").textContent')) && /doesn’t know which preset/.test(await toastText()), async () => (await toastText()) + ' | ' + await js('document.getElementById("pcText").textContent'));
  check('… Save, Save as and Rename are off and Discard hidden', await js('["saveBtn", "saveAsBtn", "renameBtn"].every(id => document.getElementById(id).disabled) && document.getElementById("discardBtn").hidden'));
  n0 = await txCount();
  await js('state.presetDirty = true; document.activeElement.blur(); render()');
  await key('s', [MOD]); await settle();
  check('… and ⌘S saves nothing', !(await txSince(n0)).some(t => /^TX save preset/.test(t)));
  await js('__demo.hooks.dropStateReads = false; __reorderTimeouts.state = 6000; __reorderTimeouts.list = 20000; state.presetDirty = false');
  { const t0 = Date.now(); const ok = await js('NanoLive.readCurrentState(6000)'); const ms = Date.now() - t0;
    const diag = await js('JSON.stringify({ unknown: __ui.presetUnknown, saveDisabled: document.getElementById("saveBtn").disabled, mode: state.stateMode, bytes: state.stateBytes.length, reads: NanoLive.stateReads, q: gattWriteQueue.length, pump: gattWritePumpRunning, pending: state.pendingParamBlock, rq: state.paramRefreshQueue, drain: state.paramRefreshDiscardPending, presetLoad: state.protocol.presetLoad, dirty: state.presetDirty, logs: __ui.logs.slice(-14).map(l => l.text.slice(0, 90)) })');
    // (a read that was mixed up with a lost one is asked for once more, and the buttons follow on the next frame)
    check('a successful state read clears it', ok === true && await waitFor('!__ui.presetUnknown && !document.getElementById("saveBtn").disabled'), 'ok=' + ok + ' ms=' + ms + ' ' + diag); }
  await checkSoon('the order is back as it was', async () => JSON.stringify(await allNames()) === JSON.stringify(namesBefore) && (await js('state.selectedPreset')) === mvFrom);
  win.setContentSize(1400, 900);
  await waitFor('innerHeight === 900'); await frame();
  await settle();

  // ---------------------------------------------------------------- disconnected / demo exit
  await click('#connectBtn');
  await checkSoon('Exit demo shows connect screen', '!document.getElementById("veil").hidden');
  check('connect screen offers Connect + demo', (await js('[...document.querySelectorAll(".veil-card .btn")].map(b=>b.textContent).join("|")')).includes('Explore with demo data'));
  check('connect screen: "New here? Read the manual" points at the manual', (await js('(() => { const a = document.querySelector(\'[data-fk="veil-manual"]\'); return a ? a.parentElement.textContent + "|" + a.href : ""; })()')) === 'New here? Read the manual|' + LINKS.manual);
  check('connect screen: no Troubleshooting link without an error', await js('!document.querySelector(\'[data-fk="veil-troubleshoot"]\')'));
  for (const [raw, what] of [['NotFoundError: User cancelled the requestDevice() chooser.', null], ['NotFoundError: Bluetooth adapter not available.', 'Bluetooth unavailable']]) {
    await js(`log(${JSON.stringify('Connect failed: ' + raw)}); render()`); await frame();
    const t = await js('(() => { const a = document.querySelector(\'[data-fk="veil-troubleshoot"]\'); return a ? a.textContent + "|" + a.href : ""; })()');
    if (what) check('connect error (' + what + ') links Troubleshooting in the manual', t === 'Troubleshooting|' + LINKS.troubleshooting, t);
    else check('a cancelled chooser has no Troubleshooting link', t === '', t);
  }
  await js('window.__bleHint = "none-found"; log("Connect failed: NotFoundError: x"); render()'); await frame();
  check('connect error (pedal not found) links Troubleshooting in the manual', (await js('document.querySelector(\'[data-fk="veil-troubleshoot"]\')?.href')) === LINKS.troubleshooting && /No Nano Cortex showed up/.test(await js('document.querySelector(".veil-card .err").textContent')));
  await shot('xx-connect-error');
  await js('__ui.connectError = ""; render()'); await frame();
  await shot('12-disconnected');
  check('disconnected sidebar explains instead of listing fake presets', (await js('document.querySelectorAll(".preset-row").length')) === 0 && (await js('document.querySelector(".side-empty")?.textContent || ""')).includes('once the pedal is connected'));
  check('status bar cleared on disconnect', (await js('document.getElementById("lastAction").textContent')) === '');
  check('status bar says No pedal when disconnected', (await js('document.getElementById("bleText").textContent')) === 'No pedal' && (await js('document.getElementById("bleLed").className')) === 'led');
  await js('__ui.connecting = true; render()'); await frame();
  check('status bar says Connecting… with a busy LED', (await js('document.getElementById("bleText").textContent')) === 'Connecting…' && (await js('document.getElementById("bleLed").className')) === 'led busy');
  await js('__ui.connecting = false; render()'); await frame();
  await js('__openSettings("device"); 0');
  await checkSoon('Settings → Device without a pedal: explains, controls disabled, nothing sent', () => js('!!document.querySelector(\'[data-fk="dev-offline"]\') && [...document.querySelectorAll(".dev-page input, .dev-page button")].every(x => x.disabled) && document.querySelector(\'[data-fk="dev-serial"]\').textContent === "\u2014"'));
  await key('Escape'); await waitFor(async () => !(await settingsOpen()));
  check('Save disabled while disconnected', await js('document.getElementById("saveBtn").disabled'));
  await key('s', [MOD]);
  check('⌘S while disconnected explains', (await js('document.getElementById("toast").textContent')).includes('Connect'));
  // ---------------------------------------------------------------- no stale Bluetooth link (fake pedals, no demo)
  // 2026-10-20→23: "Disconnected" for two days while macOS still held a link to the pedal, which then stopped
  // advertising. The page now releases the link whenever it decides it is disconnected, and before every scan. The
  // fake pedals below stand in for Web Bluetooth device objects (the page's real connect code runs on them).
  {
    const addedBluetooth = await js(`(() => { if (navigator.bluetooth) return false; Object.defineProperty(navigator, 'bluetooth', { configurable: true, value: { requestDevice: () => Promise.reject(new Error('NotFoundError: no Bluetooth here')) } }); render(); return true; })()`);
    await js(`(() => {
      window.__bt = { seq: [], fakes: [], browserRequest: __ble.requestDevice || null };
      window.__fakePedal = (opts = {}) => {
        const f = { name: opts.name || 'Neural DSP Nano Cortex', disconnects: 0, writes: [], fail: '', stubborn: opts.stubborn || 0, services: opts.services !== false };
        const listeners = new Set();
        const c304 = { uuid: C304_UUID, writeValueWithResponse: async (b) => { if (f.hold) await f.hold; if (f.fail) throw new Error(f.fail); f.writes.push(hex(b)); } };   // hold: a promise the write waits for
        const c305 = { uuid: C305_UUID, startNotifications: async () => c305, addEventListener() {}, removeEventListener() {} };
        const service = { getCharacteristic: async (u) => { if (u === C304_UUID) return c304; if (u === C305_UUID) return c305; throw new Error('No Characteristics matching UUID ' + u); }, getCharacteristics: async () => [] };
        const id = 'FAKE-' + (__bt.fakes.length + 1);
        const device = {
          id, name: f.name,
          addEventListener: (t, fn) => { if (t === 'gattserverdisconnected') listeners.add(fn); },
          removeEventListener: (t, fn) => { if (t === 'gattserverdisconnected') listeners.delete(fn); },
          gatt: {
            connected: false,
            connect: async () => { __bt.seq.push(id + ' connect'); device.gatt.connected = true; return server; },
            // stubborn: that many calls leave it connected (the OS holding on)
            disconnect: () => { f.disconnects++; __bt.seq.push(id + ' disconnect'); if (f.stubborn > 0) { f.stubborn--; return; } const was = device.gatt.connected; device.gatt.connected = false; if (was) f.emit(); },
          },
        };
        const server = { device, connected: true, getPrimaryService: async (u) => { if (!f.services) throw new Error('No Services matching UUID ' + u + ' found in Device.'); return service; } };
        f.emit = () => { for (const fn of [...listeners]) fn({ type: 'gattserverdisconnected', target: device }); };
        f.listening = () => listeners.size;
        f.device = device; f.id = id;
        __bt.fakes.push(f);
        return f;
      };
      // The next requestDevice() returns this fake.
      __bt.offer = (f) => { __ble.requestDevice = async () => { __bt.seq.push('requestDevice'); return f.device; }; };
      // Nothing of it is kept: not as the page's device, not in the list of device objects to release.
      __bt.released = (f) => !f.device.gatt.connected && state.device !== f.device && !__ble.devices.has(f.device) && f.listening() === 0 && f.disconnects > 0;
    })()`);
    const connectFake = async (k, opts) => {
      await js(`window.${k} = __fakePedal(${JSON.stringify(opts || {})}); __bt.offer(${k}); 0`);
      // The connect screen is drawn on the next frame after a disconnect (until then the old, hidden one is there).
      await waitFor('!__ui.connecting && !state.connected && !document.getElementById("veil").hidden && !!document.querySelector(\'[data-fk="veil-connect"]\') && !document.querySelector(\'[data-fk="veil-connect"]\').disabled && document.querySelector(\'[data-fk="veil-connect"]\').getBoundingClientRect().height > 0');
      await frame();
      await click('[data-fk="veil-connect"]');
    };
    const btLog = async (n, re) => js(`__ui.logs.some(l => l.seq > ${n} && ${re}.test(l.text))`);
    await js('__ui.connectError = ""; render()'); await frame();
    await connectFake('fakeA');
    await checkSoon('a fake pedal connects through the page\'s real connect code (no demo)', () => js('state.connected && !__ui.demo && state.device === fakeA.device && fakeA.device.gatt.connected'));

    // (a) the link drops, but the OS still holds it: Chromium reports gattserverdisconnected while gatt.connected is true.
    await js('state.tuner.baseFrequency = 432; state.tuner.muted = true; state.tuner.live = false; state.tuner.open = true; document.getElementById("tunerOverlay").hidden = false;');
    n0 = await txCount();
    await js('fakeA.emit()');
    await checkSoon('the link drops (gattserverdisconnected) while the OS still holds it: Disconnected, gatt.disconnect() called, no reference kept', () => js('!state.connected && __bt.released(fakeA) && state.server === null && state.c304 === null && state.c305 === null'), async () => JSON.stringify(await js('({ connected: state.connected, gatt: fakeA.device.gatt.connected, disconnects: fakeA.disconnects, kept: __ble.devices.has(fakeA.device), dev: !!state.device })')));
    check('… and closes the tuner and resets baseFrequency=440, muted=false, live=true', await js('!state.tuner.open && document.getElementById("tunerOverlay").hidden && state.tuner.baseFrequency === 440 && state.tuner.muted === false && state.tuner.live === true'));
    check('… the Activity log says the link was released while it was still open', await btLog(n0, '/^Bluetooth link to Neural DSP Nano Cortex released \\(it was still open\\)\\.$/'));

    // (a) a write fails because the link is gone (no event came): disconnected and released.
    await connectFake('fakeB');
    await waitFor('state.connected && state.device === fakeB.device');
    await settle();
    n0 = await txCount();
    await js(`fakeB.fail = 'NotSupportedError: GATT operation failed for unknown reason.'; writeC304('Test write', bytesFromHex('06 C0 08 03 5B 00 00 00')).then(() => { fakeB.fail = ''; }); 0`);
    await waitFor(`__ui.logs.some(l => l.seq > ${n0} && /^ERROR: BLE write failed for "Test write"/.test(l.text))`);
    await settle();
    check('a write refused while the link is still up changes nothing (still connected, nothing released)', await js('state.connected && state.device === fakeB.device && fakeB.disconnects === 0 && fakeB.device.gatt.connected'));
    n0 = await txCount();
    await js(`fakeB.device.gatt.connected = false; fakeB.fail = 'NetworkError: GATT Server is disconnected. Cannot perform GATT operations. (Re)connect first with \`device.gatt.connect\`.'; writeC304('Test write', bytesFromHex('06 C0 08 03 5B 00 00 00')); 0`);
    await checkSoon('a write that fails because the link is gone (no event): Disconnected, gatt.disconnect() called, no reference kept', () => js('!state.connected && __bt.released(fakeB)'));
    check('… and says so in the Activity log, after the write error', await btLog(n0, '/^The Bluetooth link is gone \\(a write failed\\); disconnecting\\.$/') && await js(`(() => { const a = __ui.logs.find(l => l.seq > ${n0} && /^ERROR: BLE write failed/.test(l.text)), b = __ui.logs.find(l => l.seq > ${n0} && /^The Bluetooth link is gone/.test(l.text)); return !!a && !!b && a.seq < b.seq; })()`));
    await js('fakeB.fail = ""');

    // (a) an explicit Disconnect.
    await connectFake('fakeC');
    await waitFor('state.connected && state.device === fakeC.device');
    await click('#connectBtn');
    await checkSoon('Disconnect: gatt.disconnect(), Disconnected, no reference kept', () => js('!state.connected && __bt.released(fakeC)'));

    // (a) a connect that fails half-way: the device has no Nano service, but its GATT link was opened.
    await connectFake('fakeD', { services: false, name: 'JBL Flip 5' });
    await checkSoon('a connect that fails half-way (no Nano service) leaves no link open', () => js('!state.connected && !__ui.connecting && __bt.released(fakeD)'), async () => JSON.stringify(await js('({ gatt: fakeD.device.gatt.connected, n: fakeD.disconnects, dev: state.device && state.device.id })')));
    await js('__ui.connectError = ""; render()'); await frame();

    // (b) before every requestDevice(): an older device object that still reports a connection is disconnected.
    await connectFake('fakeE', { stubborn: 1 });
    await waitFor('state.connected && state.device === fakeE.device');
    n0 = await txCount();
    await js('fakeE.emit()');
    await waitFor('!state.connected');
    check('a link that stays open after gatt.disconnect() (the OS holding on) is kept to be tried again, and logged', await js('fakeE.device.gatt.connected && __ble.devices.has(fakeE.device) && state.device === null && fakeE.disconnects === 1') && await btLog(n0, '/still reports a connection \\(tried again before the next scan\\)/'));
    await js('__bt.seq.length = 0');
    await connectFake('fakeF');
    await waitFor('state.connected && state.device === fakeF.device');
    const seq = await js('__bt.seq.slice()');
    check('the next Connect disconnects it before requestDevice(), then connects the new one', seq.indexOf(await js('fakeE.id') + ' disconnect') === 0 && seq.indexOf('requestDevice') === 1 && await js('__bt.released(fakeE)'), JSON.stringify(seq));

    // (c) the computer sleeps and wakes (main's powerMonitor runs these hooks).
    n0 = await txCount();
    check('sleep while connected: the page disconnects cleanly', (await js('__systemSuspend()')) === true && await js('!state.connected && __bt.released(fakeF)') && await btLog(n0, '/^The computer is going to sleep: disconnecting from the pedal\\.$/'));
    // Not the launch setting: it is off here, and the wake reconnects anyway (as the native edition does after any
    // dropped link).
    await js('localStorage.setItem("settings.autoConnect", "false"); __bt.offer(fakeF); __bt.seq.length = 0; 0');
    n0 = await txCount();
    check('wake after a sleep while connected, a pedal remembered: reconnects like the launch reconnect (an auto scan), whatever "Reconnect … at launch" says', (await js('__systemResume({ pedal: true })')) === true && JSON.stringify(await js('__ble.requests.slice(-1)[0]')) === JSON.stringify({ auto: true }) && await btLog(n0, '/^The computer woke up: reconnecting to the remembered pedal\\.$/'));
    await checkSoon('… and is connected to the pedal again', () => js('state.connected && state.device === fakeF.device && fakeF.device.gatt.connected'));
    check('wake without having slept does nothing', (await js('__systemResume({ pedal: true })')) === false);
    await js('__systemSuspend(); 0');
    let requests = await js('__ble.requests.length');
    n0 = await txCount();
    check('wake with no remembered pedal: no scan, the Activity log says to click Connect', (await js('__systemResume({ pedal: false })')) === false && (await js('__ble.requests.length')) === requests && !(await js('state.connected')) && await btLog(n0, '/^The computer woke up\\. Click Connect to reconnect to the pedal\\.$/'));
    check('sleep while disconnected: nothing to do, and no reconnect on wake', (await js('__systemSuspend()')) === false && (await js('__systemResume({ pedal: true })')) === false && (await js('__ble.requests.length')) === requests);
    await js('__ble.autoWhy = "wake"; window.__bleHint = "auto-none"; log("Connect failed: NotFoundError: User cancelled the requestDevice() chooser."); __ble.autoWhy = ""; render()'); await frame();
    check('a pedal that doesn\'t show up after wake: the connect screen says so (with the Troubleshooting link)', (await js('document.querySelector(".veil-card .err")?.textContent || ""')) === 'Your Nano Cortex didn’t show up after the computer woke up. Power it on (and close Cortex Cloud on your phone), then click Connect. Troubleshooting', await js('document.querySelector(".veil-card .err")?.textContent || ""'));
    // ---------------------------------------------------------------- nothing of one pedal is known on the next
    // Four pedals after each other: P as it should be, Q whose first state comes late, R whose first lists never come, and S.
    {
      const str = (s) => [...Buffer.from(s)], num = (n, v) => { const out = []; for (let x of [n << 3, v]) { while (x > 127) { out.push((x & 127) | 128); x >>>= 7; } out.push(x); } return out; };
      const len = (n, b) => [...num(n, 0).slice(0, -1).map((x, i) => (i ? x : x | 2)), ...(b.length > 127 ? [(b.length & 127) | 128, b.length >> 7] : [b.length]), ...b];
      const EMPTY = [0x0A, 0x00, 0x22, 0x04, 0x0A, 0x00, 0x12, 0x00];
      const lists = (tag, odd = {}) => [...Array.from({ length: 25 }, (_, i) => len(17, len(2, str(tag + ' cap ' + (i + 1))))).flat(),
        ...Array.from({ length: 64 }, (_, i) => odd[i + 1] || len(18, i >= 40 ? EMPTY : [...len(1, str(tag + ' sound ' + (i + 1))), ...len(4, [...len(1, str('x')), ...len(2, str('x'))])])).flat(),
        ...Array.from({ length: 5 }, (_, i) => len(19, len(1, str(tag + ' cab ' + (i + 1))))).flat(), 2, 0, 0, 0];
      const stateOf = (n, [a1, b1, a2, b2]) => [...num(1, 1), ...num(3, 127), ...num(9, 1), ...num(11, 1), ...num(12, 1), ...num(13, n - 1), ...num(14, a1 - 1), ...num(15, b1 - 1), ...len(24, str('2.3.0')), ...len(31, [1, 1, 1, 1, 1]), ...num(38, a2 - 1), ...num(39, b2 - 1), 2, 0, 0, 0];
      const send = (b) => js(`(() => { const b = ${JSON.stringify(b)}, rx = (d) => window.onC305({ target: { value: { buffer: Uint8Array.from(d).buffer } } });
        const size = Math.min(240, Math.ceil(b.length / 2)); for (let i = 0; i < b.length; i += size) { const p = b.slice(i, i + size), last = i + size >= b.length; rx([last ? p.length : 0xFE, (i ? 0 : 0x40) | (last ? 0x80 : 0), ...p]); } })()`);
      const wrote = (k, re) => js(`${k}.writes.filter(x => ${re}.test(x)).length`);
      const LISTS = '/^06 C0 08 03 01/', STATE = '/^0C C0 08 03 18 01 20 01 28 01/', ASSIGN = '/ 1D 00 00 00$/', SAVE = '/ 03 00 00 00$/';
      const knows = () => js('JSON.stringify([state.presetNames.size, state.emptyPresets.size, state.captureNames.size, state.irNames.size, Object.values(state.presetSlots), state.selectedPreset])').then(JSON.parse);
      const run = (tool, args = {}) => js(`__agent.run(${JSON.stringify(tool)}, ${JSON.stringify(args)}, 'Test')`);
      const join = async (k) => { await js(`window.${k} = __fakePedal(); __bt.offer(${k}); 0`); await waitFor('!__ui.connecting && !state.connected && !!document.querySelector(\'[data-fk="veil-connect"]\')'); await frame(); await js('document.querySelector(\'[data-fk="veil-connect"]\').click()'); await waitFor(`state.connected && state.device === ${k}.device`); await waitFor(() => wrote(k, LISTS)); };
      const leave = async (k) => { await js(`${k}.device.gatt.disconnect()`); await waitFor('!state.connected'); await frame(); };

      // A pedal that was read: the lists and preset 1. The library is left out (a request of an earlier connection can still come).
      const ready = async (k, tag = 'X') => { await js('if (!window.__library) { window.__library = window.requestLibraryContent; window.requestLibraryContent = () => {}; } 0'); await join(k); await send(lists(tag)); await waitFor(() => wrote(k, STATE)); await js('state.library.requested = true; 0'); await answerAll(tag); await js('state.presetDirty = false; toast("-"); 0'); };   // (all of it: a preset load that was under way on the last connection asks once more on this one)
      // Answers everything the editor asks for, until it asks for nothing more (after an assignment it asks half a second later).
      const answerAll = async (tag = 'X', n = 1, again = 3, odd = {}) => {
        for (let i = 0, quiet = 0; i < 40 && quiet < 5; i++) {
          const [plain, withLists, known] = await js('[fxReads.kinds.state.asked.length, fxReads.kinds.lists.asked.length, NanoLive.positionsKnown() && state.stateMode === "idle"]');
          quiet = !plain && !withLists && known ? quiet + 1 : 0;
          if (withLists) await send([...lists(tag, odd).slice(0, -4), ...stateOf(n, [3, 4, 5, 6])]); else if (plain) await send(stateOf(n, [3, 4, 5, 6]));
          await sleep(150);
        }
        await settle(); if (again && await js('fxReads.owed > 0')) return answerAll(tag, n, again - 1, odd);   // (asked while this settled)
        await readsIdle();
      };
      const toasted = () => js('document.getElementById("toast").textContent'), connectsAgain = 'document.getElementById("linkNoticeConnect").click()';
      // An answer in pieces: the bytes from i to j, with the marks of its start and its end where they are in it.
      const piece = (b, i, j = b.length) => js(`window.onC305({ target: { value: { buffer: Uint8Array.from([0xFE, ${(i ? 0 : 0x40) | (j === b.length ? 0x80 : 0)}, ...${JSON.stringify(b.slice(i, j))}]).buffer } } }); 0`);

      // "Connect again" gives the connection up only when nothing is lost with it.
      const connectsAgainSafely = async () => {
        await ready('fakeX1');
        const links = () => js('[fakeX1.disconnects, state.connected, document.getElementById("toast").textContent]');
        await js(`fakeX1.hold = new Promise(r => { window.__let = r; }); setAmpKnob("gain", 60); ${connectsAgain}; 0`); await sleep(100);
        await js('fakeX1.fail = "GATT operation failed for unknown reason."; __let(); fakeX1.hold = null; 0'); await waitFor('NanoLive.edits.failed().length > 0 || fakeX1.disconnects > 0'); await sleep(300);
        const refused = await links();
        check('Connect again keeps the connection when an edit was refused, and says which', refused[0] === 0 && refused[1] && /^Gain did not reach the pedal, so the connection was kept\./.test(refused[2]), JSON.stringify(refused));
        if (refused[0]) { await leave('fakeX1'); return; }
        await js('fakeX1.fail = ""; setAmpKnob("gain", 61); 0'); await waitFor('!NanoLive.edits.open()');
        // An edit made, and refused, while a preview stops.
        const STOP = '/ 94 00 00 00$/';
        await js(`toast("-"); __ui.previewing = true; ${connectsAgain}; 0`); await waitFor(() => wrote('fakeX1', STOP));
        await js('fakeX1.fail = "GATT operation failed for unknown reason."; setAmpKnob("bass", 70); 0'); await waitFor('NanoLive.edits.failed().length > 0');
        await js(`fakeX1.fail = ""; { const b = fakeX1.writes.filter(w => ${STOP}.test(w)).pop().split(" ").map(x => parseInt(x, 16)); window.onC305({ target: { value: { buffer: buildFrame([0x08, 1, ...b.slice(2, -6), 0x18, 1], 149).buffer } } }); } 0`);
        // (The pedal is read again then. Its answer closes the record of the refused edit.)
        await waitFor('!__ui.previewing && !__ui.previewBusy'); await waitFor('state.stateMode === "current"'); await send(stateOf(1, [3, 4, 5, 6])); await sleep(300);
        const during = await links();
        check('… also when that edit was made while a preview stopped', during[0] === 0 && during[1] && /^Bass did not reach the pedal/.test(during[2]), JSON.stringify(during));
        if (during[0]) { await leave('fakeX1'); return; }
        await js('setAmpKnob("bass", 71); 0'); await waitFor('!NanoLive.edits.open()');
        // Not while something else is under way, which would end without an outcome.
        const under = {
          'a save': ['state.presetDirty = true; void __nanoAgentUI.doSave()', SAVE, async () => { await answerAll(); await waitFor('!__saving()'); }],
          'an assignment': ['state.presetDirty = false; void __nanoAgentUI.assignFootswitch("b2", 7)', ASSIGN, () => js('window.onC305({ target: { value: { buffer: buildFrame([0x08, 1, 0x20, 1], 30).buffer } } }); 0')],
          'a delete': [`document.querySelector('.preset-row[data-n="12"]').dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: 60, clientY: 200 })); ${ctxItem('Delete')}.click(); setTimeout(() => document.querySelector(".modal .btn.primary").click(), 100)`, '/ 32 00 00 00$/', () => js('window.onC305({ target: { value: { buffer: buildFrame([0x08, 6, 0x18, 11, 0x20, 1], 51).buffer } } }); 0')],
          'a move': ['state.presetDirty = false; void __movePresetOrder(4, 9)', '/ 8F 00 00 00$/', () => js('window.onC305({ target: { value: { buffer: buildFrame([0x08, 6, 0x18, 4, 0x20, 9, 0x28, 1], 144).buffer } } }); 0')],
        }, kept = {};
        for (const [what, [run, re, end]] of Object.entries(under)) {
          const before = await wrote('fakeX1', re), gone = await js('fakeX1.disconnects');
          await js(`toast("-"); ${run}; 0`); await waitFor(async () => (await wrote('fakeX1', re)) > before);
          await js(connectsAgain + '; 0'); await sleep(250);
          kept[what] = [(await js('fakeX1.disconnects')) - gone, await toasted()];
          if (kept[what][0]) break;
          await end(); await answerAll();
        }
        check('… and it waits for a save, an assignment, a delete or a move under way', Object.keys(kept).length === 4 && Object.values(kept).every(([n, text]) => n === 0 && /^Wait for the current pedal operation/.test(text)), JSON.stringify(kept));
        await waitFor('!__ui.presetReorderBusy && !__saving()', 15000); await leave('fakeX1');
      };

      // An answer that breaks off, and a new one right behind it.
      const brokenOff = async (start, answer, whole, stateOn) => {
        let at = await start('fakeX2'); await send(whole('U', 1)); await waitFor(async () => (await js(`fakeX2.writes.slice(${at})`)).some(w => /^0C C0 08 03 18 01/.test(w))); await js('__moved'); await sleep(3100);
        at = await js('fakeX2.writes.length'); await js('void refreshLists(); 0'); await waitFor(async () => (await js(`fakeX2.writes.slice(${at})`)).some(w => /^06 C0 08 03 01/.test(w)));
        await piece(stateOn(3), 0, 16); await send(whole('U', 9)); await settle();
        check('an answer that breaks off is no part of the one that comes right behind it: the loaded preset is the new one’s', (await js('[state.selectedPreset, fxReads.settled === fxReads.change].join()')) === '9,true', JSON.stringify(await js('[state.selectedPreset, fxReads.settled === fxReads.change]')));
        await leave('fakeX2');
        await ready('fakeX3');
        await js('void requestCurrentPresetState(); 0'); await waitFor(async () => (await wrote('fakeX3', STATE)) > 1); await piece(lists('X'), 0, 20); await send(stateOf(4, [3, 4, 5, 6])); await settle();
        const afterList = await js('state.selectedPreset');
        // A new request while an answer comes in: the answer is still read whole.
        const asked = await wrote('fakeX3', STATE), five = stateOf(5, [3, 4, 5, 6]);
        await js('void requestCurrentPresetState(); 0'); await waitFor(async () => (await wrote('fakeX3', STATE)) > asked); await piece(five, 0, 16); await js('void requestCurrentPresetState(); 0'); await waitFor(async () => (await wrote('fakeX3', STATE)) > asked + 1); await piece(five, 16); await frame();
        const cut = await js('state.selectedPreset'); await answerAll('X', 5);   // (asked again by itself, because two were to come)
        check('… the same for a list that breaks off before a state, and an answer is read whole also when the state is asked for again while it comes in', afterList === 4 && cut === 5, JSON.stringify([afterList, cut]));
        // Nobody asked: with the library still to come every such answer is looked at.
        await js('__library(); 0'); await waitFor(() => wrote('fakeX3', '/ 4C 00 00 00$/')); await send(stateOf(7, [3, 4, 5, 6])); await frame();
        const unasked = await js('[state.selectedPreset, fxReads.usable, fxReads.certain]'); await js('clearTimeout(state.libraryTimer); state.libraryRx = null; state.stateMode = "idle"; 0');
        // A state answer is missing, and the request with the lists that would settle it is refused.
        const last = await wrote('fakeX3', STATE); await js('void requestCurrentPresetState(); 0'); await waitFor(async () => (await wrote('fakeX3', STATE)) > last); await sleep(3100);
        await js('fakeX3.fail = "refused"; requestCurrentPresetState().then(() => { fakeX3.fail = ""; window.__refused = true; }); 0'); await waitFor('window.__refused'); await send(whole('U', 8)); await frame();
        const unaskedList = await js('[state.selectedPreset, fxReads.usable, fxReads.certain]');
        check('a state or a list that nobody asked for is not taken over', unasked.join() === '5,false,-1' && unaskedList.join() === '5,false,-1', JSON.stringify([unasked, unaskedList]));
        await js('delete window.__refused; 0'); await leave('fakeX3');
      };

      // A single-packet 0xC1 state reply (256-510 byte payload, e.g. [0xF7, 0xC1] for 503 bytes) right after a multi-packet lists exchange.
      const singlePacketState = async () => {
        const sized = (targetLen, n, slots) => {
          const body = stateOf(n, slots).slice(0, -4);
          let k = targetLen - body.length - 4 - 4;
          if (k < 128) k++;
          const full = [...body, ...len(99, Array(k).fill(0)), 2, 0, 0, 0];
          if (full.length !== targetLen) throw new Error('sized len ' + full.length + ' != ' + targetLen);
          return [targetLen & 0xFF, 0xC0 | ((targetLen >> 8) & 0x3F), ...full];
        };
        await join('fakeS1');
        await send([...lists('X').slice(0, -4), ...stateOf(1, [3, 4, 5, 6])]);
        await waitFor(() => wrote('fakeS1', STATE));
        await js('state.library.requested = true; 0');
        const cases = [
          { size: 503, preset: 27, hdr: [0xF7, 0xC1] },
          { size: 260, preset: 12, hdr: [0x04, 0xC1] },
          { size: 510, preset: 33, hdr: [0xFE, 0xC1] },
        ];
        const got = [];
        for (let idx = 0; idx < cases.length; idx++) {
          const c = cases[idx];
          if (idx > 0) {
            const before = await wrote('fakeS1', STATE);
            await js('void requestCurrentPresetState(); 0');
            await waitFor(async () => (await wrote('fakeS1', STATE)) > before);
          }
          const pkt = sized(c.size, c.preset, [3, 4, 5, 6]);
          const hdrOk = pkt[0] === c.hdr[0] && pkt[1] === c.hdr[1];
          const res = await js(`(() => {
            const orig = parseBufferedCurrentState;
            let parsed = 0;
            parseBufferedCurrentState = function () { parsed++; return orig.apply(this, arguments); };
            try { window.onC305({ target: { value: { buffer: Uint8Array.from(${JSON.stringify(pkt)}).buffer } } }); }
            finally { parseBufferedCurrentState = orig; }
            return { parsed, preset: state.selectedPreset, mode: state.stateMode, settled: fxReads.settled === fxReads.change, presetSettled: NanoLive.presetSettled() };
          })()`);
          got.push({ size: c.size, hdrOk, ...res, ok: hdrOk && res.parsed === 1 && res.preset === c.preset && res.mode === 'idle' && res.settled && res.presetSettled });
        }
        check('a single-packet 0xC1 state reply (503B [0xF7,0xC1], 260B, 510B) after a multi-packet lists exchange parses its own bytes instead of stale fxReads.answer', got.every(g => g.ok), JSON.stringify(got));

        // Overdue state request triggers a multipart lists retry; the original same-change F7 C1 arrives mid-retry;
        // the resumed multipart lists end uses an ordinary final header (0x20 0x80) and must still reach parseBufferedFE().
        const fullLists = [...lists('Z').slice(0, -4), ...stateOf(19, [3, 4, 5, 6])];
        const splitAt = fullLists.length - 32;
        const firstChunks = [];
        for (let i = 0; i < splitAt; i += 240) {
          const p = fullLists.slice(i, Math.min(i + 240, splitAt));
          firstChunks.push([0xFE, i === 0 ? 0x40 : 0x00, ...p]);
        }
        const finalChunk = [0x20, 0x80, ...fullLists.slice(splitAt)];
        const midState = sized(503, 27, [3, 4, 5, 6]);
        await leave('fakeS1');
        await join('fakeS1');
        await send(lists('X'));
        await waitFor(() => wrote('fakeS1', STATE));
        await js('state.library.requested = true; 0');
        const retryAt = await wrote('fakeS1', LISTS);
        await sleep(3100);
        await js('void requestCurrentPresetState(); 0');
        await waitFor(async () => (await wrote('fakeS1', LISTS)) > retryAt);
        const interleaved = await js(`(() => {
          const firstChunks = ${JSON.stringify(firstChunks)};
          const midState = ${JSON.stringify(midState)};
          const finalChunk = ${JSON.stringify(finalChunk)};
          const fullLen = ${fullLists.length};
          const rx = d => window.onC305({ target: { value: { buffer: Uint8Array.from(d).buffer } } });
          state.protocol.metadataLoaded = false;
          const beforeRetry = { withLists: fxReads.withLists, mode: state.stateMode, stateAsked: fxReads.kinds.state.asked.length, listsAsked: fxReads.kinds.lists.asked.length, owed: fxReads.owed };
          for (const ch of firstChunks) rx(ch);
          const pre = { mode: state.stateMode, stateBytesLen: state.stateBytes.length, fxBytesLen: fxReads.bytes.length, timer: state.stateTimer };
          const origClear = window.clearTimeout;
          let clearedOuter = false;
          window.clearTimeout = function (id) { if (id === pre.timer) clearedOuter = true; return origClear.apply(this, arguments); };
          const origState = parseBufferedCurrentState;
          let midParsed = 0;
          parseBufferedCurrentState = function () { midParsed++; return origState.apply(this, arguments); };
          try { rx(midState); }
          finally { window.clearTimeout = origClear; parseBufferedCurrentState = origState; }
          const afterMid = {
            midParsed,
            midPreset: state.selectedPreset,
            midSettled: fxReads.settled === fxReads.change,
            clearedOuter,
            mode: state.stateMode,
            stateBytesLen: state.stateBytes.length,
            fxBytesLen: fxReads.bytes.length,
            timerSame: state.stateTimer === pre.timer,
            owed: fxReads.owed,
            stateAsked: fxReads.kinds.state.asked.length,
            listsAsked: fxReads.kinds.lists.asked.length,
          };
          const origFE = parseBufferedFE;
          let feCalls = 0, feLen = 0, feTailOk = false;
          parseBufferedFE = function () {
            feCalls++;
            feLen = state.feBytes.length;
            feTailOk = state.feBytes.slice(-4).join() === '2,0,0,0';
            return origFE.apply(this, arguments);
          };
          try { rx(finalChunk); }
          finally { parseBufferedFE = origFE; }
          const afterEnd = {
            feCalls, feLen, feTailOk, fullLen,
            preset1: state.presetNames.get(1),
            selectedPreset: state.selectedPreset,
            mode: state.stateMode,
            fxBytesLen: fxReads.bytes.length,
            owed: fxReads.owed,
            listsAsked: fxReads.kinds.lists.asked.length,
            metadataLoaded: state.protocol.metadataLoaded,
          };
          return { beforeRetry, pre, afterMid, afterEnd };
        })()`);
        const ilOk = interleaved.beforeRetry.withLists === true
          && interleaved.beforeRetry.stateAsked === 1
          && interleaved.beforeRetry.listsAsked === 1
          && interleaved.beforeRetry.owed === 2
          && interleaved.pre.mode === 'current'
          && interleaved.pre.stateBytesLen > 0
          && interleaved.pre.fxBytesLen > 0
          && interleaved.pre.timer !== null
          && interleaved.afterMid.midParsed === 1
          && interleaved.afterMid.midPreset === 27
          && interleaved.afterMid.midSettled === true
          && interleaved.afterMid.clearedOuter === false
          && interleaved.afterMid.mode === 'current'
          && interleaved.afterMid.stateBytesLen === interleaved.pre.stateBytesLen
          && interleaved.afterMid.fxBytesLen === interleaved.pre.fxBytesLen
          && interleaved.afterMid.timerSame === true
          && interleaved.afterMid.owed === 1
          && interleaved.afterMid.stateAsked === 0
          && interleaved.afterMid.listsAsked === 1
          && interleaved.afterEnd.feCalls === 1
          && interleaved.afterEnd.feLen === interleaved.afterEnd.fullLen
          && interleaved.afterEnd.feTailOk === true
          && interleaved.afterEnd.preset1 === 'Z sound 1'
          && interleaved.afterEnd.selectedPreset === 19
          && interleaved.afterEnd.mode === 'idle'
          && interleaved.afterEnd.fxBytesLen === 0
          && interleaved.afterEnd.owed === 0
          && interleaved.afterEnd.listsAsked === 0
          && interleaved.afterEnd.metadataLoaded === true;
        check('an overdue-retry multipart lists reply whose same-change F7 C1 arrives mid-retry preserves outer routing and timeout so 20 80 reaches parseBufferedFE()', ilOk, JSON.stringify(interleaved));
        await leave('fakeS1'); await js('delete window.fakeS1; 0');
      };

      // A row chosen while the list is read again waits for it, unless something else is chosen or loaded meanwhile.
      const waitingChoice = async () => {
        const row = (n) => `document.querySelector('.preset-row[data-n="${n}"]').click()`, then = {
          'the current row': [row(1), []], 'another row': [row(7), [7]], 'another preset on the pedal': [devicePreset(9), []],
        }, loads = {};
        for (const [what, [run]] of Object.entries(then)) {
          await ready('fakeX4'); const listed = await wrote('fakeX4', LISTS);
          await js('void renamePresetTo(20, "Fresh Name"); 0'); await waitFor(async () => (await wrote('fakeX4', LISTS)) > listed);
          await js(`state.presetDirty = false; ${row(4)}; 0`); await sleep(100); await js(`${run}; 0`); await sleep(100);
          await send(lists('X', { 20: len(18, [...len(1, str('Fresh Name')), ...len(4, [...len(1, str('x')), ...len(2, str('x'))])]) })); await sleep(700);
          loads[what] = (await js('fakeX4.writes.filter(x => / 1D 00 00 00$/.test(x))')).map(x => parseInt(x.split(' ')[5], 16) + 1);
          await leave('fakeX4');
        }
        await ready('fakeX4'); { const listed = await wrote('fakeX4', LISTS); await js('void renamePresetTo(20, "Fresh Name"); 0'); await waitFor(async () => (await wrote('fakeX4', LISTS)) > listed); }
        await js(`state.presetDirty = false; toast("-"); ${row(4)}; 0`); await sleep(100); await leave('fakeX4'); await sleep(200);
        check('… and when the connection is lost meanwhile, the editor says that', (await toasted()) === 'The connection to the pedal was lost, so preset 4 was not loaded.', await toasted());
        // An arrow key in the list loads its preset a moment later.
        await ready('fakeX4'); await js(`state.presetDirty = false; document.getElementById("presetList").dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true })); ${row(1)}; 0`); await sleep(500);
        loads['the current row after an arrow key'] = (await js('fakeX4.writes.filter(x => / 1D 00 00 00$/.test(x))')).length;
        check('a preset chosen while the list is read again is not loaded once something else was chosen, also the current row, or the pedal loaded another', JSON.stringify(loads) === JSON.stringify({ 'the current row': [], 'another row': [7], 'another preset on the pedal': [], 'the current row after an arrow key': 0 }), JSON.stringify(loads));
        await leave('fakeX4'); await js('["fakeX1", "fakeX2", "fakeX3", "fakeX4", "__let"].forEach(k => delete window[k]); 0');
      };

      // The connection is lost after a frame went out: the pedal may have taken it, so it is never called not sent.
      const lostWhileSending = async () => {
        const GONE = 'GATT Server is disconnected. Cannot perform GATT operations.', orders = {
          'the link goes before the write is reported as done': { hold: true }, 'the link goes before the write is reported as failed': { hold: true, fail: GONE },
          'the link goes after the write is reported as done': {}, 'the failed write is the first sign of it': { fail: GONE, silent: true },
        }, actions = {
          assign_footswitch: [{ footswitch: 'IA', preset: 7 }, /^TX Assign preset 7/, Object.keys(orders)],
          rename: [{ name: 'Fresh Name' }, /^TX Rename preset 1/, Object.keys(orders)],
          save: [{}, /^TX save preset 1/, Object.keys(orders).filter(o => /failed/.test(o))],
          save_as: [{ number: 7, name: 'Fresh Name' }, /^TX save preset 7/, Object.keys(orders)],
        };
        // `answer`: the pedal's answer, which comes before the link goes. What the editor says, and what it has of the pedal after that.
        const run = async (tool, { hold, fail = '', silent }, answer = '') => {
          const [args, label] = actions[tool], out = () => js(`__ui.logs.filter(l => ${label}.test(l.text)).length`);
          await ready('fakeZ'); const before = await out();
          await js(`state.presetDirty = ${tool === 'save'}; window.__done = __agent.run('${tool}', ${JSON.stringify(args)}, 'Test'); 0`); await waitFor('!!document.querySelector(".modal .btn.primary")');
          if (hold) await js('fakeZ.hold = new Promise(r => { window.__let = r; }); 0');
          if (silent) await js(`fakeZ.device.gatt.connected = false; fakeZ.fail = ${JSON.stringify(fail)}; 0`);
          await js('document.querySelector(".modal .btn.primary").click(); 0'); await waitFor(async () => (await out()) > before);
          if (!hold && !fail) await waitFor('!gattWritePumpRunning');
          if (answer) { await js(answer); await sleep(50); }
          if (!silent) await js(`fakeZ.device.gatt.disconnect(); fakeZ.fail = ${JSON.stringify(fail)}; ${hold ? 'setTimeout(__let, 10);' : ''} 0`);
          const r = await js('__done'), seen = await js('[document.getElementById("toast").textContent, state.connected, state.presetNames.size, Object.values(state.presetSlots).join()]');
          if (seen[1]) await leave('fakeZ');
          return { r, seen };
        };
        for (const [tool, [, , which]] of Object.entries(actions)) {
          const said = {};
          for (const o of which) { const { r, seen } = await run(tool, orders[o]); said[o] = [r.ok, r.error || r.result, seen[0] === r.error]; }
          check('the connection is lost after ' + { assign_footswitch: 'a footswitch assignment', rename: 'a rename', save: 'a save', save_as: 'a Save as' }[tool] + ' went out: the editor and the assistant are told that it could not be confirmed', Object.values(said).every(([ok, why, toasted]) => ok === false && /^The connection to the pedal was lost, so the editor could not confirm /.test(why) && toasted), JSON.stringify(said));
        }
        // Refused with the link up is the one case in which it did not reach the pedal.
        await ready('fakeZ'); await js('fakeZ.fail = "GATT operation failed for unknown reason."; state.presetDirty = false; 0'); await js('__nanoAgentUI.assignFootswitch("a1", 6)');
        check('… an assignment that the link refused did not reach the pedal', (await toasted()) === 'The assignment of footswitch IA did not reach the pedal.', await toasted()); await js('fakeZ.fail = ""; 0'); await leave('fakeZ');
        // The answer came, then the link went before the write was reported: it was done, but nothing of it is written into what belongs to the next connection.
        const yes = (type, field) => `window.onC305({ target: { value: { buffer: buildFrame([0x08, 6, ${field}0x20, 1], ${type}).buffer } } }); 0`;
        const assigned = await run('assign_footswitch', orders['the link goes before the write is reported as done'], yes(30, '')), saved = await run('save_as', orders['the link goes before the write is reported as done'], yes(4, '0x18, 6, ')), renamed = await run('rename', orders['the link goes before the write is reported as done'], yes(112, '0x18, 0, '));
        check('an action confirmed right before the connection is lost leaves nothing in the state of the next one', [assigned, saved, renamed].every(({ r }) => r.ok) && [assigned, saved, renamed].every(({ seen }) => seen[1] === false && seen[2] === 0 && seen[3] === '-1,-1,-1,-1'), JSON.stringify([assigned, saved, renamed]));
        await js('["fakeZ", "__let", "__done"].forEach(k => delete window[k]); 0');
      };

      // Save as into a preset where an earlier save was not answered: only the pedal's own word confirms it, on this connection.
      const saveAsConfirmed = async () => {
        const yes = 'window.onC305({ target: { value: { buffer: buildFrame([0x08, 6, 0x18, 6, 0x20, 1], 4).buffer } } }); 0', entry = (name) => len(18, [...len(1, name), ...len(4, [...len(1, str('x')), ...len(2, str('x'))])]);
        const saveAs = async (k, name, ms) => {
          const before = await wrote(k, SAVE), tried = await js('__ui.logs.filter(l => /^TX save preset 7/.test(l.text)).length');
          await js(`window.__saveAsMs(${ms}); state.presetDirty = false; window.__saved = __agent.run('save_as', ${JSON.stringify({ number: 7, name })}, 'Test').then(r => window.__said = r); 0`);
          await waitFor('!!document.querySelector(".modal .btn.primary")'); await js('document.querySelector(".modal .btn.primary").click(); 0');
          await waitFor(async () => (await js('__ui.logs.filter(l => /^TX save preset 7/.test(l.text)).length')) > tried); return before;
        };
        const unanswered = async (k) => { await ready(k); await saveAs(k, 'Older Name', 300); const first = await js('__saved'); await answerAll(); return first; };
        const lost = {};
        // The names are gone with the connection, and a preset without one is shown as "Preset 7".
        for (const k of ['fakeY1', 'fakeY2']) {
          const first = await unanswered(k); await saveAs(k, 'Preset 7', 4000); await js(`${k}.device.gatt.disconnect()`); await waitFor('!state.connected');
          if (k === 'fakeY2') { await ready('fakeY3'); await js(yes); }   // an answer on the next connection is none for it either
          lost[k] = [first.error, await js('__saved')]; if (k === 'fakeY2') await leave('fakeY3');
        }
        check('Save as again: a lost connection confirms nothing, also when the name asked for is the one shown without a list, or an answer comes on the next connection', Object.values(lost).every(([first, r]) => /did not confirm/.test(first) && r.ok === false && /^The connection to the pedal was lost, so the editor could not confirm the save as preset 7/.test(r.error)), JSON.stringify(lost));
        // A list in which that preset's name can't be read. Then one that has it.
        await unanswered('fakeY4'); let asked = await wrote('fakeY4', LISTS); await saveAs('fakeY4', 'Preset 7', 2500); await waitFor(async () => (await wrote('fakeY4', LISTS)) > asked);
        await send(lists('X', { 7: entry([0x41, 0x01, 0x42]) })); const unreadable = [await js('[state.presetNames.has(7), NanoLive.positionsKnown()]'), await js('__saved')]; await answerAll();
        await leave('fakeY4'); await unanswered('fakeY4'); asked = await wrote('fakeY4', LISTS); await saveAs('fakeY4', 'Preset 7', 4000); await waitFor(async () => (await wrote('fakeY4', LISTS)) > asked);
        await send(lists('X', { 7: entry(str('Preset 7')) })); await waitFor(() => wrote('fakeY4', ASSIGN)); const readable = await js('__saved');
        check('… only the name in the list does, not the one shown for a preset whose name can’t be read', unreadable[0].join() === 'false,true' && unreadable[1].ok === false && /can’t tell whether/.test(unreadable[1].error) && readable.ok === true && readable.result.sent === true, JSON.stringify([unreadable, readable]));
        await leave('fakeY4');
        // A save the link refused: the pedal has none to answer, so the next answer is the next one's.
        await ready('fakeY5'); await js('fakeY5.fail = "GATT operation failed for unknown reason."; 0'); await saveAs('fakeY5', 'Same Name', 4000); const refusedSave = await js('__saved'); await js('fakeY5.fail = ""; 0'); await answerAll();
        await saveAs('fakeY5', 'Same Name', 1500); await waitFor(() => wrote('fakeY5', SAVE)); await js(yes); const afterRefused = await js('__saved');
        check('… and a save the link refused leaves no answer missing: the next one is confirmed by its own', /write did not go through/.test(refusedSave.error) && afterRefused.ok === true && afterRefused.result.number === 7, JSON.stringify([refusedSave, afterRefused]));
        await leave('fakeY5');
        // A move whose answer can't come any more.
        await ready('fakeY6'); await js('state.presetDirty = false; toast("-"); window.__moved = __movePresetOrder(4, 9); 0'); await waitFor(() => wrote('fakeY6', '/ 8F 00 00 00$/')); const t0 = Date.now(); await leave('fakeY6'); await js('__moved');
        const ended = [Date.now() - t0 < 5000, await toasted(), await js('__ui.presetReorderBusy')];
        check('a move that waits for its answer ends with the connection, and the editor says so', ended[0] && /^The connection to the pedal was lost, so the editor could not confirm the move\./.test(ended[1]) && !ended[2], JSON.stringify(ended));
        await js('window.__saveAsMs(10000); ["fakeY1", "fakeY2", "fakeY3", "fakeY4", "fakeY5", "fakeY6", "__saved", "__said"].forEach(k => delete window[k]); 0');
      };

      // A rename is done once the pedal says so for this preset, or the list that is read after it has the new name.
      const renameConfirmed = async () => {
        const RENAMES = '/ 6F 00 00 00$/', says = (index, ok) => js(`window.onC305({ target: { value: { buffer: buildFrame([0x18, ${index}${ok ? ', 0x20, 1' : ''}], 112).buffer } } }); 0`);
        const named = (name) => [...lists('X', { 1: len(18, [...len(1, str(name)), ...len(4, [...len(1, str('x')), ...len(2, str('x'))])]) }).slice(0, -4), ...stateOf(1, [3, 4, 5, 6])];
        // Asks for it and returns once it went out, and the list was asked for after it.
        const rename = async (k, name, ms) => {
          const before = await wrote(k, RENAMES), asked = await wrote(k, LISTS);
          await js(`window.__saveAsMs(${ms}); state.presetDirty = false; delete window.__said; window.__renamed = __agent.run('rename', ${JSON.stringify({ name })}, 'Test').then(r => window.__said = r); 0`);
          await waitFor('!!document.querySelector(".modal .btn.primary")'); await js('document.querySelector(".modal .btn.primary").click(); 0');
          await waitFor(async () => (await wrote(k, RENAMES)) > before && (await wrote(k, LISTS)) > asked);
        };
        // What was said so far, and the name this editor has for preset 1.
        const now = async () => { await sleep(200); return js('[window.__said ? window.__said.ok : "waits", state.presetNames.get(1)]'); }, ended = async () => { const r = await js('__renamed'); return [r.ok, r.error || r.result, (await toasted()) === (r.error || 'Renamed preset 1 to ' + r.result.name), await js('state.presetNames.get(1)')]; };
        await ready('fakeR'); await rename('fakeR', 'Fresh Name', 4000);
        const early = await now(); await says(5, true); const other = await now(); await says(0, true); const yes = await ended();
        check('a rename is done only once the pedal has confirmed it, for this preset', early.join() === 'waits,X sound 1' && other.join() === 'waits,X sound 1' && yes[0] === true && yes[1].renamed === true && yes[2] && yes[3] === 'Fresh Name', JSON.stringify([early, other, yes]));
        await answerAll(); await rename('fakeR', 'Fresh Name', 4000); await says(0, false); const no = await ended(); await answerAll();
        check('a rename the pedal refused: the editor and the assistant are told, the old name stays and the list is read', no[0] === false && no[1] === 'The pedal refused the new name, so preset 1 was not renamed.' && no[2] && no[3] === 'X sound 1' && (await js('NanoLive.positionsKnown()')), JSON.stringify(no));
        // No answer. The list comes before the editor stops waiting for one, or after it.
        const silent = {};
        for (const [what, ms, name] of [['new name in the list, early', 4000, 'Fresh Name'], ['new name in the list, late', 300, 'Fresh Name'], ['old name in the list', 300, 'X sound 1']]) {
          await rename('fakeR', 'Fresh Name', ms); if (ms < 1000) { await js('window.__saveAsMs(4000)'); await sleep(300); }
          const waits = await now(); await send(named(name)); silent[what] = [waits, await ended()]; await leave('fakeR'); await ready('fakeR');
        }
        const [soon, late, old] = Object.values(silent);
        check('a rename without an answer is confirmed by the new name in the list that was asked for after it, and not before', [soon, late].every(([waits, r]) => waits.join() === 'waits,X sound 1' && r[0] === true && r[1].renamed === true && r[2] && r[3] === 'Fresh Name'), JSON.stringify([soon, late]));
        check('… and without it in the list it is not: the editor and the assistant are told the name that is there', old[0].join() === 'waits,X sound 1' && old[1][0] === false && old[1][1] === 'The pedal did not confirm the new name of preset 1. Read again, the preset is called X sound 1. Nothing was sent again.' && old[1][2] && old[1][3] === 'X sound 1', JSON.stringify(old));
        // An earlier one of the same preset was not answered: the next answer can be that one's.
        const again = {};
        for (const what of ['both are answered', 'one answer, the older name in the list']) {
          await rename('fakeR', 'Older Name', 300); await send(named('X sound 1')); await js('__renamed'); await answerAll();
          await rename('fakeR', 'Newer Name', 1500); await says(0, true); const one = await now();
          if (what === 'both are answered') await says(0, true); else await send(named('Older Name'));
          again[what] = [one, await ended()]; await leave('fakeR'); await ready('fakeR');
        }
        const [both, single] = Object.values(again);
        check('an answer that can be the one to an older rename does not confirm the new one', [both, single].every(([one]) => one.join() === 'waits,X sound 1') && both[1][0] === true && both[1][3] === 'Newer Name' && single[1][0] === false && /is called Older Name\./.test(single[1][1]) && single[1][3] === 'Older Name', JSON.stringify(again));
        await js('fakeR.fail = "GATT operation failed for unknown reason."; toast("-"); 0'); const refused = await js('renamePresetTo(1, "Fresh Name")'); await js('fakeR.fail = ""; 0');
        check('… and one that the link refused did not go through', refused === 'Rename failed: the Bluetooth write did not go through.' && (await js('state.presetNames.get(1)')) === 'X sound 1', JSON.stringify(refused));
        // A free preset is shown as "Empty", which is not its name. (No other one is free: a name that is shown twice is refused before.)
        const sound = (name) => len(18, [...len(1, str(name)), ...len(4, [...len(1, str('x')), ...len(2, str('x'))])]), used = Object.fromEntries(Array.from({ length: 24 }, (_, i) => [i + 41, sound('X sound ' + (i + 41))]));
        const whole = (odd, n = 1) => [...lists('X', odd).slice(0, -4), ...stateOf(n, [3, 4, 5, 6])], free = { ...used, 1: len(18, EMPTY) };
        const again1 = async (odd = {}, n = 1) => { await leave('fakeR'); await ready('fakeR'); await js('state.protocol.metadataLoaded = false; void refreshLists(); 0'); await answerAll('X', n, 3, odd); };
        const calledEmpty = {};
        for (const [what, odd] of [['still free', free], ['named that', { ...used, 1: sound('Empty') }]]) {
          await again1(free); const before = await js('__nanoAgentUI.presetEmpty(1)'); await rename('fakeR', 'Empty', 300); await js('window.__saveAsMs(4000)'); await send(whole(odd));
          calledEmpty[what] = [before, await ended(), await js('__nanoAgentUI.presetEmpty(1)')];
        }
        const [stillFree, namedThat] = Object.values(calledEmpty);
        check('a free preset is not renamed to “Empty” because it is shown like that, and it stays free', stillFree[0] && stillFree[1][0] === false && /Read again, the preset is empty\. Nothing was sent again\.$/.test(stillFree[1][1]) && stillFree[1][2] && stillFree[2], JSON.stringify(stillFree));
        check('… and the list confirms it once the preset is really called “Empty”', namedThat[0] && namedThat[1][0] === true && namedThat[1][1].renamed === true && namedThat[1][2] && !namedThat[2], JSON.stringify(namedThat));
        // An answer that names no preset may be preset 1's, or not: the list decides.
        const bare = (type, fields) => js(`window.onC305({ target: { value: { buffer: buildFrame([0x08, 6, ${fields}], ${type}).buffer } } }); 0`), YES = '0x20, 1', NO = '0x20, 0', unnamed = {};
        for (const [what, says1, name] of [['yes, new name', YES, 'Fresh Name'], ['no, new name', NO, 'Fresh Name'], ['yes, old name', YES, 'X sound 1'], ['yes, no list', YES, '']]) {
          await again1(); if (!name) await js('NanoLive.hooks.listQuietMs = 300; 0');
          await rename('fakeR', 'Fresh Name', name ? 4000 : 300); await bare(112, says1); const waits = await now();
          if (name) await send(named(name)); unnamed[what] = [waits.join(), await ended()]; await js('NanoLive.hooks.listQuietMs = 4000; 0');
        }
        const [yesNew, noNew, yesOld, yesNone] = Object.values(unnamed), waited = (r) => r[0] === 'waits,X sound 1' && r[1][2];
        check('an answer to a rename that names no preset decides nothing: the new name in the list confirms it', [yesNew, noNew].every(r => waited(r) && r[1][0] === true && r[1][1].renamed === true && r[1][3] === 'Fresh Name'), JSON.stringify([yesNew, noNew]));
        check('… with the old name in the list it is not confirmed', waited(yesOld) && yesOld[1][0] === false && /Read again, the preset is called X sound 1\./.test(yesOld[1][1]) && yesOld[1][3] === 'X sound 1', JSON.stringify(yesOld));
        check('… nor without a list', yesNone[1][0] === false && /did not confirm the new name of preset 1\. It could not be read again either/.test(yesNone[1][1]) && yesNone[1][3] === 'X sound 1', JSON.stringify(yesNone));
        // The same for Save as, a delete and a move.
        const saveAs = async (number, name, ms) => {
          const before = await wrote('fakeR', SAVE), asked = await wrote('fakeR', LISTS); await js(`window.__saveAsMs(${ms}); state.presetDirty = false; delete window.__said; window.__renamed = __agent.run('save_as', ${JSON.stringify({ number, name })}, 'Test').then(r => window.__said = r); 0`);
          await waitFor('!!document.querySelector(".modal .btn.primary")'); await js('document.querySelector(".modal .btn.primary").click(); 0'); await waitFor(async () => (await wrote('fakeR', SAVE)) > before && (await wrote('fakeR', LISTS)) > asked);
        }, stored = {};
        for (const name of ['Fresh Name', 'X sound 1']) { await again1({}, 2); await saveAs(1, 'Fresh Name', 1500); await bare(4, YES); const waits = (await now())[0]; await send(whole({ 1: sound(name) }, 2)); stored[name] = [waits, await js('__renamed')]; }
        check('… the same for Save as as preset 1', stored['Fresh Name'][0] === 'waits' && stored['Fresh Name'][1].ok === true && stored['X sound 1'][0] === 'waits' && stored['X sound 1'][1].ok === false && /did not confirm the save as preset 1/.test(stored['X sound 1'][1].error), JSON.stringify(stored));
        await again1(); await saveAs(7, 'Older Name', 300); await js('__renamed'); await answerAll(); await saveAs(7, 'Empty', 1500); await send(whole({ 7: len(18, EMPTY) })); const label = await js('__renamed');
        check('… and a free preset shown as “Empty” confirms no Save as with that name', label.ok === false && /can’t tell whether/.test(label.error), JSON.stringify(label));
        const erase = `document.querySelector('.preset-row[data-n="12"]').dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: 60, clientY: 200 })); ${ctxItem('Delete')}.click(); setTimeout(() => document.querySelector(".modal .btn.primary").click(), 100); 0`, gone = {};
        for (const [what, fields, odd] of [['no preset, gone', YES, { 12: len(18, EMPTY) }], ['no preset, there', YES, {}], ['another preset', '0x18, 4, ' + YES, null]]) {
          await again1(); const asked = await wrote('fakeR', LISTS); await js('toast("-"); ' + erase); await waitFor(() => wrote('fakeR', '/ 32 00 00 00$/')); await waitFor(async () => (await wrote('fakeR', LISTS)) > asked); await bare(51, fields); await sleep(250);
          const waits = await toasted(); if (odd) await send(whole(odd)); else await bare(51, '0x18, 11, ' + YES); await waitFor(async () => (await toasted()) !== '-'); gone[what] = [waits, await toasted()];
        }
        check('… a delete: one that names no preset is decided by the list, one for another preset is not its answer', Object.values(gone).every(r => r[0] === '-') && gone['no preset, gone'][1] === 'Preset 12 deleted' && /did not confirm deleting preset 12/.test(gone['no preset, there'][1]) && gone['another preset'][1] === 'Preset 12 deleted', JSON.stringify(gone));
        const moves = {}, shifted = Object.fromEntries([2, 3, 4, 5, 1].map((n, i) => [i + 1, sound('X sound ' + n)]));
        for (const [what, odd, n] of [['moved', shifted, 5], ['not moved', {}, 1]]) { await again1(); await js('state.presetDirty = false; toast("-"); window.__moved = __movePresetOrder(0, 4); 0'); await waitFor(() => wrote('fakeR', '/ 8F 00 00 00$/')); await bare(144, '0x20, 4, 0x28, 1'); await answerAll('X', n, 3, odd); moves[what] = [await js('__moved'), await toasted()]; }
        check('… and a move whose answer leaves out position 1: the order in the list tells', moves.moved[0] === true && moves.moved[1] === 'Moved preset 1 to position 5.' && moves['not moved'][0] === false && /^The pedal did not confirm the move\. The list shows its order as it is now\./.test(moves['not moved'][1]), JSON.stringify(moves));
        await leave('fakeR'); await js('window.__saveAsMs(10000); ["fakeR", "__renamed", "__said", "__moved"].forEach(k => delete window[k]); 0');
      };

      // Save asks for the state to check it. The connection is lost, and the next one has the same preset loaded, without unsaved changes.
      const saveCheckedOnItsLink = async () => {
        await ready('fakeS1'); await js(`state.presetDirty = true; window.__kept = [showSaveResult, clearLocalEdit]; window.__told = []; window.__cleared = 0;
          window.showSaveResult = (...a) => { __told.push(a[1] || 'saving'); return __kept[0](...a); }; window.__saved = __nanoAgentUI.doSave(); 0`);
        await waitFor(() => wrote('fakeS1', SAVE)); const asked = await wrote('fakeS1', STATE); await waitFor(async () => (await wrote('fakeS1', STATE)) + (await wrote('fakeS1', LISTS)) > asked + 1);
        await js('fakeS1.device.gatt.disconnect(); window.clearLocalEdit = () => { __cleared++; return __kept[1](); }; 0'); await waitFor('!state.connected');
        await ready('fakeS2'); const r = await js('__saved'), seen = await js('[__told.join(), __cleared, state.connected]');
        check('a clean state of the next connection does not confirm a save, and clears no edits made there', r.ok === false && /^The connection to the pedal was lost, so the editor could not confirm the save of preset 1\./.test(r.text) && seen[0] === 'saving,error' && seen[1] === 0 && seen[2], JSON.stringify([r, seen]));
        await js('[window.showSaveResult, window.clearLocalEdit] = __kept; ["fakeS1", "__kept", "__told", "__cleared", "__saved"].forEach(k => delete window[k]); 0'); await leave('fakeS2'); await js('delete window.fakeS2; 0');
      };

      // One answer that never comes. The page counts here as it does with a pedal; nothing is taken back, as the demo pedal does.
      // The list is in order from 1, the preset 5 is moved to 10 with 1 loaded.
      const answersMissing = async () => {
        const on = len(31, [0, 1, 1, 1, 1]), green = num(48, 27);   // Pre FX 1 is on, with an effect that has values to read
        const stateOn = (n) => { const s = stateOf(n, [3, 4, 5, 6]), off = len(31, [1, 1, 1, 1, 1]).join(), at = s.findIndex((_, i) => s.slice(i, i + on.length).join() === off); return [...s.slice(0, at), ...on, ...s.slice(at + on.length, -4), ...green, 2, 0, 0, 0]; };
        const whole = (tag, n, odd) => [...lists(tag, odd).slice(0, -4), ...stateOn(n)];   // the lists come with the state
        const MOVE = '/ 8F 00 00 00$/', READ = '/ 89 00 00 00$/', sent = (k) => js(`${k}.writes.length`), from = (k, at) => js(`${k}.writes.slice(${at})`);
        const moved = [...Array.from({ length: 64 }, (_, i) => i + 1)], order = moved.slice(); order.splice(4, 1); order.splice(9, 0, 5);
        const after = Object.fromEntries(order.slice(0, 40).map((n, i) => [i + 1, len(18, n > 40 ? EMPTY : [...len(1, str('U sound ' + n)), ...len(4, [...len(1, str('x')), ...len(2, str('x'))])])]));
        const unread = () => js('__nanoAgentUI.pedalUnread()'), idle = () => waitFor('!state.presetLoadTimer && gattWriteQueue.length === 0 && !gattWritePumpRunning');
        const start = async (k) => {
          await js('window.__waits = { ...__reorderTimeouts }; Object.assign(__reorderTimeouts, { list: 900, state: 300 }); 0');
          await join(k); await send(whole('U', 1)); await waitFor(() => wrote(k, STATE)); await js('state.library.requested = true; 0'); await send(stateOn(1)); await waitFor(() => wrote(k, READ)); await readsIdle(); await settle();
          await js('state.presetDirty = false; toast("-"); window.__moved = __movePresetOrder(4, 9); 0');
          await waitFor(() => wrote(k, MOVE)); const at = await sent(k);
          await js(`window.onC305({ target: { value: { buffer: buildFrame([0x08, 6, 0x18, 4, 0x20, 9, 0x28, 1], 144).buffer } } })`);
          await waitFor(async () => (await from(k, at)).some(w => /^06 C0 08 03 01/.test(w)));
          return at;
        };
        const answer = async (k, at, what) => {   // the answer to the request that was written last
          await waitFor(async () => (await from(k, at)).some(w => / 01 00 00 00$/.test(w)), { timeout: 6000 });
          const asked = (await from(k, at)).filter(w => / 01 00 00 00$/.test(w)).pop();
          await send(/^06/.test(asked) ? whole('U', what, after) : stateOn(what)); await idle(); await settle();
        };
        // The state is the one that gets lost.
        let at = await start('fakeU'); await send(whole('U', 1, after)); await waitFor(async () => (await from('fakeU', at)).some(w => /^0C C0 08 03 18 01/.test(w)));
        await js('__moved'); const then = [await unread(), await js('state.presetNames.get(10)')]; await sleep(3100);
        const reads = await wrote('fakeU', READ), tries = [];
        for (let i = 0; i < 3 && (i === 0 || tries[i - 1]); i++) { at = await sent('fakeU'); await js('void refreshLists(); 0'); await answer('fakeU', at, 1); tries.push(await unread()); }
        check('a state answer lost after a move: Refresh settles which preset is loaded all the same', /doesn’t know which preset/.test(then[0]) && then[1] === 'U sound 5' && tries[tries.length - 1] === '' && tries.length === 1 && (await js('JSON.stringify(Object.values(state.presetSlots))')) === '[2,3,4,5]', JSON.stringify([then, tries]));
        at = await sent('fakeU'); await js('state.presetDirty = true; void __nanoAgentUI.doSave(); 0'); await waitFor(() => wrote('fakeU', SAVE)); await answer('fakeU', at, 1); await settle();
        check('… and an edit can be saved, to the right preset', (await js('fakeU.writes.filter(w => / 03 00 00 00$/.test(w))')).join().startsWith('13 C0 08 01 18 00 ') && (await js('document.getElementById("toast").textContent')) === 'Saved to preset 1, U sound 1', JSON.stringify([await js('fakeU.writes.filter(w => / 03 00 00 00$/.test(w))'), await js('document.getElementById("toast").textContent')]));
        check('… but no effect values are read while the lost answer may still come', (await wrote('fakeU', READ)) === reads, JSON.stringify([reads, await wrote('fakeU', READ)]));
        // The library is asked for a moment after each connect. Its answer can still be missing when the state comes with the lists.
        const asks = await wrote('fakeU', '/ 4C 00 00 00$/'); await js('requestLibraryContent(); 0'); await waitFor(async () => (await wrote('fakeU', '/ 4C 00 00 00$/')) > asks, 12000);
        const saves = await wrote('fakeU', SAVE); at = await sent('fakeU'); await js('toast("-"); state.presetDirty = true; void __nanoAgentUI.doSave(); 0'); await waitFor(async () => (await wrote('fakeU', SAVE)) > saves); await answer('fakeU', at, 1); await settle();
        const told = await js('[document.getElementById("toast").textContent, state.libraryRx, state.stateMode]');
        check('… nor does it keep a save from being confirmed while the library is still waited for', told.join('|') === 'Saved to preset 1, U sound 1|waiting|idle', JSON.stringify(told));
        await js('clearTimeout(state.libraryTimer); state.libraryRx = null; 0');
        await js('__ui.answerMissingMs = 500; __ui.selected = "pre1"; render()'); await frame();
        const said = await js('[document.getElementById("linkNotice").hidden, document.getElementById("linkNotice").textContent, document.querySelector(".fx-read-status")?.textContent || ""]');
        check('… and the editor says so and offers to connect again', said[0] === false && /effect values can’t be read until you connect again\.Connect again$/.test(said[1]) && /can’t be read on this connection/.test(said[2]), JSON.stringify(said));
        // After an assignment the state is asked for by the editor itself. The lost answer comes after all then, from before the move.
        at = await sent('fakeU'); await js('setAmpKnob("gain", 60); state.selectedPreset === 1 && writeC304("Assign", __footswitchFrame("b2", 7)); 0'); const asksItself = await waitFor(async () => (await from('fakeU', at)).some(w => /^06 C0 08 03 01/.test(w)), { timeout: 6000 });
        check('… after an assignment the editor asks for the state by itself, also while the lost answer is missing', Boolean(asksItself), JSON.stringify(await from('fakeU', at)));
        await send(stateOn(9)); const old = await js('[state.selectedPreset, fxReads.owed]');
        await answer('fakeU', at, 1); await sleep(400); at = (await sent('fakeU')) - 1; await answer('fakeU', at, 1); await waitFor(async () => (await wrote('fakeU', READ)) > reads, { timeout: 6000 });
        check('… the late answer itself is not taken over, and once all are in, the values are read again', old[0] === 1 && (await js('[state.selectedPreset, fxReads.owed].join()')) === '1,0' && (await wrote('fakeU', READ)) > reads && (await js('document.getElementById("linkNotice").hidden')), JSON.stringify([old, await js('[state.selectedPreset, fxReads.owed]'), reads, await wrote('fakeU', READ)]));
        await leave('fakeU');
        // The list is the one that gets lost; the state comes.
        at = await start('fakeV'); await waitFor(async () => (await from('fakeV', at)).some(w => /^0C C0 08 03 18 01/.test(w)), 9000); await send(stateOn(1)); await js('__moved'); await settle();
        await js('NanoLive.hooks.listQuietMs = 300'); await waitFor('!NanoLive.readingList', 9000); await settle();
        const stale = await js('[document.querySelector(\'.preset-row[data-n="9"] .t\').textContent, NanoLive.positionsKnown(), __ui.presetUnknown]');
        const ways = {
          'a row': 'document.querySelector(\'.preset-row[data-n="9"]\').click()', 'its menu': `document.querySelector('.preset-row[data-n="9"]').dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: 60, clientY: 200 })); ${ctxItem('Load')}.click()`,
          'the footswitch strip': 'document.querySelector(\'[data-fk="fs-a1"]\').click()', 'its menu, a footswitch': `document.querySelector('.preset-row[data-n="9"]').dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: 60, clientY: 200 })); ${ctxItem('Assign to footswitch IA')}.click()`,
          'the filter': 'document.getElementById("presetFilter").value = "U sound 9"; document.getElementById("presetFilter").dispatchEvent(new Event("input")); document.getElementById("presetFilter").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); document.getElementById("presetFilter").value = ""; document.getElementById("presetFilter").dispatchEvent(new Event("input"))',
          'an arrow key in the list': 'document.getElementById("presetList").dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }))',
          'an arrow key': `document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", ${MOD === 'meta' ? 'metaKey' : 'ctrlKey'}: true, bubbles: true, cancelable: true }))`,
        }, loads = {};
        for (const [way, run] of Object.entries(ways)) { at = await sent('fakeV'); await js(`state.presetDirty = false; toast("-"); ${run}; 0`); await sleep(400); loads[way] = [(await from('fakeV', at)).filter(w => / 1D 00 00 00$/.test(w)).length, await js('document.getElementById("toast").textContent'), await js('state.selectedPreset')]; await js('document.querySelector(".ctx-bg")?.remove(); 0'); if (loads[way][0]) { await js('void requestCurrentPresetState(); 0'); await send(stateOn(1)); await settle(); } }
        check('the list lost after a move: the old rows load and assign nothing', stale[0] === 'U sound 9' && stale[1] === false && stale[2] === false && Object.entries(loads).every(([way, r]) => r[0] === 0 && r[2] === 1 && /^The preset list (is being read again|has not been read)/.test(r[1])), JSON.stringify([stale, loads]));
        at = await sent('fakeV'); await js('NanoLive.hooks.listQuietMs = 4000; void refreshLists(); 0'); await answer('fakeV', at, 1);
        for (let i = 0; i < 3 && !(await js('NanoLive.positionsKnown()')); i++) { at = (await sent('fakeV')) - 1; await answer('fakeV', at, 1); }
        await waitFor(async () => (await unread()) === '', 4000);
        const back = [await unread(), await js('document.querySelector(\'.preset-row[data-n="9"] .t\').textContent')]; at = await sent('fakeV');
        await js('state.presetDirty = false; document.querySelector(\'.preset-row[data-n="9"]\').click()'); await waitFor(async () => (await from('fakeV', at)).some(w => / 1D 00 00 00$/.test(w)));
        check('… Refresh brings the new order, and with it Save and the rows', back[0] === '' && back[1] === 'U sound 10' && (await js('state.selectedPreset')) === 9, JSON.stringify(back));
        await leave('fakeV');
        // Both get lost: nothing asked for on this connection can be told from them.
        at = await start('fakeW'); await waitFor(async () => (await from('fakeW', at)).some(w => /^0C C0 08 03 18 01/.test(w)), 9000); await js('__moved'); await sleep(3100);
        at = await sent('fakeW'); await js('void refreshLists(); 0'); await answer('fakeW', at, 1); at = await sent('fakeW'); await sleep(3100); await js('render()'); await frame();
        const lost = await js('[__nanoAgentUI.pedalUnread(), document.getElementById("linkNotice").hidden, document.getElementById("linkNotice").textContent]'), save = await js('__nanoAgentUI.doSave().then(r => r.text)');
        check('the list and the state lost: the editor says that only a new connection helps', /Click Connect again\.$/.test(save) && lost[1] === false && /can’t save\. Connect again to go on\.Connect again$/.test(lost[2]), JSON.stringify([lost, save]));
        await js('fakeW.writes.length = 0; document.getElementById("linkNoticeConnect").click()'); await waitFor(() => wrote('fakeW', LISTS), 6000); await send(whole('U', 1, after)); await waitFor(() => wrote('fakeW', STATE)); await send(stateOn(1)); await settle();
        check('… and “Connect again” makes one, with everything known again', (await js('state.connected && fakeW.device.gatt.connected')) && (await unread()) === '' && (await js('fakeW.disconnects')) > 0 && (await js('document.getElementById("linkNotice").hidden')), JSON.stringify([await unread(), await js('fakeW.disconnects')]));
        await leave('fakeW');
        await connectsAgainSafely(); await brokenOff(start, answer, whole, stateOn); await singlePacketState(); await waitingChoice(); await saveAsConfirmed(); await renameConfirmed(); await saveCheckedOnItsLink(); await lostWhileSending(); await js('window.requestLibraryContent = __library; delete window.__library; 0');
        await js('Object.assign(__reorderTimeouts, __waits); delete __ui.answerMissingMs; delete window.__waits; delete window.__moved; delete window.fakeU; delete window.fakeV; delete window.fakeW; 0');
      };
      await join('fakeP'); await send(lists('P')); await waitFor(() => wrote('fakeP', STATE)); await send(stateOf(2, [3, 4, 5, 6])); await settle();
      const known = await knows();
      await js('state.library = { factory: [{ name: "P amp" }], user: [], irFactory: [], irUser: [], loaded: true, requested: true }; 0');
      await leave('fakeP');
      const gone = await knows();
      check('a disconnect forgets the names, free presets, footswitches and the current preset', JSON.stringify(known) === '[64,24,25,5,[2,3,4,5],2]' && JSON.stringify(gone) === '[0,0,0,0,[-1,-1,-1,-1],0]', JSON.stringify([known, gone]));

      await join('fakeQ'); await send(lists('Q')); await waitFor(() => wrote('fakeQ', STATE)); await frame();
      const head = await js('document.getElementById("presetTitle").textContent'), status = (await run('get_status')).result;
      await js('toast("-"); void __nanoAgentUI.assignFootswitch("a1", 2); 0'); await sleep(30);
      const byHand = await js('document.getElementById("toast").textContent'), claimed = await run('assign_footswitch', { footswitch: 'IA', preset: 3 });
      check('the first state is missing: no footswitch is called assigned, the preset is unknown, and nothing is sent', head === 'Preset ?Not known yet' && status.connected === true && status.preset === null && /still being read|could not be read|did not/i.test(byHand) && claimed.ok === false && (await wrote('fakeQ', ASSIGN)) === 0, JSON.stringify([head, status.preset, byHand, claimed]));
      // Nothing is known yet: the pedal may hold unsaved edits. Only what asks for something goes out, whatever is tried.
      const ASKS = [1, 17, 30, 46, 60, 65, 76, 91, 95, 137], at = await js('fakeQ.writes.length');
      const tries = {
        'a row': 'document.querySelector(\'.preset-row[data-n="7"]\').click()', 'Rename on another row': '__nanoAgentUI.goToPreset(9).then(() => state.selectedPreset === 9 && __nanoAgentUI.doRename({ name: "Other Row" }))',
        'a preset number': 'selectPreset(8)', 'a footswitch': 'state.presetSlots = { a1: 3, b1: 4, a2: 5, b2: 6 }, __ui.fsSig = "", render(), document.querySelector(\'[data-fk="fs-a1"]\').click()',
        'an amp knob': 'setAmpKnob("gain", 99)', 'the capture volume': 'setCaptureVolumeDb(-7)', 'the gate': 'setGateReduction(44)', 'an effect switch': '__nanoAgentUI.setStageOn("pre1", true)',
        'the tempo': '__tempo.commit(93)', 'a mute': 'writeC304("Mute", buildFrame([0x60, 1], MSG.UpdateSettingsRequest))', 'a library capture': 'writeC304("Load", buildFrame([0x18, 0], MSG.SetCaptureSlotContentRequest))',
        'Delete': 'writeC304("Delete preset 5", buildFrame([0x08, 0x02, 0x18, 4], 50))', 'a transfer': 'writeC304("Part 1/2", new Uint8Array([0xFE, 0x40, 1, 2, 3, 4, 5, 6]))', 'the tuner': 'openTuner(false)',
      };
      for (const run of Object.values(tries)) await js(`try { void (${run}); } catch (err) { log('TRY ' + err.message); } 0`);
      for (const k of ['Down', 'Up']) await key(k); await sleep(450); await settle();
      const sent = await js(`fakeQ.writes.slice(${at})`), types = sent.map(h => { const b = h.split(' ').map(x => parseInt(x, 16)); return b[1] === 0xC0 ? b[b.length - 4] | (b[b.length - 3] << 8) : -1; });
      check('before the first state was read the editor is read-only: no preset is chosen and nothing is changed', types.every(t => ASKS.includes(t)) && (await js('state.selectedPreset')) === 0 && (await js('!document.querySelector(".modal-bg")')), JSON.stringify([types, await js('state.selectedPreset'), sent.filter((_, i) => !ASKS.includes(types[i]))]));
      await js('if (state.tuner.open) closeTuner(false); state.presetSlots = { a1: -1, b1: -1, a2: -1, b2: -1 }; state.stateMode = "idle"; state.protocol.presetLoad = false; 0');   // (as if the read was given up: no waiting)
      const tools = { get_current_preset: {}, list_presets: {}, list_library: { kind: 'capture' }, list_effects: {}, get_slot_usage: {}, set_gate: { on: false }, set_tempo: { bpm: 93 }, use_capture_slot: { slot: 2 }, select_preset: { number: 7 }, discard_edits: {}, stop_preview: {}, save: {}, save_as: { name: 'Asked For' }, rename: { name: 'Asked For' }, assign_footswitch: { footswitch: 'IB', preset: 9 } }, told = {};
      for (const [tool, args] of Object.entries(tools)) { const r = await run(tool, args); told[tool] = r.ok ? r.result : r.error; }
      check('… and an assistant is told nothing about it, by no tool', Object.values(told).every(t => /^(This preset is still being read from the pedal\.|The pedal has not sent this preset\.)/.test(t)) && !(await js('state.library.loaded')), JSON.stringify(told));
      await js('state.stateMode = "current"; state.protocol.presetLoad = true; 0');
      const late = js(`__agent.run('list_presets', {}, 'Test')`); await sleep(100); await send(stateOf(5, [8, 4, 5, 6]));
      const listed = (await late).result || {};
      check('… and when it comes late, the answer is this pedal’s', listed.current === 5 && listed.footswitches.IA === 8 && listed.presets[4].name === 'Q sound 5', JSON.stringify([listed.current, listed.footswitches, (listed.presets || []).slice(4, 5)]));
      await leave('fakeQ');

      await join('fakeR'); await waitFor(() => wrote('fakeR', STATE), { timeout: 9000 }); await send(stateOf(1, [3, 4, 5, 6])); await settle();
      const saveNow = async () => { const r = await js('__nanoAgentUI.doSave()'); return [r && r.ok, r && r.text, await wrote('fakeR', SAVE)]; };
      const noLists = { save: await saveNow(), status: (await run('get_status')).result.preset, current: await run('get_current_preset'), listed: await run('list_presets'), names: await js('state.presetNames.size') };
      check('the first lists are missing: Save waits for the name, and no answer has another pedal’s', noLists.save[0] === false && /list has not been read/.test(noLists.save[1]) && noLists.save[2] === 0 && noLists.status === null && noLists.current.ok === false && noLists.listed.ok === false && noLists.names === 0, JSON.stringify(noLists));
      const before = await wrote('fakeR', LISTS); await js('void refreshLists(); 0'); await waitFor(async () => (await wrote('fakeR', LISTS)) > before);
      const states = await wrote('fakeR', STATE);
      await send(lists('R', { 1: len(18, [...len(1, [0x41, 0x01, 0x42]), ...len(4, [...len(1, str('x')), ...len(2, str('x'))])]), 2: num(18, 5), 3: len(18, EMPTY) }));
      await waitFor(async () => (await wrote('fakeR', STATE)) > states); await send(stateOf(1, [3, 4, 5, 6])); await settle();
      const places = await js('[[...state.emptyPresets].sort((a, b) => a - b).slice(0, 2), state.presetNames.get(2) || null, state.presetNames.get(4)]');
      check('a list entry of the wrong form counts as used and moves no other', JSON.stringify(places) === '[[3,41],null,"R sound 4"]', JSON.stringify(places));
      const nameless = await saveNow();
      check('Save makes up no name for a preset whose name cannot be read', nameless[0] === false && /name of preset 1 could not be read/.test(nameless[1]) && nameless[2] === 0, JSON.stringify(nameless));
      // (An assistant's calls run one after the other: nothing else is asked while its question is open.)
      const old = js(`__agent.run('assign_footswitch', { footswitch: 'IA', preset: 8 }, 'Test')`); await waitFor('!!document.querySelector(".modal .btn.primary")');
      const question = await js('document.querySelector(".modal").textContent');
      await leave('fakeR');

      await join('fakeS'); await send(lists('S')); await waitFor(() => wrote('fakeS', STATE)); await send(stateOf(1, [3, 4, 5, 6])); await settle();
      await js('document.querySelector(".modal .btn.primary").click()');
      const answered = await old;
      check('a question asked on the last connection does nothing on this one', /loads preset 3/.test(question) && answered.ok === false && /connected again/.test(answered.error) && (await wrote('fakeS', ASSIGN)) === 0, JSON.stringify([question, answered]));
      // A slot usage scan is interrupted, and the next pedal is there before it has noticed.
      await js('toast("-"); window.__scan = __nanoAgentUI.scanUsage(); 0'); await waitFor(async () => (await wrote('fakeS', ASSIGN)) > 0);
      await leave('fakeS');
      await join('fakeT'); await send(lists('T')); await waitFor(() => wrote('fakeT', '/ 4C 00 00 00$/')); await waitFor(() => wrote('fakeT', STATE)); await send(stateOf(4, [3, 4, 5, 6])); await settle();
      check('a state answer that comes while the library is waited for is taken as the state', (await js('state.selectedPreset')) === 4 && (await js('state.libraryRx')) === 'waiting' && (await js('__nanoAgentUI.pedalUnread()')) === '', JSON.stringify(await js('[state.selectedPreset, state.libraryRx, __nanoAgentUI.pedalUnread()]')));
      await js('__scan'); await settle();
      check('a scan interrupted by a lost connection leaves no result and no preset change on the next pedal', (await js('__ui.usage === null && !__ui.scanning')) && (await wrote('fakeT', ASSIGN)) === 0 && (await js('state.selectedPreset')) === 4, JSON.stringify([await js('__ui.usage'), await wrote('fakeT', ASSIGN), await js('state.selectedPreset')]));
      // After a rename the list is read again by itself. A state asked for meanwhile waits: the two answers would be mixed up.
      await js('state.libraryRx = null; clearTimeout(state.libraryTimer); state.stateMode = "idle"; 0');
      const listed2 = await wrote('fakeT', LISTS), stated = await wrote('fakeT', STATE);
      await js('void renamePresetTo(4, "Fresh Name"); 0'); await waitFor(async () => (await wrote('fakeT', LISTS)) > listed2); await js('window.onC305({ target: { value: { buffer: buildFrame([0x18, 3, 0x20, 1], 112).buffer } } }); 0');
      await js('void requestCurrentPresetState(); 0'); await sleep(300);
      const meanwhile = [await wrote('fakeT', STATE) - stated, await js('NanoLive.positionsKnown()')];
      await send(lists('T')); await waitFor(async () => (await wrote('fakeT', STATE)) > stated);
      check('the list is read again by itself after a rename, and a state asked for meanwhile is asked for after it', meanwhile[0] === 0 && meanwhile[1] === false && (await js('NanoLive.positionsKnown()')) && (await js('state.presetNames.get(9)')) === 'T sound 9' && (await wrote('fakeT', LISTS)) === listed2 + 1, JSON.stringify([meanwhile, await js('[NanoLive.positionsKnown(), state.presetNames.get(9)]'), await wrote('fakeT', LISTS) - listed2]));
      await send(stateOf(4, [3, 4, 5, 6])); await settle();
      // Lists that are not whole, again and again: the editor gives up and says so.
      await js('state.stateMode = "idle"; NanoLive.hooks.listQuietMs = 200; toast("-"); 0'); const partly = await wrote('fakeT', LISTS);
      await js('void renamePresetTo(4, "Fresh Again"); 0'); const cut = lists('T', { 64: [] });
      for (let i = 0, seen = partly; i < 8; i++) { if (!(await waitFor(async () => (await wrote('fakeT', LISTS)) > seen || !(await js('NanoLive.readingList')), 6000)) || (await wrote('fakeT', LISTS)) === seen) break; seen = await wrote('fakeT', LISTS); await send(cut); }
      check('lists that are never whole do not keep the requests going', (await wrote('fakeT', LISTS)) - partly === 2 && !(await js('NanoLive.readingList')) && /could not be read again/.test(await js('document.getElementById("toast").textContent')), JSON.stringify([(await wrote('fakeT', LISTS)) - partly, await js('document.getElementById("toast").textContent')]));
      await js('NanoLive.hooks.listQuietMs = 4000; 0');
      await leave('fakeT');
      // A state answer that says nothing about the preset, and one whose end never comes.
      const parts = {};
      for (const [what, answer] of Object.entries({ 'without a state': [...num(1, 1), ...num(3, 127), 2, 0, 0, 0], 'cut short': null })) {
        await join('fakeX'); await send(lists('X')); await waitFor(() => wrote('fakeX', STATE)); await frame();
        if (answer) await send(answer);
        else { await js(`(() => { const b = ${JSON.stringify(stateOf(5, [3, 4, 5, 6]))}.slice(0, 8); window.onC305({ target: { value: { buffer: Uint8Array.from([0xFE, 0x40, ...b]).buffer } } }); })()`); await sleep(2300); }
        await sleep(100); parts[what] = [await js('[state.selectedPreset, Object.values(state.presetSlots).join()]'), await js('__nanoAgentUI.pedalUnread()')];
        if (answer) { await waitFor(async () => (await wrote('fakeX', STATE)) > 1, 6000); await send(stateOf(5, [3, 4, 5, 6])); await settle(); parts[what].push(await js('state.selectedPreset')); }
        await leave('fakeX');
      }
      check('a state answer that is not whole does not count as preset 1 with four footswitches', Object.values(parts).every(p => p[0][0] !== 1 && p[0][1] === '-1,-1,-1,-1' && p[1] !== ''), JSON.stringify(parts));
      check('… the state is asked for again, and a whole one counts', parts['without a state'][2] === 5, JSON.stringify(parts));
      await js('delete window.fakeX; 0');
      await answersMissing();
      await js('delete window.__scan; delete window.fakeT; delete window.fakeP; delete window.fakeQ; delete window.fakeR; delete window.fakeS; 0');
    }
    await js(`localStorage.removeItem("settings.autoConnect"); __ui.connectError = ""; __ble.requestDevice = __bt.browserRequest; delete window.__fakePedal; delete window.fakeA; delete window.fakeB; delete window.fakeC; delete window.fakeD; delete window.fakeE; delete window.fakeF; delete window.fakeG; ${addedBluetooth ? 'delete navigator.bluetooth;' : ''} render()`); await frame();
    check('the fake pedals left nothing connected or remembered', await js('!state.connected && !state.device && [...__ble.devices].every(d => !d.gatt.connected) && __bt.fakes.every(f => !f.device.gatt.connected)'));
    await js('delete window.__bt; 0');
  }
  await click('.veil-card .btn:last-child');
  await checkSoon('demo restarts from connect screen', 'state.connected && __ui.demo');
  await settle();

  // ---------------------------------------------------------------- narrow window
  win.setContentSize(820, 700);
  await waitFor('innerWidth === 820'); await stable('JSON.stringify([innerWidth, innerHeight, document.documentElement.scrollWidth, document.querySelector(".chain-wrap")?.scrollWidth])');
  await shot('13-narrow');
  check('narrow: chain scrolls instead of squashing', await js('document.querySelector(".chain-wrap").scrollWidth > document.querySelector(".chain-wrap").clientWidth'));
  check('narrow: no page-level horizontal scroll', await js('document.documentElement.scrollWidth <= window.innerWidth'), await js('JSON.stringify([...document.querySelectorAll("body *")].filter(e => e.getBoundingClientRect().right > innerWidth + 1 && !e.closest(".chain-wrap")).slice(0,6).map(e => e.tagName + "." + e.className + ":" + Math.round(e.getBoundingClientRect().right)))'));
  await click('#sideToggle');
  check('narrow: Presets button reveals sidebar', await js('getComputedStyle(document.querySelector(".side")).display !== "none"'));
  await shot('14-narrow-side');
  await click('.preset-row[data-n="4"]');
  check('narrow: picking a preset closes sidebar', await js('getComputedStyle(document.querySelector(".side")).display === "none"'));
  // phone width
  win.setContentSize(420, 860);
  await waitFor('innerWidth === 420'); await stable('JSON.stringify([innerWidth, innerHeight, document.documentElement.scrollWidth, document.querySelector(".chain-wrap")?.scrollWidth])');
  await shot('15-phone');
  check('phone: no page-level horizontal scroll', await js('document.documentElement.scrollWidth <= window.innerWidth'));
  check('phone: header fits on one row', await js('(() => { const h = document.querySelector(".head"); return h.scrollWidth <= h.clientWidth + 1; })()'));
  check('phone: status bar fits', await js('(() => { const h = document.querySelector(".status"); return h.scrollWidth <= h.clientWidth + 1; })()'));
  check('phone: inspector content fits its width', await js('(() => { const i = document.getElementById("inspector"); return i.scrollWidth <= i.clientWidth + 1; })()'), String(await js('document.getElementById("inspector").scrollWidth + " vs " + document.getElementById("inspector").clientWidth')));
  await key('5');
  await shot('16-phone-cab');
  check('phone: cab controls fit', await js('(() => { const i = document.getElementById("inspector"); return i.scrollWidth <= i.clientWidth + 1; })()'), String(await js('document.getElementById("inspector").scrollWidth + " vs " + document.getElementById("inspector").clientWidth')));
  await key('4');
  win.setContentSize(1400, 900);
  await waitFor('innerWidth === 1400'); await stable('JSON.stringify([innerWidth, innerHeight, document.documentElement.scrollWidth, document.querySelector(".chain-wrap")?.scrollWidth])');

  // ---------------------------------------------------------------- render cost sanity
  const t = await js(`(() => { const t0 = performance.now(); for (let i=0;i<20;i++){ __ui.sideSig=''; render(); } return new Promise(r => requestAnimationFrame(() => r(performance.now()-t0))); })()`);
  check('full render is fast', t < 120, t.toFixed(1) + ' ms');

  // ---------------------------------------------------------------- the Activity drawer never opens at launch while dev tools are off
  await js('localStorage.setItem("settings.drawerAtLaunch", "true"); localStorage.setItem("settings.devTools", "false")');
  await reloadPage();
  check('with Developer tools off, "Activity at launch" does not open the drawer', await js('!__ui.drawerOpen && !__devTools.on && !document.body.classList.contains("dev-tools")'));
  await js('localStorage.removeItem("settings.drawerAtLaunch"); localStorage.removeItem("settings.devTools")');

  // ---------------------------------------------------------------- shortcut labels per platform
  // ⌘ on macOS, Ctrl on Windows and Linux. The page's own platform first, then the others via ?platform=… (labels only;
  // the key handlers keep following the real platform).
  const labelsFor = async (plat) => {
    const loaded = new Promise(r => wc.once('did-finish-load', r));
    await win.loadURL('file://' + PAGE + '?demo' + (plat ? '&platform=' + plat : ''));
    await loaded; await waitFor(BOOTED); await settle(); await frame();
    await js('document.activeElement.blur()');
    await key('?'); await waitFor('!!document.querySelector(".modal .keys")');
    const r = await js(`({ kbd: document.querySelector("#saveBtn kbd").textContent, saveTitle: document.getElementById("saveBtn").title,
      saveAsTitle: document.getElementById("saveAsBtn").title, settingsTitle: document.getElementById("settingsBtn").title,
      sheet: [...document.querySelectorAll(".modal .keys kbd")].map(k => k.textContent) })`);
    await key('Escape'); await waitFor('!document.querySelector(".modal")');
    return r;
  };
  const expectLabels = (name, r, mac) => {
    const S = mac ? '\u2318S' : 'Ctrl+S', SS = mac ? '\u21e7\u2318S' : 'Ctrl+Shift+S', C = mac ? '\u2318,' : 'Ctrl+,';
    check(name + ': the Save button shows ' + S, r.kbd === S && r.saveTitle.endsWith('(' + S + ')'), r.kbd + ' | ' + r.saveTitle);
    check(name + ': tooltips use ' + (mac ? '\u2318 and \u21e7' : 'Ctrl and Shift'), r.saveAsTitle.endsWith('(' + SS + ')') && r.settingsTitle === 'Settings (' + C + ')', r.saveAsTitle + ' | ' + r.settingsTitle);
    check(name + ': the shortcuts sheet lists ' + S + ' and ' + SS, r.sheet.includes(S) && r.sheet.includes(SS) && r.sheet.includes(C), r.sheet.join(' , '));
    check(name + ': no ' + (mac ? 'Ctrl' : '\u2318, \u21e7 or \u2325') + ' left in the labels', mac ? !/Ctrl/.test(r.sheet.join() + r.kbd + r.saveTitle) : !/[\u2318\u21e7\u2325]/.test(r.sheet.join() + r.kbd + r.saveTitle + r.saveAsTitle + r.settingsTitle));
  };
  const hostMac = process.platform === 'darwin';
  expectLabels('labels on this platform (' + process.platform + ')', await labelsFor(''), hostMac);
  for (const plat of hostMac ? ['win', 'linux'] : ['mac']) expectLabels('labels with ?platform=' + plat, await labelsFor(plat), plat === 'mac');
  if (!hostMac) await labelsFor('linux');   // the page is on mac labels after the loop above
  check('keyLabel off-Mac: \u2325\u2318I → Ctrl+Alt+I, \u2318\u2191 → Ctrl+\u2191', (await js('__keyLabel("\u2325\u2318I / \u2318\u2191")')) === 'Ctrl+Alt+I / Ctrl+\u2191');
  await labelsFor('');

  // ---------------------------------------------------------------- newer firmware, unknown effects
  // Version comparison: numeric per component, suffixes ignored, anything else is "not newer".
  const fwCases = { '2.2.1': false, '2.3.0': false, '2.3.1': true, '2.4.0': true, '3.0': true, '2.3.0+05c36621': false, '2.10.0': true, '2.3': false, '2.2.9': false, garbage: false, '': false };
  for (const [v, want] of Object.entries(fwCases)) check('firmware ' + JSON.stringify(v) + (want ? ' is' : ' is not') + ' newer than 2.3.0', (await js(`__firmware.isNewer(${JSON.stringify(v)})`)) === want);
  check('firmware compare: 2.10.0 > 2.9.9, 3.0 = 3.0.0, garbage → null', (await js('[__firmware.compare("2.10.0", "2.9.9"), __firmware.compare("3.0", "3.0.0"), __firmware.compare("x", "2.3.0")].join()')) === '1,0,');
  check('the tested firmware is 2.3.0', (await js('__firmware.tested')) === '2.3.0');
  check('firmware 2.3.0 (plain demo): no newer-firmware notice', await js('document.getElementById("fwNotice").hidden'));
  await js('localStorage.removeItem("settings.firmwareWarned")');
  await loadDemo('&demoFirmware=2.3.0');
  check('firmware 2.3.0 reported: no notice, nothing remembered', await js('document.getElementById("fwNotice").hidden && localStorage.getItem("settings.firmwareWarned") === null'));
  await loadDemo('&demoFirmware=2.4.0&demoUnknown=post2:7E');
  const NOTICE = 'This firmware is newer than the editor has been tested with. Some new effects may not be editable until this app is updated.';
  await checkSoon('firmware 2.4.0: the notice shows under the header', 'document.getElementById("fwNotice").hidden === false');
  check('the notice has the agreed text and no modal', (await js('document.querySelector("#fwNotice .txt").textContent')) === NOTICE && !(await js('!!document.querySelector(".modal")')));
  check('the notice remembers firmware 2.4.0', (await js('localStorage.getItem("settings.firmwareWarned")')) === '"2.4.0"');
  const unknownLog = () => js('__ui.logs.filter(l => l.text === "Unknown effect id 0x7E in Post FX 2 (firmware 2.4.0)").length');
  check('one log line for the unknown id', (await unknownLog()) === 1, String(await unknownLog()));
  check('unknown effect: node title and subtitle', (await js('document.querySelector("[data-stage=post2] .model").textContent + " | " + document.querySelector("[data-stage=post2] .sub").textContent')) === 'Unknown effect | Newer firmware?');
  check('unknown effect: the subtitle is not clipped', await js('(() => { const e = document.querySelector("[data-stage=post2] .sub"); return e.scrollWidth <= e.clientWidth + 1; })()'), await js('(() => { const e = document.querySelector("[data-stage=post2] .sub"); return e.scrollWidth + " > " + e.clientWidth; })()'));
  check('unknown effect: no parameter or refresh packet for Post FX 2 since connecting', (await js('__ui.logs.filter(l => l.cls === "tx" && /^TX Post FX 2/.test(l.text)).length')) === 0);
  await shot('newer-firmware');
  await click('[data-fk="fw-notice-close"]');
  check('Dismiss hides the notice', await js('document.getElementById("fwNotice").hidden'));
  let m0 = await mark();
  await click('[data-stage=post2]');
  check('unknown effect: inspector note', (await js('document.querySelector("[data-fk=unknown-note-post2]")?.textContent')) === "This effect isn't in the editor's list yet, so its settings can't be edited here. It still plays as saved on the pedal. Update the editor to edit it.");
  check('unknown effect: no knobs, picker says Unknown effect', await js('!document.querySelector(".inspector .knob") && document.querySelector("[data-fk=picker-post2]").textContent.startsWith("Unknown effect")'));
  await shot('unknown-effect');
  await settle();
  check('selecting the unknown block sends nothing', (await txSince(m0)).length === 0, (await txSince(m0)).join(' | '));
  m0 = await mark();
  await click('[data-fk="switch-post2"]');
  await txWait(m0);
  const off = await txSince(m0);
  check('unknown effect: the switch sends the enable write (off)', off.length === 1 && off[0] === 'TX Post FX 2 OFF: 0A C0 08 01 18 07 20 01 1F 00 00 00', off.join(' | '));
  m0 = await mark();
  await click('[data-fk="switch-post2"]');
  await txWait(m0); await settle({ quiet: 600 });
  const on = await txSince(m0);
  check('unknown effect: on sends the enable write and no parameter refresh', on.length === 1 && on[0] === 'TX Post FX 2 ON: 0A C0 08 01 18 07 20 00 1F 00 00 00', on.join(' | '));
  m0 = await mark();
  await js('setFXParam("post2", { index: 0, value: 1, meta: { kind: "range", min: 0, max: 10, step: 0.1 } }); state.paramRefreshQueue = ["post2"]; requestNextFXParamRefresh();');
  await settle();
  check('unknown effect: parameter writes and refresh requests are refused', (await txSince(m0)).length === 0, (await txSince(m0)).join(' | '));
  await click('[data-fk="exp-pill"]');
  await waitFor('!!document.querySelector(\'[data-fk="exp-add"]:not([disabled])\')');
  await click('[data-fk="exp-add"]');
  await waitFor('!!document.querySelector(".pop")');
  check('expression targets: Post FX 2 shows as Unknown effect', await js('[...document.querySelectorAll(".pop-item")].some(x => x.textContent.startsWith("Post FX 2") && x.title === "Unknown effect")'));
  await key('Escape'); await waitFor('!document.querySelector(".pop")');
  await click('[data-stage=post2]');
  m0 = await mark();
  await click('[data-fk="picker-post2"]');
  await waitFor('!!document.querySelector(".pop")');
  check('picker: nothing is marked current for the unknown effect', await js('!document.querySelector(".pop-item.cur")'));
  await type('Tape Delay'); await key('Return');
  await txWait(m0, (tx) => tx.some(t => /model select/.test(t)));
  check('picking a known effect replaces the unknown one', (await js('document.querySelector("[data-stage=post2] .model").textContent')) === 'Tape Delay' && (await txSince(m0)).some(t => t.startsWith('TX Post FX 2 model select Tape Delay')), (await txSince(m0)).join(' | '));
  check('a known effect shows its knobs again', await js('!!document.querySelector(".inspector .knob") && !document.querySelector("[data-fk=unknown-note-post2]")'));
  await loadDemo('&demoFirmware=2.4.0&demoUnknown=post2:7E');
  check('reconnecting on 2.4.0: the notice does not come back', await js('document.getElementById("fwNotice").hidden'));
  check('reconnecting: the unknown effect is reported again', (await js('document.querySelector("[data-stage=post2] .model").textContent')) === 'Unknown effect');
  // ---------------------------------------------------------------- NanOS 2.3.0 (upstream V1.14+)
  const has = (key, names, cat) => js(`${JSON.stringify(names)}.every(n => state.blocks.${key}.models.some(m => m.name === n && m.category === ${JSON.stringify(cat)}))`);
  check('NanOS 2.3.0: Poly Octaver, Wham and Chief OC2 are Pitch effects in Pre FX 1 (Pre FX 2 still knows them, to show one the pedal reports; its picker hides them)', (await has('pre1', ['Poly Octaver', 'Wham', 'Chief OC2'], 'Pitch')) && (await has('pre2', ['Poly Octaver', 'Wham', 'Chief OC2'], 'Pitch')));
  check('NanOS 2.3.0: Blossom (ST) and Shimmer are Reverbs in Post FX 3, not in Post FX 1', (await has('post3', ['Blossom (ST)', 'Shimmer'], 'Reverb')) && !(await has('post1', ['Shimmer'], 'Reverb')));
  check('a 2.3.0 reverb takes the reverb colour', (await js('(() => { const b = state.blocks.post3, was = b.model; b.model = "Shimmer"; const c = __stageColor("post3"); b.model = was; return c; })()')) === '#f570d6');
  // Scaling: upstream's skew wins wherever it has one (measured on 2.3.0, editor/patches/0002); #31's curves cover the rest.
  const share = (model, param, travel) => js(`(() => { const m = state.blocks.post1.models.concat(state.blocks.pre1.models, state.blocks.post3.models).find(m => m.name === ${JSON.stringify(model)}); const p = m && m.params.find(p => p.name === ${JSON.stringify(param)}); return p ? travelToShare(p.meta, ${travel}) : null; })()`);
  const nearly = (a, b) => typeof a === "number" && Math.abs(a - b) < 1e-6;
  const tremolo = await share('Tremolo', 'Rate', 0.5);
  check('upstream skew where #31 has no curve: Tremolo Rate at half travel is 0.5^(1/0.6) of its range', nearly(tremolo, Math.pow(0.5, 1 / 0.6)), String(tremolo));
  const lhc = await share('Low-High Cut', 'HPF Freq', 0.5);
  check('skew wins where both exist: Low-High Cut HPF at half travel is 0.5^(1/0.3) of its range (#31\'s 1-(1-n)^3.98 is gone)', nearly(lhc, Math.pow(0.5, 1 / 0.3)), String(lhc));
  check('upstream\'s direct reconnect is disabled: every connect goes through the picker', (await js('knownNano().then(v => v === null)')) === true);
  // Picking a 2.3.0 effect writes it, and the demo pedal takes it (no "did not take" from upstream's model check).
  await click('[data-stage=pre1]');
  m0 = await mark();
  await click('[data-fk="picker-pre1"]');
  await waitFor('!!document.querySelector(".pop")');
  await type('Poly Octaver'); await key('Return');
  await txWait(m0, (tx) => tx.some(t => /model select/.test(t)));
  await settle({ quiet: 1200 });
  check('picking Poly Octaver writes it to Pre FX 1', (await txSince(m0)).some(t => t.startsWith('TX Pre FX 1 model select Poly Octaver')), (await txSince(m0)).join(' | '));
  check('Poly Octaver stays in Pre FX 1 and shows its knobs', (await js('document.querySelector("[data-stage=pre1] .model").textContent')) === 'Poly Octaver' && await js('document.querySelectorAll(".inspector .knob").length === 3'));
  check('the demo pedal took it: no "did not take" message', (await js('__ui.logs.filter(l => /did not take/.test(l.text)).length')) === 0);
  await js('localStorage.removeItem("settings.firmwareWarned")');
  await loadDemo('');

  // NanOS 2.3.0 model corrections (editor/patches/0002), measured against Cortex Cloud on 2.3.0 with sweep presets.
  {
    const val = (model, param, travel) => js(`(() => { const ms = [].concat(...FX_BLOCK_KEYS.map(k => state.blocks[k].models)); const m = ms.find(m => m.name === ${JSON.stringify(model)}); const p = m && m.params.find(p => p.name === ${JSON.stringify(param)}); return p ? normalizedToParamValue(p, ${travel}) : null; })()`);
    const vals = async (model, param, travels) => { const out = []; for (const t of travels) out.push(await val(model, param, t)); return out; };
    const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
    // A readback through the real "params loaded" path: the pedal's floats, in wire order, for Post FX 3.
    const readback = (model, floats) => js(`(() => {
      const b = state.blocks.post3, m = b.models.find(x => x.name === ${JSON.stringify(model)});
      b.model = m.name; b.params = structuredClone(m.params); b.on = true; b.paramsLoaded = false; b.paramsFromCache = false;
      const bytes = [].concat(...${JSON.stringify(floats)}.map(f => float32LE(f)));
      state.pendingParamBlock = 'post3';
      if (state.pendingParamTimer) clearTimeout(state.pendingParamTimer);
      state.pendingParamTimer = null;
      handleFXParamRefreshResponse(new Uint8Array([0, 0, 0, 0, 0, bytes.length, ...bytes]));
      return Object.fromEntries(b.params.map(p => [p.name, p.meta.kind === 'enum' ? p.meta.options[p.value] : p.value]));
    })()`);
    let rb = await readback('Hall', [0.10, 0.18, 0.26, 0.34, 0.42]);
    check('Hall wire order (Decay 0, Pre Delay 1, High Pass 2, Low Pass 3, Mix 4): a readback at 0.10…0.42 shows Decay 1.19 s, Pre Delay 6.7 ms, High Pass 103 Hz, Low Pass 2655 Hz, Mix 42.0 %',
      same(rb, { Mix: 42, Decay: 1.19, 'Pre Delay': 6.7, 'High Pass': 103, 'Low Pass': 2655 }), JSON.stringify(rb));
    check('… and the UI still lists Mix first', (await js('state.blocks.post3.params.map(p => p.name).join()')) === 'Mix,Decay,Pre Delay,High Pass,Low Pass');
    rb = await readback('Room', [0.10, 0.18, 0.26, 0.34, 0.42]);
    check('Room wire order: Decay 0.14 s, Pre Delay 5.8 ms (0-100 ms, skew 0.6; ±0.1), High Pass 103 Hz, Low Pass 2655 Hz, Mix 42.0 %',
      rb.Decay === 0.14 && Math.abs(rb['Pre Delay'] - 5.8) <= 0.1 + 1e-9 && rb['High Pass'] === 103 && rb['Low Pass'] === 2655 && rb.Mix === 42, JSON.stringify(rb));
    rb = await readback('Cave', [0.10, 0.18, 0.26, 0.34, 0.42, 0.50]);
    check('Cave wire order (Mix last): Decay 5.32 s, Pre Delay 12.4 ms, Damping 26 %, High Pass 149 Hz, Low Pass 2496 Hz, Mix 50.0 % at 0.10…0.50',
      same(rb, { Mix: 50, Decay: 5.32, 'Pre Delay': 12.4, Damping: 26, 'High Pass': 149, 'Low Pass': 2496 }), JSON.stringify(rb));
    rb = await readback('Modulated', [0.10, 0.18, 0.26, 0.34, 0.42, 0.50, 0.58]);
    check('Modulated wire order (Mix last): Decay 1.19 s, Pre Delay 12.4 ms, Mod Speed 0.62 Hz, Mod Depth 34.0 %, High Pass 204 Hz, Low Pass 4328 Hz, Mix 58.0 % at 0.10…0.58',
      same(rb, { Mix: 58, Decay: 1.19, 'Pre Delay': 12.4, 'Mod Speed': 0.62, 'Mod Depth': 34, 'High Pass': 204, 'Low Pass': 4328 }), JSON.stringify(rb));
    rb = await readback('Ambience', [0.10, 1.0, 0.26, 0.34, 0.42]);
    check('Ambience wire order (Size 0, Pre Delay 1, High Pass 2, Low Pass 3, Mix 4): Size Small, Pre Delay 100.0 ms, 103 Hz, 2655 Hz, Mix 42.0 %',
      same(rb, { Mix: 42, Size: 'Small', 'Pre Delay': 100, 'High Pass': 103, 'Low Pass': 2655 }), JSON.stringify(rb));
    // The other paths that map values by position: the per-preset cache and the pedal's live parameter reports (99).
    await readback('Hall', [0.10, 0.18, 0.26, 0.34, 0.42]);
    const cacheRt = await js(`(() => {
      const b = state.blocks.post3;
      saveCurrentFxParamCache('post3');
      b.params = structuredClone(b.models.find(x => x.name === 'Hall').params); b.paramsLoaded = false;
      const restored = restoreFxParamCache('post3', b);
      return { restored, values: b.params.map(p => p.value) };
    })()`);
    check('Hall: saved values come back on the same controls (cache by wire index: Mix 42.0 %, Decay 1.19 s)', cacheRt.restored && same(cacheRt.values, [42, 1.19, 6.7, 103, 2655]), JSON.stringify(cacheRt));
    await js("(() => { const b = state.blocks.post3; b.paramsFromCache = false; b.paramsLoaded = true; })()");
    await rxFXParameter(4, 4, 191); await frame();
    check('Hall: a live pedal report for wire index 4 moves Mix (75 %), not Low Pass', same(await js('state.blocks.post3.params.map(p => p.value)'), [74.9, 1.19, 6.7, 103, 2655]), JSON.stringify(await js('state.blocks.post3.params.map(p => p.value)')));
    // Writes: the exact packet for Mix, and a real key press on Decay.
    await js('__ui.selected = "post3"; render()'); await frame();
    let w0 = await mark();
    await js('setFXParam("post3", state.blocks.post3.params.find(p => p.name === "Mix"), 42)');
    await txWait(w0);
    let wt = await txSince(w0);
    check('Hall: a Mix write of 42.0 % goes out on wire index 4: 0F C0 08 01 18 04 20 04 2D 3D 0A D7 3E 63 00 00 00',
      wt.length === 1 && wt[0] === 'TX Post FX 3 param Mix=42.0 %: 0F C0 08 01 18 04 20 04 2D 3D 0A D7 3E 63 00 00 00', JSON.stringify(wt));
    w0 = await mark();
    await js('document.querySelector(\'[data-fk="p-post3-1"]\').focus()');
    await key('Up');
    await txWait(w0);
    wt = await txSince(w0);
    check('Hall: turning the Decay knob writes wire index 0', wt.length === 1 && /^TX Post FX 3 param Decay=/.test(wt[0]) && / 18 04 20 00 2D /.test(wt[0]), JSON.stringify(wt));

    // Scaling: upstream's skew wins over #31's fitted curve wherever both exist; #31's applies only without a skew.
    const analog = [await val('Analog Delay', 'High Pass', 0.253), await val('Analog Delay', 'Low Pass', 0.25)];
    const analogText = await js(`(() => { const m = state.blocks.post2.models.find(x => x.name === 'Analog Delay'); const p = structuredClone(m.params.find(p => p.name === 'Low Pass')); p.value = normalizedToParamValue(p, 0.25); return paramDisplayValue(p); })()`);
    check('skew wins where both exist: Analog Delay High / Low Pass 99 Hz / 2490 Hz at 0.253 / 0.25 (#31 gave 28 / 1148)', analog[0] === 99 && Math.abs(analog[1] - 2490) <= 3 && analogText === '2.49 kHz', JSON.stringify(analog) + ' ' + analogText);
    const dual = [await val('Dual Delay', 'High Pass', 0.329), await val('Dual Delay', 'Low Pass', 0.367), await val('Dual Reverse Delay', 'High Pass', 0.71), await val('Tape Delay', 'Low Pass', 0.5)];
    check('skew wins: Dual Delay High / Low Pass 142 Hz / 3822 Hz at 0.329 / 0.367, Dual Reverse High Pass 461 Hz at 0.71, Tape Delay Low Pass 2438 Hz at 0.5', same(dual, [142, 3822, 461, 2438]), JSON.stringify(dual));
    const p3 = await vals('Parametric 3', '2 Freq', [0.25, 0.5, 0.75]);
    check('#31 curve where there is no skew: Parametric 3 frequencies 217 / 2002 / 7678 Hz at 0.25 / 0.5 / 0.75', same(p3, [217, 2002, 7678]), JSON.stringify(p3));
    check('travelToShare and shareToTravel are inverse (Tremolo Rate, Low-High Cut HPF, Analog Delay High Pass, Envelope Filter Reso, Graphic 9 LPF)', await js(`(() => { const ms = [].concat(...FX_BLOCK_KEYS.map(k => state.blocks[k].models)); const ps = [['Tremolo','Rate'],['Low-High Cut','HPF Freq'],['Analog Delay','High Pass'],['Envelope Filter','Reso'],['Graphic 9','LPF']].map(([m,n]) => ms.find(x => x.name === m).params.find(p => p.name === n)); return ps.every(p => [0.1, 0.37, 0.8].every(t => Math.abs(shareToTravel(p.meta, travelToShare(p.meta, t)) - t) < 1e-9)); })()`));
    const lhc = [...await vals('Low-High Cut', 'HPF Freq', [0.25, 0.5, 0.75]), ...await vals('Low-High Cut', 'LPF Freq', [0.25, 0.5, 0.75]), await val('Low-High Cut', 'HPF Freq', 0.18), await val('Low-High Cut', 'LPF Freq', 0.34)];
    check('Low-High Cut HPF and LPF Freq run 20-20000 Hz with skew 0.3: 217 / 2002 / 7678 Hz at 0.25 / 0.5 / 0.75 (HPF 86 Hz at 0.18, LPF 568 Hz at 0.34)', same(lhc, [217, 2002, 7678, 217, 2002, 7678, 86, 568]), JSON.stringify(lhc));
    const g9 = [await val('Graphic 9', 'LPF', 0.5), await val('Graphic 9', 'LPF', 0.827), await val('Graphic 9', 'HPF', 0.1)];
    check('Graphic 9 LPF 6985 Hz at 0.5 (1000-20000 Hz, skew 0.6; 14.8 kHz at 0.827), HPF 30 Hz at 0.1 (20-500 Hz, skew 0.6; the app read 29)', g9[0] === 6985 && Math.round(g9[1] / 100) === 148 && g9[2] === 30, JSON.stringify(g9));
    const erl = [await val('Blossom (ST)', 'E.R. Length', 0.5), await val('Blossom (ST)', 'E.R. Length', 0.504)];
    check('Blossom E.R. Length 50 % at 0.5 (linear: also 50 % at 0.504, where skew 0.4 gave 18 %)', same(erl, [50, 50]), JSON.stringify(erl));
    const env = [await val('Envelope Filter', 'Attack', 0.18), await val('Envelope Filter', 'Freq Depth', 0.58), await val('Envelope Filter', 'Decay', 0.26), await val('Envelope Filter', 'Decay', 0.5),
      await val('Envelope Filter', 'Level', 0), await val('Envelope Filter', 'Level', 1), await val('Envelope Filter', 'Freq Depth', 0), await val('Envelope Filter', 'Freq Depth', 1)];
    check('Envelope Filter Attack 188.2 ms at 0.18 and Freq Depth 1600 Hz at 0.58 (linear; Decay 267.4 / 505.0 ms at 0.26 / 0.5; Level -60..+12 dB; Freq Depth -10000..+10000 Hz)', same(env, [188.2, 1600, 267.4, 505, -60, 12, -10000, 10000]), JSON.stringify(env));
    // Second NanOS 2.3.0 sweep (2026-11-24): Cal presets at 0 / 0.25 / 0.5 / 0.75 / 1, each control read in Cortex Cloud.
    const sweep24 = [
      ['Envelope Filter', 'Freq', [20, 118, 1010, 3845, 10000]], ['Envelope Filter', 'Level', [-60, -10, 0, 6.8, 12]],
      ['Graphic 9', 'HPF', [20, 67, 171, 317, 500]], ['Circular Delay', 'High Pass', [20, 1308, 4108, 8056, 13000]],
      ['Circular Delay', 'Low Pass', [170, 2137, 6416, 12400, 20000]], ['Circular Delay', 'Mod Rate', [0.01, 0.11, 1, 3.84, 10]],
      ['Room', 'Pre Delay', [0.1, 10, 31.6, 61.9, 100]], ['Mind Hall', 'Pre Delay', [1, 13.4, 50.8, 112.9, 200]], ['Dual Reverse Delay', 'Low Pass', [1000, 2885, 6985, 12700, 20000]]];
    const sweepOff = [];
    for (const [m, p, want] of sweep24) {
      const got = await vals(m, p, [0, 0.25, 0.5, 0.75, 1]);
      got.forEach((g, i) => { if (Math.abs(g - want[i]) > Math.max(Math.abs(want[i]) * 0.012, Number.isInteger(want[i]) ? 1 : 0.06)) sweepOff.push(m + ' ' + p + ' ' + g + ' (app ' + want[i] + ')'); });
    }
    check('NanOS 2.3.0 sweep of 2026-11-24: Envelope Filter Freq / Level, Graphic 9 HPF, Circular Delay High / Low Pass and Mod Rate, Room and Mind Hall Pre Delay, Dual Reverse Delay Low Pass read as in the app at five knob positions (within 1.2 %, or 1 for whole numbers: display rounding)', !sweepOff.length, sweepOff.join('; '));
    const mh = [await val('Mind Hall', 'Decay', 0.23), await val('Shimmer', 'Decay', 0.86)];
    check('Mind Hall Decay is 0-100 % (23 % at 0.23, not the Hall seconds); Shimmer Decay 16.44 s at 0.86 (two decimals)', same(mh, [23, 16.44]), JSON.stringify(mh));
    const dyn = [await val('Digital Delay (ST)', 'Dyn Depth', 0.443), await val('Dual Delay', 'Dyn Depth', 0.443), await val('Dual Reverse Delay', 'Dyn Depth', 0.443), await val('Dual Delay', 'Dyn Depth', 0.519)];
    const dynUnit = await js("state.blocks.post2.models.find(x => x.name === 'Dual Delay').params.find(p => p.name === 'Dyn Depth').meta.unit");
    check('Dyn Depth 15.4 dB at 0.443 (0-60 dB, skew 0.6; 20.1 dB at 0.519) in Digital Delay (ST), Dual Delay and Dual Reverse Delay', same(dyn, [15.4, 15.4, 15.4, 20.1]) && dynUnit === 'dB', JSON.stringify(dyn) + ' ' + dynUnit);
    const trig = await val('Dual Reverse Delay', 'Trig Threshold', 0.405);
    check('Dual Reverse Delay Trig Threshold -23.8 dB at 0.405 (-40..0 dB, linear)', trig === -23.8, String(trig));
    const circ = [await val('Circular Delay', 'Feedback', 0.318), await val('Circular Delay', 'Delay Time', 0.245)];
    check('Circular Delay Feedback 30.21 % at 0.318 (0-95 %); Delay Time stays linear (510.4 ms at 0.245)', circ[0] === 30.21 && Math.abs(circ[1] - 510.4) < 0.05, JSON.stringify(circ));
    const circF = [await val('Circular Delay', 'High Pass', 0.464), await val('Circular Delay', 'High Pass', 0.499), await val('Circular Delay', 'Low Pass', 0.536), await val('Circular Delay', 'Low Pass', 0.5)];
    check('Circular Delay High Pass 3630 / 4098 Hz at 0.464 / 0.499 and Low Pass 7183 / 6416 Hz at 0.536 / 0.5, within the two-point fits (±1 %)', [3630, 4098, 7183, 6416].every((hz, i) => Math.abs(circF[i] - hz) <= hz * 0.01), JSON.stringify(circF));

    // Pre FX 2 offers no Pitch effect (the official app doesn't, and the pedal refuses them there).
    const pickerGroups = async (slot) => {
      await click('[data-stage=' + slot + ']');
      await click('[data-fk="picker-' + slot + '"]');
      await waitFor('!!document.querySelector(".pop")');
      const r = await js('({ groups: [...document.querySelectorAll(".pop .pop-group")].map(x => x.textContent), items: [...document.querySelectorAll(".pop .pop-item")].map(x => x.textContent), cur: [...document.querySelectorAll(".pop .pop-item.cur")].map(x => x.textContent) })');
      await key('Escape'); await waitFor('!document.querySelector(".pop")');
      return r;
    };
    const PITCH = ['Transpose', 'Poly Octaver', 'Wham', 'Chief OC2'];
    let pg = await pickerGroups('pre2');
    check('no Pitch in the Pre FX 2 picker (no Pitch group, none of Transpose, Poly Octaver, Wham, Chief OC2)', !pg.groups.includes('Pitch') && !pg.items.some(n => PITCH.includes(n)) && pg.items.length > 5, JSON.stringify(pg.groups));
    pg = await pickerGroups('pre1');
    check('… the Pre FX 1 picker still offers all four Pitch effects', pg.groups.includes('Pitch') && PITCH.every(n => pg.items.includes(n)), JSON.stringify(pg.groups));
    const pre2Backup = await js('JSON.stringify({ model: state.blocks.pre2.model, on: state.blocks.pre2.on, params: state.blocks.pre2.params })');
    await js("state.protocol.skipFXModelApply = false; state.protocol.presetLoad = false; applyFXModelsFromCurrentState({ 49: [{ wire: 2, raw: [0xD6, 0x8C, 0x01] }] }); render()"); await frame();
    pg = await pickerGroups('pre2');
    check('a Pitch effect the pedal reports in Pre FX 2 (Wham) still shows, and is the only Pitch item in its picker (marked current)',
      (await js('document.querySelector("[data-stage=pre2] .model").textContent')) === 'Wham' && same(pg.items.filter(n => PITCH.includes(n)), ['Wham']) && same(pg.cur, ['Wham']), JSON.stringify(pg));
    await js(`(() => { const b = state.blocks.pre2, o = ${pre2Backup}; b.model = o.model; b.on = o.on; b.params = o.params; render(); })()`);
    await loadDemo('');
  }

  // ---------------------------------------------------------------- preset tempo (type 145, state-dump field 56)
  // Bodies from the phone-app trace (docs/INVESTIGATION.md §9): {3: scope, 4: 0, 5: bpm f32, 6: 0}.
  // These are firmware 2.2.1's frames and timing, kept byte for byte: this block runs on a 2.2.1 demo pedal.
  await loadDemo('&demoFirmware=2.2.1');
  const tempoHex = (scope, bpm) => { const f = Buffer.alloc(4); f.writeFloatLE(bpm); return ['0F', 'C0', '18', '0' + scope, '20', '00', '2D', ...[...f].map(b => b.toString(16).toUpperCase().padStart(2, '0')), '30', '00', '91', '00', '00', '00'].join(' '); };
  check('tempo bodies equal the trace (live 120, preset 93)', tempoHex(1, 120) === '0F C0 18 01 20 00 2D 00 00 F0 42 30 00 91 00 00 00' && tempoHex(0, 93) === '0F C0 18 00 20 00 2D 00 00 BA 42 30 00 91 00 00 00'
    && (await js('Array.from(__tempo.frame(1, 120)).map(b => b.toString(16).toUpperCase().padStart(2, "0")).join(" ")')) === tempoHex(1, 120));
  const tempoTx = (list) => list.filter(t => /^TX (Live|Preset) tempo /.test(t)).map(t => t.split(': ')[1]);
  const tempoVal = () => js('document.querySelector(\'[data-fk="tempo-bpm"]\').value');
  const cleanSlate = () => js('state.presetDirty = false; render()');
  // A tap on Tap 0.6 s or a little more after the one before: never above 100 BPM, however slow the machine is, so never the
  // tempo a preset here has (140 or 120).
  const tapped = async () => { await js('__tempo.state.taps = [performance.now() - 600]'); await click('[data-fk="tempo-tap"]'); };
  const tempoOrigin = await js('state.selectedPreset');
  await cleanSlate(); await frame();
  await click('.preset-row[data-n="1"]');
  await checkSoon('the Tempo field sits in the inspector\'s top row and shows the preset tempo (field 56, demo 120)', async () => (await tempoVal()) === '120' && await js('state.selectedPreset === 1 && state.presetTempo === 120 && !!document.querySelector(".insp-head .tempo-ctl")'), tempoVal);
  // The tempo commits into the preset 0.8 s after the last step (COMMIT_STEP); these waits don't settle,
  // so each check reads its packets before that timer fires.
  n0 = await mark();
  await click('[data-fk="tempo-down"]'); await click('[data-fk="tempo-up"]');
  let tt = tempoTx(await waitFor(async () => { const t = await txSince(n0); return tempoTx(t).includes(tempoHex(1, 120)) && t; }) || []);
  check('− / + send live tempo writes (3:1), the last one exactly the live 120 body', tt.length >= 1 && tt[tt.length - 1] === tempoHex(1, 120) && tt.every(h => h.startsWith('0F C0 18 01')), JSON.stringify(tt));
  check('live writes do not mark the preset dirty', !(await js('state.presetDirty')));
  await txWait(n0, tx => tempoTx(tx).includes(tempoHex(0, 120)));
  await waitFor('state.presetDirty');
  tt = tempoTx(await txSince(n0));
  check('the steps are committed (one 3:0 with 120) about 0.8 s after they settle', tt[tt.length - 1] === tempoHex(0, 120) && tt.filter(h => h.startsWith('0F C0 18 00')).length === 1 && await js('state.presetDirty'), JSON.stringify(tt));
  await cleanSlate(); await frame();
  // Scrub: drag sideways on the TEMPO label, 1 BPM per 4 px.
  n0 = await mark();
  {
    const b = await box('[data-fk="tempo-scrub"]');
    const x = Math.round(b.x), y = Math.round(b.y);
    wc.sendInputEvent({ type: 'mouseMove', x, y });
    wc.sendInputEvent({ type: 'mouseDown', x, y, button: 'left', clickCount: 1 });
    for (let i = 1; i <= 10; i++) { wc.sendInputEvent({ type: 'mouseMove', x: x + i * 4, y, button: 'left' }); await sleep(12); }
    wc.sendInputEvent({ type: 'mouseUp', x: x + 40, y, button: 'left', clickCount: 1 });
    await frame();
  }
  await waitFor(async () => (await tempoVal()) === '130' && tempoTx(await txSince(n0)).includes(tempoHex(1, 130)));
  tt = tempoTx(await txSince(n0));
  check('dragging the TEMPO label sideways scrubs it live (+40 px = 130)', (await tempoVal()) === '130' && tt.length >= 1 && tt.every(h => h.startsWith('0F C0 18 01')) && tt[tt.length - 1] === tempoHex(1, 130), (await tempoVal()) + ' ' + JSON.stringify(tt));
  await checkSoon('the pedal\'s echo (rx 145) is read without an error', () => js('__ui.logs.some(l => /^RX C305: 0D C0 08 01 18 01 2D 00 00 F0 42 91/.test(l.text))'));
  await click('[data-fk="tempo-bpm"]'); await js('document.querySelector(\'[data-fk="tempo-bpm"]\').select()');
  n0 = await txCount();
  await type('93'); await key('Return');
  tt = tempoTx(await txWait(n0, tx => tempoTx(tx).length >= 2));
  check('Enter sends exactly the preset 93 body (3:0) at once (cancelling the pending scrub commit), after a live 93', tt.length === 2 && tt[0] === tempoHex(1, 93) && tt[1] === tempoHex(0, 93), JSON.stringify(tt));
  await checkSoon('the commit marks the preset dirty (the pedal\'s 115)', async () => await js('state.presetDirty && !document.getElementById("dirtyMark").hidden') && (await tempoVal()) === '93');
  await click('[data-fk="tempo-up"]'); await click('[data-fk="tempo-up"]'); await waitFor(async () => (await tempoVal()) === '95');
  await shot('xx-tempo');
  n0 = await txCount();
  await key('s', [MOD]);
  tx = await txWait(n0, tx => tx.some(t => /^TX save preset 1/.test(t)));
  tt = tempoTx(tx);
  check('Save right after a step commits the tempo first (one 3:0 with 95), then saves', tt.length === 1 && tt[0] === tempoHex(0, 95) && tx.some(t => /^TX save preset 1/.test(t)), JSON.stringify(tx));
  await checkSoon('after Save the preset is clean and the demo pedal stored 95', '!state.presetDirty && __demo.tempo.buf === 95');
  await click('.preset-row[data-n="4"]');
  await checkSoon('switching presets updates the field (preset 4: 140)', async () => (await tempoVal()) === '140', tempoVal);
  await settle();
  await click('.preset-row[data-n="1"]');
  await checkSoon('… and back: preset 1 kept the saved 95', async () => (await tempoVal()) === '95', tempoVal);
  await settle();
  // Unsolicited rx 145 (tempo changed on the pedal: hold footswitch I and tap), with field 4 = 1.
  const rx145 = (bpm) => js(`(() => { const f = new Uint8Array(new Float32Array([${bpm}]).buffer); const d = new Uint8Array([0x0F, 0xC0, 0x08, 0x01, 0x18, 0x01, 0x20, 0x01, 0x2D, ...f, 0x91, 0, 0, 0]); window.onC305({ target: { value: { buffer: d.buffer } } }); })()`);
  await rx145(110); await frame();
  check('an unsolicited rx 145 (4:1 read like 4:0) updates the field', (await tempoVal()) === '110' && await js('__ui.logs.some(l => l.text === "Pedal tempo: 110 BPM")'), await tempoVal());
  await click('.preset-row[data-n="1"]'); await js('__demo.load(1)'); await settle();

  // Metronome follows the preset tempo (Settings → Metronome), off by default.
  check('"Follow the preset tempo" is off by default', !(await js('__metro.state.tempoFollowsPreset')));
  await key('n'); await waitFor('__metro.state.open');
  n0 = await mark();
  await click('#metroUp'); await js('{ const r = document.getElementById("metroTempo"); r.value = "150"; r.dispatchEvent(new Event("input")); r.dispatchEvent(new Event("change")); }');
  await settle();
  check('with the sync off, the metronome sends nothing to the pedal and keeps its own BPM', tempoTx(await txSince(n0)).length === 0 && (await js('document.getElementById("metroBpm").value')) === '150' && await js('document.getElementById("metroFollow").hidden'));
  await key('Escape'); await waitFor('!__metro.state.open');
  await js('void __openSettings()'); await waitFor('!!document.querySelector(\'[data-fk="set-follow-tempo"]\')');
  check('Settings → Metronome has "Follow the preset tempo"', (await js('document.querySelector(\'[data-fk="set-follow-tempo"]\')?.textContent')) === 'Follow the preset tempo');
  await click('[data-fk="set-follow-tempo"]');
  await key('Escape'); await waitFor('!document.querySelector(".modal")');
  await checkSoon('the switch turns the sync on and is remembered', () => js('__metro.state.tempoFollowsPreset && JSON.parse(localStorage.getItem("settings.metroFollowsPreset")) === true'));
  await key('n'); await waitFor('__metro.state.open');
  await waitFor('document.getElementById("metroBpm").value === "95"');
  check('with the sync on, the metronome BPM is the preset tempo (95) and the overlay says so', (await js('document.getElementById("metroBpm").value')) === '95' && await js('__metro.effectiveBpm() === 95 && !document.getElementById("metroFollow").hidden && document.getElementById("metroFollow").textContent === "♩ follows preset"'), await js('document.getElementById("metroBpm").value'));
  await shot('xx-tempo-metro');
  // Each metronome change commits into the preset 1.5 s later (COMMIT_METRO): read before that, no settling.
  n0 = await mark();
  await click('#metroUp');
  await waitFor(async () => tempoTx(await txSince(n0)).length >= 1 && (await tempoVal()) === '96');
  tt = tempoTx(await txSince(n0));
  check('metronome + writes the tempo live to the pedal (96)', tt.length === 1 && tt[0] === tempoHex(1, 96) && (await tempoVal()) === '96', JSON.stringify(tt));
  n0 = await txCount();
  await js('{ const r = document.getElementById("metroTempo"); r.value = "100"; r.dispatchEvent(new Event("input")); r.dispatchEvent(new Event("change")); }');
  await waitFor(async () => tempoTx(await txSince(n0)).length >= 1);
  tt = tempoTx(await txSince(n0));
  check('the metronome slider goes live at once (100), nothing into the preset yet', tt.length >= 1 && tt.every(h => h === tempoHex(1, 100)) && !(await js('state.presetDirty')), JSON.stringify(tt));
  await txWait(n0, tx => tempoTx(tx).includes(tempoHex(0, 100)));
  await waitFor('state.presetDirty');
  tt = tempoTx(await txSince(n0));
  check('… and commits 100 into the preset about 1.5 s later', tt[tt.length - 1] === tempoHex(0, 100) && tt.filter(h => h.startsWith('0F C0 18 00')).length === 1 && await js('state.presetDirty'), JSON.stringify(tt));
  n0 = await txCount();
  await js('__metro.setBpm(104, "trainer")');
  await sleep(1700);   // longer than COMMIT_METRO (1.5 s): proves no commit into the preset follows
  await settle();
  tt = tempoTx(await txSince(n0));
  check('a tempo-trainer step goes to the pedal live only', tt.length === 1 && tt[0] === tempoHex(1, 104) && await js('__metro.effectiveBpm() === 104'), JSON.stringify(tt));
  await rx145(132); await frame();
  await waitFor('document.getElementById("metroBpm").value === "132"');
  check('a tempo change on the pedal moves the metronome', (await js('document.getElementById("metroBpm").value')) === '132' && await js('__metro.effectiveBpm() === 132'));
  await key('Escape'); await waitFor('!__metro.state.open');
  await cleanSlate(); await frame(); await settle();
  await click('.preset-row[data-n="4"]');
  await checkSoon('a preset switch moves the metronome to the new preset\'s tempo (140)', '__metro.effectiveBpm() === 140');
  await js('__tempo.setFollow(false)');
  await key('n'); await waitFor('__metro.state.open');
  n0 = await mark();
  await click('#metroUp'); await settle();
  check('sync off again: the metronome is independent and sends nothing', tempoTx(await txSince(n0)).length === 0 && await js('__metro.effectiveBpm() === __metro.state.bpm && document.getElementById("metroFollow").hidden'));
  await key('Escape'); await waitFor('!__metro.state.open');
  await cleanSlate(); await frame();
  await click('.preset-row[data-n="' + tempoOrigin + '"]'); await waitFor(async () => (await js('state.selectedPreset')) === tempoOrigin); await settle();

  // A tempo edit stays with its preset. The pedal goes from `from` (its own tempo) to `to`, whose state says 120, while an
  // edit is under way. `before` runs on the old preset, `unread` once the new one is asked for, `after` once it was read;
  // then everything that settles late gets its time. → the tempo frames sent since the pedal changed.
  const tempoFrames = (list) => list.filter(t => /^TX (Live tempo|Preset tempo|Tempo \d)/.test(t));
  const tempoField = "document.querySelector('[data-fk=\"tempo-bpm\"]')";
  const tempoRace = async ({ before = async () => {}, unread = async () => {}, after = async () => {} }) => {
    const from = 4, to = 7;
    await js('__demo.hooks.dropStateReads = false; __demo.hooks.writeDelay = 0'); await loaded(); await settle();
    await js(`selectPreset(${from}).then(() => __demo.load(${from}))`); await loaded(); await settle(); await cleanSlate(); await frame();
    const own = await js('state.presetTempo');
    await js('__demo.hooks.dropStateReads = true');
    await before();
    // (counted from the change itself: what the drag wrote until then is right)
    const m = await js(`(() => { const m = (__ui.logs.slice(-1)[0] || { seq: 0 }).seq; ${devicePreset(to)}; return m; })()`);
    const sent = async () => tempoFrames(await js(`__ui.logs.filter(l => l.cls === 'tx' && l.seq > ${m}).map(l => l.text)`));
    await waitFor(() => js('state.protocol.presetLoad && !state.presetLoadTimer && gattWriteQueue.length === 0 && !gattWritePumpRunning'));
    await unread();
    await js(`(() => { ${gateState(to, 158)} })()`); await frame();
    const read = await js('state.presetTempo');
    await after();
    await sleep(1000); await js('__demo.hooks.writeDelay = 0'); await settle(); await frame();
    const out = { own, read, sent: await sent(), now: await js('state.presetTempo'), shown: await tempoVal() };
    await js('document.activeElement && document.activeElement.blur()'); await answersAgain();
    return out;
  };
  const tempoStays = (r) => r.own !== 120 && r.read === 120 && r.sent.length === 0 && r.now === 120 && r.shown === '120';
  const tempoRaces = async (fw) => {
    const typeInField = async (text) => { await click('[data-fk="tempo-bpm"]'); await js(tempoField + '.select()'); await type(text); };
    const pointer = (target, type, x) => js(`${target}.dispatchEvent(new PointerEvent('${type}', { clientX: ${x}, clientY: 5, button: 0, bubbles: true, cancelable: true }))`);
    const label = "document.querySelector('[data-fk=\"tempo-scrub\"]')";
    let q = await tempoRace({ before: () => click('[data-fk="tempo-up"]') });
    check(fw + ': a tempo step still settling when the pedal changes presets is not written to the new one', tempoStays(q), JSON.stringify(q));
    q = await tempoRace({ before: () => js("__demo.hooks.writeDelay = 300; void writeC304('Read device info', buildFrame([0x08, 0x03, 0x18, 0x01], 21)); __tempo.commit(93); 0") });
    check(fw + ': a tempo write still queued then is dropped', tempoStays(q), JSON.stringify(q));
    q = await tempoRace({ before: () => typeInField('93'), after: () => key('Return') });
    check(fw + ': a tempo typed on the last preset is not sent to the new one by Return', tempoStays(q), JSON.stringify(q));
    q = await tempoRace({ before: () => typeInField('93'), after: () => js(tempoField + '.blur()') });
    check(fw + ': … nor by leaving the field', tempoStays(q), JSON.stringify(q));
    q = await tempoRace({ before: () => click('[data-fk="tempo-bpm"]'), after: () => key('Return') });
    check(fw + ': Return in a tempo field nobody typed into does not send the last preset’s tempo', tempoStays(q), JSON.stringify(q));
    q = await tempoRace({ unread: () => click('[data-fk="tempo-up"]') });
    check(fw + ': a tempo step before the new preset was read sends nothing, also not later', tempoStays(q), JSON.stringify(q));
    q = await tempoRace({ before: () => pointer(label, 'pointerdown', 100), after: async () => { await pointer('window', 'pointermove', 180); await pointer('window', 'pointerup', 180); } });
    check(fw + ': a tempo drag begun on the last preset does not go on in the new one', tempoStays(q), JSON.stringify(q));
    q = await tempoRace({ before: async () => { await pointer(label, 'pointerdown', 100); for (const x of [140, 180, 220]) { await pointer('window', 'pointermove', x); await sleep(40); } },
      unread: () => pointer('window', 'pointermove', 260), after: async () => { await pointer('window', 'pointermove', 300); await pointer('window', 'pointerup', 300); } });
    const told = await js('(async () => [await __nanoAgentUI.setTempo(93), state.presetTempo])()');
    check(fw + ': a drag under way when the pedal changes presets ends there: the new tempo shows, and set_tempo starts from it', tempoStays(q) && JSON.stringify(told) === '[true,93]', JSON.stringify([q, told]));
    const slide = (v, type = 'input') => js(`(() => { const r = document.getElementById('metroTempo'); r.value = '${v}'; r.dispatchEvent(new Event('${type}', { bubbles: true })); })()`);
    await js('__tempo.setFollow(true)');
    q = await tempoRace({ before: async () => { await slide(150); await slide(155); }, after: async () => { await slide(160); await slide(160, 'change'); } });
    check(fw + ': … the same for the metronome’s slider while it follows the preset', tempoStays(q), JSON.stringify(q));
    q = await tempoRace({ after: async () => { await slide(150); await slide(150, 'change'); } });
    await js('__tempo.setFollow(false)');
    check(fw + ': … and the next drag of it changes the new preset', q.read === 120 && q.now === 150 && q.sent.length >= 1, JSON.stringify(q));
    q = await tempoRace({ before: () => click('[data-fk="tempo-tap"]'), after: () => click('[data-fk="tempo-tap"]') });
    check(fw + ': a tap before and one after the change make no tempo', tempoStays(q), JSON.stringify(q));
    q = await tempoRace({ after: () => click('[data-fk="tempo-up"]') });
    check(fw + ': once it was read, a step starts from the new preset’s tempo (121)', q.read === 120 && q.now === 121 && q.sent.length >= 1 && q.sent.every(t => / 12[01] BPM/.test(t)), JSON.stringify(q));
    await js(`selectPreset(${tempoOrigin}).then(() => __demo.load(${tempoOrigin}))`); await loaded(); await settle(); await cleanSlate(); await frame();
  };
  // A state reply for the same preset that was asked for before a step or a tap is on the pedal can't know it: the edit stays
  // and goes into the preset.
  const tempoKept = async (fw) => {
    for (const [what, edit, wait] of [
      ['step', async () => { await click('[data-fk="tempo-up"]'); }, 1300],
      ['tap', tapped, 3100],
    ]) {
      const from = 4;
      await js(`__demo.hooks.dropStateReads = false; selectPreset(${from}).then(() => __demo.load(${from}))`); await loaded(); await settle(); await cleanSlate(); await frame();
      await js('__demo.hooks.dropStateReads = true; void requestCurrentPresetState(); 0'); await settle();
      const own = await js('state.presetTempo');
      const m = await js('(__ui.logs.slice(-1)[0] || { seq: 0 }).seq');
      await edit();
      const edited = await js('state.presetTempo');
      await js(`(() => { ${gateState(from, 158)} })()`); await frame();
      const read = await js('state.presetTempo');
      await sleep(wait); await settle(); await frame();
      const written = tempoFrames(await js(`__ui.logs.filter(l => l.cls === 'tx' && l.seq > ${m}).map(l => l.text)`)).filter(t => !/^TX Live/.test(t)).map(t => parseFloat(t.replace(/^\D+/, '')));
      const q = { own, edited, read, written, now: await js('state.presetTempo'), shown: await tempoVal() };
      check(fw + ': a tempo ' + what + ' stays when a state reply for the same preset, asked for before it, comes in', own !== 120 && edited !== own && edited !== 120 && read === edited && written[written.length - 1] === edited && q.now === edited && Number(q.shown) === edited, JSON.stringify(q));
      await answersAgain();
    }
    await js(`selectPreset(${tempoOrigin}).then(() => __demo.load(${tempoOrigin}))`); await loaded(); await settle(); await cleanSlate(); await frame();
  };
  await tempoRaces('2.2.1');
  await tempoKept('2.2.1');
  // A tempo step or tap that still settles when the same sound is loaded again (a move with "Don't save", or the current
  // preset is deleted) is dropped with it, and never written afterwards. (The delete settles it first.)
  for (const how of ['move', 'delete']) {
    const left = [];
    for (const taps of [false, true]) {
      await js('__demo.forget?.(4); selectPreset(4).then(() => __demo.load(4))'); await loaded(); await settle(); await cleanSlate(); await frame();
      const own = await js('state.presetTempo'), m = await js('(__ui.logs.slice(-1)[0] || { seq: 0 }).seq');
      if (taps) await tapped(); else await click('[data-fk="tempo-up"]');
      const edited = await js('state.presetTempo');
      const other = (n) => js(`document.querySelectorAll('.modal-bg .row .btn')[${n}].click()`), asked = () => waitFor('document.querySelectorAll(".modal-bg .row .btn").length > 1');
      if (how === 'move') { await js('window.__moving = __movePresetOrder(20, 21); 0'); await asked(); await other(1); await js('__moving'); }
      else { await rightClick('.preset-row[data-n="4"]'); await js(ctxItem('Delete') + '.click()'); await asked(); await other(1); await waitFor(async () => (await js(`__ui.logs.filter(l => l.cls === 'tx' && l.seq > ${m}).map(l => l.text)`)).some(t => /^TX Preset change 4/.test(t))); }
      await sleep(taps ? 2800 : 1000); await settle();
      const written = (await js(`__ui.logs.filter(l => l.cls === 'tx' && l.seq > ${m}).map(l => l.text)`)).filter(t => /^TX (Preset tempo|Delete)/.test(t));
      if (how === 'delete' && /^TX Preset tempo/.test(written[0]) && /^TX Delete/.test(written[1])) written.splice(0, 2);
      left.push([own, edited, await js('state.presetTempo'), await js('NanoLive.edits.open("tempo")'), written]);
      if (how === 'move') await js('__movePresetOrder(21, 20)'); else await loadDemo('&demoFirmware=2.2.1');
      await loaded(); await settle();
    }
    check('2.2.1: a tempo step or tap still settling is gone after a ' + how + (how === 'move' ? ' with “Don’t save”' : ' of the current preset'), left.every(([own, edited, now, open, written]) => edited !== own && now === own && !open && written.length === 0), JSON.stringify(left));
  }
  // The loaded preset is deleted: from the moment that goes out until a state asked for after it was read, its tempo is not
  // known and nothing still waiting is written. The answer comes late here, and the state not at all.
  {
    await js('__demo.forget?.(4); selectPreset(4).then(() => __demo.load(4))'); await loaded(); await settle(); await cleanSlate(); await frame();
    const own = await js('state.presetTempo');
    const m = await js('(__ui.logs.slice(-1)[0] || { seq: 0 }).seq');
    await tapped();
    await js('__demo.hooks.deleteReplyDelay = 2500; __demo.hooks.dropStateReads = true');
    const sent = async () => (await js(`__ui.logs.filter(l => l.cls === 'tx' && l.seq > ${m}).map(l => l.text)`));
    await rightClick('.preset-row[data-n="4"]'); await js(ctxItem('Delete') + '.click()'); await waitFor('!!document.querySelector(".modal .btn.primary")'); await click('.modal .btn.primary');
    await waitFor(async () => (await sent()).some(t => /^TX Delete preset 4:/.test(t)));
    const asks = () => js('(async () => { const bpm = state.presetTempo; return [bpm, await __nanoAgentUI.setTempo(bpm)]; })()');
    const before = await asks(); await waitFor('/Preset 4 deleted/.test(document.getElementById("toast").textContent)', 9000); await settle();
    const after = await asks(), tempos = (await sent()).filter(t => /^TX Preset tempo/.test(t));
    const order = (await sent()).filter(t => /^TX (Preset tempo|Delete)/.test(t)).map(t => t.slice(3, 15));
    check('deleting the loaded preset: a tap still waiting is written before it, nothing behind it', own === 140 && tempos.length === 1 && order.join() === 'Preset tempo,Delete prese', JSON.stringify([own, tempos, order]));
    check('… and the old tempo is not known, before the pedal confirms it and until the state was read', before[1] === false && after[1] === false, JSON.stringify([before, after]));
    await js('__demo.hooks.deleteReplyDelay = 0; __demo.hooks.dropStateReads = false; void NanoLive.readCurrentState(); 0'); await waitFor('NanoLive.presetSettled()');
    check('… then it is', (await js('(async () => { const bpm = state.presetTempo; return __nanoAgentUI.setTempo(bpm); })()')) === true);
    await loadDemo('&demoFirmware=2.2.1');
  }
  // A step still settling is an unsaved edit. It is settled on its own sound before the pedal is told to move or delete a
  // preset or to assign a footswitch, so the pedal never plays a tempo that neither the editor nor the preset knows. While
  // a move waits for its state, a new step is refused like every other edit.
  {
    const press = (text) => js(`[...document.querySelectorAll('.modal-bg .btn')].find(b => b.textContent === ${JSON.stringify(text)}).click()`);
    const start = async () => {
      await js('__demo.forget?.(4); selectPreset(4).then(() => __demo.load(4))'); await loaded(); await settle(); await cleanSlate(); await frame();
      return js('(__ui.logs.slice(-1)[0] || { seq: 0 }).seq');
    };
    const sent = async (m) => (await js(`__ui.logs.filter(l => l.cls === 'tx' && l.seq > ${m}).map(l => l.text)`)).map(t => (t.match(/^TX (Live tempo \d+|Preset tempo \d+|save preset|Move|Delete|Assign)/) || [])[1]).filter(Boolean);
    const quiet = async () => { await waitFor('!NanoLive.edits.open("tempo") && NanoLive.presetSettled()'); await sleep(900); await settle(); };
    const now = () => js('[state.presetTempo, NanoLive.edits.open("tempo")]');

    let m = await start();
    await click('[data-fk="tempo-up"]'); await sleep(90);
    await js('window.__moving = __movePresetOrder(20, 21); 0'); await waitFor('!!document.querySelector(".modal-bg .btn.primary")');
    await press('Save and reorder'); const moved = await js('__moving'); await quiet();
    let q = { moved, sent: await sent(m), now: await now() };
    check('2.2.1: a tempo step 90 ms before a move asks first, and is saved with its preset before the move', q.moved === true && q.sent.join() === 'Live tempo 141,Preset tempo 141,save preset,Move' && q.now.join() === '141,false', JSON.stringify(q));
    await js('__movePresetOrder(21, 20)'); await quiet();

    m = await start();
    const was = await js('state.presetTempo');
    await js('__demo.hooks.dropStateReads = true; window.__moving = __movePresetOrder(20, 21); 0');
    await waitFor(async () => (await sent(m)).includes('Move')); await js('document.getElementById("toast").textContent = ""');
    await click('[data-fk="tempo-up"]'); await frame();
    q = { was, sent: await sent(m), now: await now(), toast: await js('document.getElementById("toast").textContent') };
    check('2.2.1: a tempo step while a move waits for its state is refused and not sent', q.sent.join() === 'Move' && q.now.join() === was + ',false' && /still being read|being moved/.test(q.toast), JSON.stringify(q));
    await answersAgain(); await js('__moving'); await js('void NanoLive.readCurrentState(); 0'); await quiet();
    await js('__movePresetOrder(21, 20)'); await quiet();

    m = await start();
    const b1 = await js('state.presetSlots.b1'), base = await js('state.presetTempo');
    await click('[data-fk="tempo-up"]');
    await js('window.__assigned = __assignFootswitch("b1", 11); 0'); await waitFor('!!document.querySelector(".modal-bg .btn.primary")');
    await press('Don\u2019t save'); const assigned = await js('__assigned'); await quiet();
    q = { assigned, sent: await sent(m), now: await now(), reads: (await txSince(m)).filter(t => /state request/.test(t)).length };
    check('2.2.1: a footswitch assignment with “Don’t save” settles a tempo step first, and the stored tempo is back', q.assigned === true && q.sent.join() === `Live tempo ${base + 1},Preset tempo ${base + 1},Assign` && q.now.join() === base + ',false' && q.reads > 0, JSON.stringify(q));
    await js(`__assignFootswitch("b1", ${b1})`); await quiet();

    m = await start();
    // The step does not reach the pedal: then nothing follows it.
    for (const [what, follow, sentence] of [['a delete', async () => { await rightClick('.preset-row[data-n="4"]'); await js(ctxItem('Delete') + '.click()'); }, 'nothing was deleted'],
      ['an assignment', () => js('window.__assigned = __assignFootswitch("b1", 11); 0'), 'preset 12 was not assigned to footswitch IB']]) {
      await js('__demo.hooks.refuseWrite = "Preset tempo"'); await click('[data-fk="tempo-up"]'); await follow();
      await waitFor('!!document.querySelector(".modal-bg .btn.primary")'); await press(what === 'a delete' ? 'Delete' : 'Don\u2019t save');
      await waitFor('/did not reach the pedal/.test(document.getElementById("toast").textContent)'); await sleep(300);
      const out = [await js('document.getElementById("toast").textContent'), (await sent(m)).filter(t => /Delete|Assign/.test(t))];
      check('2.2.1: a tempo step that does not reach the pedal stops ' + what, out[0] === 'The tempo did not reach the pedal, so ' + sentence + '. The editor reads the pedal again.' && out[1].length === 0, JSON.stringify(out));
      await js('__demo.hooks.refuseWrite = ""'); m = await start();
    }
    await js('__demo.hooks.dropDeleteReply = true');
    await click('[data-fk="tempo-up"]'); const edited = await js('state.presetTempo');
    await rightClick('.preset-row[data-n="4"]'); await js(ctxItem('Delete') + '.click()'); await waitFor('!!document.querySelector(".modal-bg .btn.primary")'); await press('Delete');
    await waitFor('/did not confirm deleting/.test(document.getElementById("toast").textContent)', 15000); await quiet();
    q = { edited, sent: await sent(m), now: await now() };
    check('2.2.1: when the pedal does not confirm deleting the loaded preset, the tempo is the one it plays', q.sent.join() === `Live tempo ${edited},Preset tempo ${edited},Delete` && q.now.join() === edited + ',false', JSON.stringify(q));
    await loadDemo('&demoFirmware=2.2.1');
  }
  // Before 2.3 a trainer step, or a tap on the pedal, only plays: it is not the preset's tempo, for `set_tempo` and for an
  // edit still settling alike. Preset 4 has 140.
  const liveOnly = async (run) => {
    await js('__demo.forget?.(4); selectPreset(4).then(() => __demo.load(4))'); await loaded(); await settle(); await cleanSlate(); await frame();
    await js('__tempo.setFollow(true)');
    const m = await js('(__ui.logs.slice(-1)[0] || { seq: 0 }).seq');
    const out = await run();
    await settle(); await frame();
    const tx = (await js(`__ui.logs.filter(l => l.cls === 'tx' && l.seq > ${m}).map(l => l.text)`)).filter(t => /^TX (Live tempo|Preset tempo|save preset)/.test(t)).map(t => t.replace(/^TX /, '').replace(/ BPM.*|:.*/, ''));
    const q = { out, tx, preset: await js('state.presetTempo'), shown: await tempoVal(), metro: await js('__metro.effectiveBpm()'), open: await js('!!NanoLive.edits?.open("tempo")') };
    await js('__tempo.setFollow(false); state.presetDirty = false');
    return q;
  };
  const trainer = (bpm) => js(`__metro.setBpm(${bpm}, 'trainer')`);
  const setTempo = (bpm) => js(`Promise.resolve(__nanoAgentUI.setTempo(${bpm}))`);
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  let lv = await liveOnly(async () => { await trainer(128); await settle(); return [await js('state.presetTempo'), await tempoVal(), await js('__metro.effectiveBpm()')]; });
  check('2.2.1: a trainer step plays and shows 128, the preset’s tempo stays 140', same(lv.out, [140, '128', 128]) && same(lv.tx, ['Live tempo 128']), JSON.stringify(lv));
  lv = await liveOnly(async () => { await trainer(128); await settle(); return [await setTempo(128), await setTempo(128)]; });
  check('2.2.1: set_tempo with the tempo the trainer plays is written into the preset, once', same(lv.out, [true, true]) && lv.tx.filter(t => t === 'Preset tempo 128').length === 1 && lv.preset === 128, JSON.stringify(lv));
  lv = await liveOnly(async () => { await rx145(133); await frame(); const shown = await tempoVal(); return [shown, await setTempo(133)]; });
  check('… the same for a tempo tapped on the pedal', same(lv.out, ['133', true]) && lv.tx.filter(t => t === 'Preset tempo 133').length === 1, JSON.stringify(lv));
  lv = await liveOnly(async () => { await click('[data-fk="tempo-up"]'); await trainer(128); await sleep(1000); });
  check('2.2.1: a step still settling is written as asked for, not as the trainer’s, and the trainer goes on', same(lv.tx, ['Live tempo 141', 'Live tempo 128', 'Preset tempo 141']) && lv.preset === 141 && lv.metro === 128 && !lv.open, JSON.stringify(lv));
  lv = await liveOnly(async () => { await click('[data-fk="tempo-up"]'); await trainer(128); await js('__nanoAgentUI.doSave().then(() => 0)'); });
  check('… also when Save comes first', same(lv.tx, ['Live tempo 141', 'Live tempo 128', 'Preset tempo 141', 'save preset 4']) && lv.preset === 141, JSON.stringify(lv));
  lv = await liveOnly(async () => { await trainer(128); await click('[data-fk="tempo-bpm"]'); await key('Return'); });
  check('2.2.1: Return in the field nobody typed into does not write the trainer’s tempo', same(lv.tx, ['Live tempo 128']) && lv.preset === 140, JSON.stringify(lv));
  lv = await liveOnly(async () => { await trainer(128); await js(tempoField + '.focus()'); await js(tempoField + '.select()'); await type('140'); await key('Return'); });
  check('… and the preset’s own tempo typed there is played again', lv.tx.includes('Live tempo 140') && lv.shown === '140' && lv.metro === 140, JSON.stringify(lv));
  await js('__demo.forget?.(4)');
  await js(`selectPreset(${tempoOrigin}).then(() => __demo.load(${tempoOrigin}))`); await loaded(); await settle(); await cleanSlate(); await frame();

  // ---------------------------------------------------------------- pedal tempo and metronome on NanOS 2.3.0
  // (docs/HANDOFF-NANOS-2.3.md, "Pedal tempo and metronome"). Type 145 TempoScreenMessage: the first 3:1 after a close
  // only opens the screen, so every change is open (the pedal's current tempo and mode) → answer → write → {3:0}.
  await loadDemo('');
  const f32b = (v) => { const b = Buffer.alloc(4); b.writeFloatLE(v); return [...b]; };
  const wholeHex = (bpm, g, vol, muted, sig, note, sound) => frameHex([0x18, 0x01, 0x20, g, 0x2D, ...f32b(bpm), 0x30, 0x00, 0x3D, ...f32b(vol), 0x40, muted, 0x48, sig, 0x50, note, 0x58, sound], 145);
  // Every 3:1 frame is whole (2026-11-18: a frame without fields 7–11 resets the pedal's metronome), carrying the
  // editor's copy of the pedal metronome. pmc follows that copy as the steps below change it (defaults: muted, 0 dB, 4/4, 1/4, Blip).
  const pmc = { vol: 0, muted: 1, sig: 2, note: 0, sound: 0 };
  const tempoHex23 = (bpm, g = 0) => wholeHex(bpm, g, pmc.vol, pmc.muted, pmc.sig, pmc.note, pmc.sound);
  const closeHex = frameHex([0x18, 0x00], 145);
  const t23 = (list) => list.filter(t => /^TX Tempo /.test(t)).map(t => t.split(': ').pop());
  const closed = (tx) => t23(tx).includes(closeHex);
  const fieldTempo = async () => Number(await tempoVal());
  const typeTempo = async (text) => {
    await click('[data-fk="tempo-bpm"]'); await js('document.querySelector(\'[data-fk="tempo-bpm"]\').select()');
    const m = await txCount();
    await type(text); await key('Return');
    return { m, tx: await txWait(m, closed) };
  };
  check('NanOS 2.3.0 frames: open 120 and tempo 123 (preset) are whole frames with the default copy, close is {3:0} alone, whole "on, −6 dB, Digital, 3/4, 1/8"',
    tempoHex23(120) === '1C C0 18 01 20 00 2D 00 00 F0 42 30 00 3D 00 00 00 00 40 01 48 02 50 00 58 00 91 00 00 00' && closeHex === '06 C0 18 00 91 00 00 00'
    && wholeHex(120, 0, -6, 0, 1, 1, 1) === '1C C0 18 01 20 00 2D 00 00 F0 42 30 00 3D 00 00 C0 C0 40 00 48 01 50 01 58 01 91 00 00 00'
    && (await js('hex(__tempo.wholeFrame(120, false, { volume: -6, muted: false, timeSig: 1, note: 1, sound: 1 }))')) === wholeHex(120, 0, -6, 0, 1, 1, 1)
    && (await js('hex(__tempo.wholeFrame(123, false, __tempo.pedalMetro))')) === tempoHex23(123) && tempoHex23(123) === '1C C0 18 01 20 00 2D 00 00 F6 42 30 00 3D 00 00 00 00 40 01 48 02 50 00 58 00 91 00 00 00' && (await js('hex(__tempo.closeFrame())')) === closeHex,
    [tempoHex23(123), closeHex, wholeHex(120, 0, -6, 0, 1, 1, 1), await js('hex(__tempo.wholeFrame(120, false, { volume: -6, muted: false, timeSig: 1, note: 1, sound: 1 }))')].join(' | '));
  await cleanSlate(); await frame();
  await click('.preset-row[data-n="1"]');
  await checkSoon('NanOS 2.3.0: the inspector tempo has the Global | Preset switch beside it (Preset on), no MIDI clock note',
    () => js('state.selectedPreset === 1 && !document.querySelector(\'[data-fk="tempo-scope"]\').hidden && document.querySelector(\'[data-fk="tempo-scope-preset"]\').classList.contains("on") && document.querySelector(\'[data-fk="tempo-clock"]\').hidden'));
  await settle(); await cleanSlate(); await frame();
  let r23 = await typeTempo('123');
  let tt23 = t23(r23.tx);
  check('2.3.0: a typed 123 sends open (the pedal\'s 120) → the tempo frame → {3:0}', JSON.stringify(tt23) === JSON.stringify([tempoHex23(120), tempoHex23(123), closeHex]), JSON.stringify(tt23));
  check('2.3.0: the open frame carries the metronome settings', tt23[0] === wholeHex(120, 0, 0, 1, 2, 0, 0) && / 3D 00 00 00 00 40 01 48 02 50 00 58 00 91 /.test(tt23[0]), tt23[0]);
  {
    const lines = await js(`__ui.logs.filter(l => l.seq > ${r23.m}).map(l => [l.cls, l.text])`);
    const iOpen = lines.findIndex(([c, t]) => c === 'tx' && t.endsWith(tempoHex23(120))), iAns = lines.findIndex(([, t]) => /^RX C305: 0D C0 08 01 18 01 2D 00 00 F0 42 91/.test(t)), iWrite = lines.findIndex(([c, t]) => c === 'tx' && t.endsWith(tempoHex23(123)));
    check('2.3.0: … the write waits for the pedal\'s answer to the open', iOpen >= 0 && iOpen < iAns && iAns < iWrite, JSON.stringify(lines.map(l => l[1].slice(0, 60))));
    const iClose = r23.tx.findIndex(t => t.endsWith(closeHex));
    await waitFor(async () => (await txSince(r23.m)).some(t => /^TX Current preset state request/.test(t)));
    check('2.3.0: … and the state is read again after the close', iClose >= 0 && (await txSince(r23.m)).findIndex(t => /^TX Current preset state request/.test(t)) > iClose);
  }
  await checkSoon('2.3.0: the demo pedal ends on 123, the field shows 123 and the preset is edited', async () => (await js('__demo.pedalTempo.now === 123 && state.presetDirty && !__demo.pedalTempo.open')) && (await tempoVal()) === '123');
  await settle();
  r23 = await typeTempo('120.5');
  check('2.3.0: a typed 120.5 is kept (frame, field, pedal)', t23(r23.tx)[1] === tempoHex23(120.5) && (await tempoVal()) === '120.5' && await js('__demo.pedalTempo.now === 120.5'), JSON.stringify(t23(r23.tx)));
  await settle();
  r23 = await typeTempo('300');
  check('2.3.0: 300 is clamped to 240', JSON.stringify(t23(r23.tx)) === JSON.stringify([tempoHex23(120.5), tempoHex23(240), closeHex]) && (await tempoVal()) === '240', JSON.stringify(t23(r23.tx)));
  await settle();
  r23 = await typeTempo('30');
  check('2.3.0: 30 is clamped to 40', t23(r23.tx)[1] === tempoHex23(40) && (await tempoVal()) === '40', JSON.stringify(t23(r23.tx)));
  await checkSoon('2.3.0: … and the demo pedal is at 40', '__demo.pedalTempo.now === 40');
  await settle();
  n0 = await mark();
  await click('[data-fk="tempo-up"]');
  tt23 = t23(await txWait(n0, closed));
  check('2.3.0: the first + step is not lost (open 40 → 41 → close after it settles)', JSON.stringify(tt23) === JSON.stringify([tempoHex23(40), tempoHex23(41), closeHex]) && await js('__demo.pedalTempo.now === 41'), JSON.stringify(tt23));
  await settle();
  n0 = await mark();
  {
    const b = await box('[data-fk="tempo-scrub"]');
    const x = Math.round(b.x), y = Math.round(b.y);
    wc.sendInputEvent({ type: 'mouseMove', x, y });
    wc.sendInputEvent({ type: 'mouseDown', x, y, button: 'left', clickCount: 1 });
    for (let i = 1; i <= 2; i++) { wc.sendInputEvent({ type: 'mouseMove', x: x + i * 4, y, button: 'left' }); await sleep(12); }
    wc.sendInputEvent({ type: 'mouseUp', x: x + 8, y, button: 'left', clickCount: 1 });
    await frame();
  }
  tt23 = t23(await txWait(n0, closed));
  check('2.3.0: the first step of a drag is not lost (open 41, writes end on 43, close; the pedal at 43)', tt23[0] === tempoHex23(41) && tt23[tt23.length - 2] === tempoHex23(43) && tt23[tt23.length - 1] === closeHex && tt23.length >= 3 && (await tempoVal()) === '43' && await js('__demo.pedalTempo.now === 43'), JSON.stringify(tt23));
  await settle();
  // Global mode (test hook): field 4 is 1 in every frame.
  await js('__demo.hooks.globalTempo = true; __demo.reportTempo()'); await frame();
  check('2.3.0: with the pedal in Global mode the switch shows Global', await js('document.querySelector(\'[data-fk="tempo-scope-global"]\').classList.contains("on")'));
  const g0 = await fieldTempo();
  n0 = await mark();
  await click('[data-fk="tempo-up"]');
  tt23 = t23(await txWait(n0, closed));
  check('2.3.0: in Global mode field 4 is 1 in every frame', JSON.stringify(tt23) === JSON.stringify([tempoHex23(g0, 1), tempoHex23(g0 + 1, 1), closeHex]) && await js(`__demo.pedalTempo.globalTempo === ${g0 + 1}`), JSON.stringify(tt23));
  await settle();
  n0 = await mark();
  await click('[data-fk="tempo-scope-preset"]');
  let tx23 = await txWait(n0, closed);
  tt23 = t23(tx23);
  check('2.3.0: the Global | Preset switch writes the mode (open in Global, write with 4:0, close)', tt23.length === 3 && tt23[0].includes(' 20 01 2D ') && tt23[1].includes(' 20 00 2D ') && tt23[2] === closeHex, JSON.stringify(tt23));
  { const g = await fieldTempo(); check('2.3.0: the mode switch carries the metronome settings', tt23[0] === tempoHex23(g, 1) && tt23[1] === tempoHex23(g, 0), JSON.stringify(tt23) + ' @' + g); }
  await waitFor(async () => (await txSince(n0)).some(t => /^TX Current preset state request/.test(t)));
  await checkSoon('2.3.0: … re-reads the state, and the pedal and the switch are in Preset mode', () => js('!__demo.pedalTempo.global && document.querySelector(\'[data-fk="tempo-scope-preset"]\').classList.contains("on")'));
  await settle();
  // An external MIDI clock (state field 61, test hook).
  await js('__demo.hooks.midiClock = true; __demo.reportTempo()'); await frame();
  check('2.3.0: MIDI clock running: tempo field and switch are read-only with "Following MIDI clock"',
    await js('(() => { const q = (fk) => document.querySelector(\'[data-fk="\' + fk + \'"]\'); return q("tempo-bpm").readOnly && q("tempo-up").disabled && q("tempo-down").disabled && q("tempo-tap").disabled && q("tempo-scope-global").disabled && q("tempo-scope-preset").disabled && !q("tempo-clock").hidden && q("tempo-clock").textContent === "Following MIDI clock"; })()'));
  await shot('xx-tempo-2.3-midi-clock');
  n0 = await mark();
  await js('document.querySelector(\'[data-fk="tempo-scope-global"]\').click(); __tempo.commit(150)'); await settle();
  check('2.3.0: … and nothing is sent', t23(await txSince(n0)).length === 0, JSON.stringify(await txSince(n0)));
  await js('__demo.hooks.midiClock = false; __demo.reportTempo()'); await frame();
  await shot('xx-tempo-2.3');

  // The N window: Pedal | Computer.
  await js('document.activeElement.blur()');
  n0 = await mark();
  await key('n'); await waitFor('__metro.state.open');
  check('2.3.0: the metronome window has the tabs Pedal | Computer and opens on Pedal', await js('!document.getElementById("metroTabs").hidden && [...document.querySelectorAll("#metroTabs button")].map(b => b.textContent + (b.classList.contains("on") ? "*" : "")).join() === "Pedal*,Computer" && !document.getElementById("metroPedal").hidden && document.getElementById("metroStart").offsetParent === null'));
  check('2.3.0: the Pedal tab: tempo with tap, Global | Preset, Metronome, Volume, Sound, Time signature (21), Subdivision, and the one-line note',
    await js('(() => { const p = document.getElementById("metroPedal"); const h = [...p.querySelectorAll(".pmetro-grid h4")].map(x => x.firstChild.textContent).join("|"); return h === "Metronome|Volume|Sound|Subdivision|Time signature" && !!p.querySelector(\'[data-fk="pmetro-tap"]\') && !!p.querySelector(\'[data-fk="pmetro-scope-global"]\') && p.querySelectorAll(\'[data-fk="pmetro-sig"] option\').length === 21 && [...p.querySelectorAll(\'[data-fk^="pmetro-note-"]\')].map(b => b.textContent).join() === "1/4,1/8,1/8T,1/16" && [...p.querySelectorAll(\'[data-fk^="pmetro-sound-"]\')].map(b => b.textContent).join() === "Blip,Digital" && p.querySelector(".metro-note").textContent === "The pedal doesn’t report these settings, so they show what this editor last sent; a tempo change sends them along."; })()'));
  check('2.3.0: the Pedal tab shows the editor\'s copy (defaults: off, 0 dB, Blip, 4/4, 1/4)', await js('(() => { const q = (fk) => document.querySelector(\'[data-fk="\' + fk + \'"]\'); return !q("pmetro-on").classList.contains("on") && q("pmetro-vol").value === "0" && q("pmetro-sound-0").classList.contains("on") && q("pmetro-sig").value === "2" && q("pmetro-note-0").classList.contains("on"); })()'));
  check('2.3.0: the Pedal tab fits its card (no horizontal scrolling)', await js('(() => { const c = document.querySelector("#metroOverlay .tuner-card"); return c.scrollWidth <= c.clientWidth + 1 && c.getBoundingClientRect().bottom <= innerHeight; })()'));
  await shot('xx-metro-pedal');
  check('2.3.0: opening the window and the Pedal tab sends nothing', (await txSince(n0)).length === 0, JSON.stringify(await txSince(n0)));
  const cur = await fieldTempo();
  const ctl = async (fn, want, name) => {
    const m = await mark();
    await fn();
    const t = want.length ? t23(await txWait(m, (tx) => t23(tx).length >= want.length)) : (await settle(), t23(await txSince(m)));
    check(name, JSON.stringify(t) === JSON.stringify(want), JSON.stringify(t));
  };
  pmc.muted = 0;
  await ctl(() => click('[data-fk="pmetro-on"]'), [wholeHex(cur, 0, 0, 0, 2, 0, 0), wholeHex(cur, 0, 0, 0, 2, 0, 0)], '2.3.0 Pedal tab: Metronome on opens the screen (a whole frame) and sends the whole frame (muted 0); the screen stays open');
  pmc.vol = -6;
  await ctl(() => js('{ const r = document.querySelector(\'[data-fk="pmetro-vol"]\'); r.value = "-6"; r.dispatchEvent(new Event("input")); }'), [wholeHex(cur, 0, -6, 0, 2, 0, 0)], '2.3.0 Pedal tab: Volume −6 dB sends the whole frame');
  pmc.sound = 1;
  await ctl(() => click('[data-fk="pmetro-sound-1"]'), [wholeHex(cur, 0, -6, 0, 2, 0, 1)], '2.3.0 Pedal tab: Sound Digital sends the whole frame');
  pmc.sig = 1;
  await ctl(() => js('{ const s = document.querySelector(\'[data-fk="pmetro-sig"]\'); s.value = "1"; s.dispatchEvent(new Event("change")); }'), [wholeHex(cur, 0, -6, 0, 1, 0, 1)], '2.3.0 Pedal tab: Time signature 3/4 sends the whole frame');
  pmc.note = 1;
  await ctl(() => click('[data-fk="pmetro-note-1"]'), [wholeHex(cur, 0, -6, 0, 1, 1, 1)], '2.3.0 Pedal tab: Subdivision 1/8 sends the whole frame');
  check('2.3.0: the demo pedal stored on, −6 dB, 3/4, 1/8, Digital; the copy is remembered', await js('(() => { const m = __demo.pedalTempo.metro, s = JSON.parse(localStorage.getItem("pedalMetronome")); return m.muted === false && m.volume === -6 && m.timeSig === 1 && m.note === 1 && m.sound === 1 && s.muted === false && s.volume === -6 && s.timeSig === 1 && s.note === 1 && s.sound === 1; })()') && (await js('document.querySelector("#metroPedal .metro-val").textContent')) === '−6 dB');
  await js('document.activeElement.blur()');
  await ctl(() => key('t'), [], '2.3.0 Pedal tab: one T is a first tap (nothing yet)');
  {
    const m = await mark();
    await key('t'); await sleep(400); await key('t');
    const t = t23(await txWait(m, (tx) => t23(tx).length >= 1));
    check('2.3.0 Pedal tab: T taps the pedal tempo (whole frames with the copy, screen already open), the tuner stays closed', t.length >= 1 && t.every(h => /^1C C0 18 01 20 00 2D .* 3D 00 00 C0 C0 40 00 48 01 50 01 58 01 91 00 00 00$/.test(h)) && await js('!state.tuner.open'), JSON.stringify(t));
  }
  await ctl(() => click('[data-fk="metro-tab-computer"]'), [closeHex], '2.3.0: leaving the Pedal tab closes the screen ({3:0} alone)');
  // The finding of 2026-11-18: a tempo change must not reset the pedal's metronome.
  await key('Escape'); await waitFor('!__metro.state.open'); await settle({ quiet: 700 });
  {
    const b = await fieldTempo();
    const m = await mark();
    await click('[data-fk="tempo-up"]');
    const t = t23(await txWait(m, closed));
    check('2.3.0: a tempo change carries the metronome settings, so the pedal keeps subdivision 1/8', JSON.stringify(t) === JSON.stringify([tempoHex23(b), tempoHex23(b + 1), closeHex]) && await js('(() => { const p = __demo.pedalTempo; return p.metro.note === 1 && !p.metro.muted && p.metro.timeSig === 1 && p.metro.sound === 1 && p.metro.volume === -6 && Math.abs(p.now - ' + (b + 1) + ') < 0.01; })()'), JSON.stringify(t) + ' ' + await js('JSON.stringify(__demo.pedalTempo)'));
  }
  await settle({ quiet: 700 });
  await js('document.activeElement.blur()');
  await key('n'); await waitFor('__metro.state.open'); await toComputerTab(); await settle();
  const cur2 = await fieldTempo();
  // One click at a time.
  await js('document.activeElement.blur()');
  {
    const m = await mark();
    await key(' ');
    const t = t23(await txWait(m, closed));
    pmc.muted = 1;
    check('2.3.0: starting the computer metronome mutes the pedal\'s (whole frame, muted 1) and closes', JSON.stringify(t) === JSON.stringify([tempoHex23(cur2), wholeHex(cur2, 0, -6, 1, 1, 1, 1), closeHex]) && await js('__metro.state.running && __demo.pedalTempo.metro.muted === true'), JSON.stringify(t));
  }
  await key(' '); await waitFor('!__metro.state.running'); await settle();
  n0 = await mark();
  await key(' '); await waitFor('__metro.state.running'); await settle();
  check('2.3.0: … and sends nothing when the pedal metronome is off', t23(await txSince(n0)).length === 0, JSON.stringify(await txSince(n0)));
  await click('[data-fk="metro-tab-pedal"]'); await settle();
  check('2.3.0: switching to the Pedal tab sends nothing and leaves the computer metronome running', t23(await txSince(n0)).length === 0 && await js('__metro.state.running'));
  await click('[data-fk="pmetro-on"]'); pmc.muted = 0;
  await checkSoon('2.3.0: switching the pedal metronome on stops the running computer metronome', '!__metro.state.running && !__demo.pedalTempo.metro.muted');
  await settle();
  await js('document.activeElement.blur()');
  n0 = await mark();
  await key(' '); pmc.muted = 1;
  check('2.3.0 Pedal tab: Space switches the pedal metronome (off again)', t23(await txWait(n0)).slice(-1)[0] === wholeHex(cur2, 0, -6, 1, 1, 1, 1) && await js('__demo.pedalTempo.metro.muted'));
  n0 = await mark();
  await key('Escape'); await waitFor('!__metro.state.open');
  check('2.3.0: closing the window closes the screen', JSON.stringify(t23(await txWait(n0))) === JSON.stringify([closeHex]));
  {
    const origin = await js('state.selectedPreset');
    await tempoRaces('2.3.0');
    await tempoKept('2.3.0');
    // A pedal metronome setting goes out with the tempo: changed before the new preset was read, it waits for that tempo.
    const q = await tempoRace({ unread: () => js('__pedalMetro.set({ volume: -3 }); 0') });
    check('2.3.0: a pedal metronome setting changed before the new preset was read goes out after it, with its tempo', q.read === 120 && q.now === 120 && q.sent.length >= 1 && q.sent.every(t => /^TX Tempo 120 BPM/.test(t)) && /on|off/.test(q.sent[0]) && /-3\.0 dB|metronome off/.test(q.sent.at(-1)), JSON.stringify(q));
    await js(`__pedalMetro.set({ volume: ${pmc.vol} }); 0`); await sleep(1000); await settle();
    // A state asked for just before the screen is closed still says that it is open. Believed, the next tempo would go out
    // without opening the screen, and the pedal ignores that one.
    const none = [];   // whether no answer of the pedal is missing when each of the two begins
    const crossed = async (name, begin) => {
      await js(`selectPreset(4).then(() => __demo.load(4))`); await loaded(); await settle({ quiet: 700 }); await cleanSlate(); await frame();
      none.push(await js(NONE_MISSING));
      const m = await mark();
      await begin();
      const all = await txWait(m, closed), asked = all.findIndex(t => /^TX Current preset state request/.test(t)), close = all.findIndex(t => t.endsWith(closeHex));
      await waitFor(() => js('__crossed')); await frame();
      const screen = await js('__tempo.screen.state'), b = await fieldTempo(), n = await mark();
      await js('__demo.hooks.stateDelay = 0; __demo.hooks.openReply = ""');
      await click('[data-fk="tempo-up"]');
      const t = t23(await txWait(n, closed)), now = await js('__demo.pedalTempo.now');
      check('2.3.0: ' + name, asked >= 0 && asked < close && screen === 'closed' && JSON.stringify(t) === JSON.stringify([tempoHex23(b), tempoHex23(b + 1), closeHex]) && now === b + 1, JSON.stringify({ asked, close, screen, b, t, now }));
      await settle({ quiet: 700 });
    };
    // (__crossed: the first state answer after this came)
    const watchAnswer = `window.__crossed = false; { const was = fxReads.answered; fxReads.answered = (...a) => { fxReads.answered = was; setTimeout(() => { __crossed = true; }, 0); return was(...a); }; }`;
    await crossed('a tempo screen that another preset closes while it opens is not taken for open from the answer asked for before', () =>
      js(`${watchAnswer} __demo.hooks.openReply = 'lost'; __demo.hooks.stateDelay = 600; __tempo.commit(93); ${devicePreset(7)}; 0`));
    await crossed('… nor one that closes by itself just after a state was asked for', async () => {
      await js('__demo.hooks.stateDelay = 600; __tempo.live(93); 0'); await waitFor('__tempo.screen.state === "open" && !__tempo.screen.want');
      await js(`${watchAnswer} requestCurrentPresetState(); __tempo.flush(); 0`);
    });
    check('2.3.0: no answer of the pedal was missing there, so no notice moves the page under a click', none.join() === 'true,true', none.join());
    // Asked for after the close, the same answer is right (the screen is opened on the pedal, say). The next tempo goes out at
    // once then. Behind an opening that the pedal doesn't answer, it would go out 300 ms later, into a preset that a
    // footswitch has loaded meanwhile and that the editor hasn't heard of yet.
    await js('__tempo.live(97); 0'); await waitFor('__tempo.screen.state === "open" && !__tempo.screen.want');
    await js(devicePreset(7)); await loaded(); await settle({ quiet: 700 });
    const shut = await js('__tempo.screen.state');
    await js('__demo.setScreen(true); requestCurrentPresetState(); 0'); await loaded(); await waitFor('__tempo.screen.state === "open"', 2000);
    const opened = await js('__tempo.screen.state'), m = await mark();
    await js('__tempo.live(151); 0'); await sleep(260);
    const before = t23(await txWait(m, (tx) => t23(tx).length > 0)), pressed = await mark();
    await sleep(80); await js(devicePreset(10)); await loaded(); await settle({ quiet: 700 });
    const late = t23(await txWait(pressed, closed));
    check('2.3.0: a screen that is open after a load is taken for open, and a tempo set just before a footswitch is pressed does not go to the next preset', shut === 'closed' && opened === 'open' && JSON.stringify(before) === JSON.stringify([tempoHex23(151)]) && JSON.stringify(late) === JSON.stringify([closeHex]), JSON.stringify({ shut, opened, before, late }));
    await js(`selectPreset(${origin}).then(() => __demo.load(${origin}))`); await loaded(); await settle(); await cleanSlate(); await frame();
  }
  // Save flushes pending tempo writes and closes before the save frame.
  await settle();
  const s0 = await fieldTempo();
  n0 = await mark();
  await click('[data-fk="tempo-up"]'); await key('s', [MOD]);
  tx23 = await txWait(n0, (tx) => tx.some(t => /^TX save preset 1/.test(t)));
  {
    const iw = tx23.findIndex(t => t.endsWith(tempoHex23(s0 + 1))), ic = tx23.findIndex(t => t.endsWith(closeHex)), is = tx23.findIndex(t => /^TX save preset 1/.test(t));
    check('2.3.0: Save right after a step: open, the tempo, close, then the save frame', t23(tx23)[0] === tempoHex23(s0) && iw > 0 && iw < ic && ic < is, JSON.stringify(tx23));
  }
  await checkSoon('2.3.0: after Save the demo pedal stored the new tempo', `!state.presetDirty && Math.abs(__demo.tempo.buf - ${s0 + 1}) < 0.01`, () => js('JSON.stringify([state.presetDirty, __demo.tempo])'));
  await settle();
  // Follow the preset tempo, with the pedal's range.
  await js('__tempo.setFollow(true)');
  await js('document.activeElement.blur()');
  await key('n'); await waitFor('__metro.state.open'); await toComputerTab();
  await settle();
  n0 = await mark();
  await js('__metro.setBpm(300)');
  tt23 = t23(await txWait(n0, closed));
  check('2.3.0: "Follow the preset tempo": the metronome\'s 300 reaches the pedal as 240 (open, write, close)', tt23[1] === tempoHex23(240) && tt23[tt23.length - 1] === closeHex && (await tempoVal()) === '240' && await js('__metro.effectiveBpm() === 240 && __demo.pedalTempo.now === 240'), JSON.stringify(tt23));
  await js('__tempo.setFollow(false)');
  await key('Escape'); await waitFor('!__metro.state.open');
  await settle();
  // State field 60 (tempoScreenActive): with nothing in flight, the pedal's word on the screen wins.
  await typeTempo('100'); await settle({ quiet: 700 });   // off the 240 limit, so +1 changes the tempo
  await js('document.activeElement.blur()');
  await key('n'); await waitFor('__metro.state.open');
  {
    let b = await fieldTempo(), m = await mark();
    await click('[data-fk="pmetro-up"]');
    await txWait(m, (tx) => t23(tx).length >= 2); await sleep(600); await settle();
    await js('__demo.setScreen(false); __demo.reportTempo()'); await frame();
    check('2.3.0: state field 60 closes the editor\'s screen state (the pedal says closed)', await js('__tempo.screen.state === "closed"'), await js('__tempo.screen.state'));
    b = await fieldTempo(); m = await mark();
    await click('[data-fk="pmetro-up"]');
    const t = t23(await txWait(m, (tx) => t23(tx).length >= 2));
    check('2.3.0: … so the next write opens the screen again first', JSON.stringify(t) === JSON.stringify([tempoHex23(b), tempoHex23(b + 1)]) && await js('__demo.pedalTempo.open && Math.abs(__demo.pedalTempo.now - ' + (b + 1) + ') < 0.01'), JSON.stringify(t));
  }
  n0 = await mark();
  await key('Escape'); await waitFor('!__metro.state.open');
  await txWait(n0, closed); await sleep(700); await settle();
  await js('__demo.setScreen(true); __demo.reportTempo()'); await frame();
  check('2.3.0: state field 60 opens the editor\'s screen state (the pedal says open)', await js('__tempo.screen.state === "open"'), await js('__tempo.screen.state'));
  {
    const b = await fieldTempo(), m = await mark();
    await click('[data-fk="tempo-up"]');
    const t = t23(await txWait(m, closed));
    check('2.3.0: … so the next write needs no open (write, close)', JSON.stringify(t) === JSON.stringify([tempoHex23(b + 1), closeHex]) && await js('!__demo.pedalTempo.open && Math.abs(__demo.pedalTempo.now - ' + (b + 1) + ') < 0.01'), JSON.stringify(t));
  }
  await settle({ quiet: 700 });
  // Upstream's own metronome UI (V1.18) looked up the id "metroOverlay" (ours) from the state-dump parse and threw
  // while the window was open, so the rest of every state read was lost. build-core.js stubs that UI now.
  {
    const readWithWindowOpen = async (dirty, tab) => {
      const m = await txCount();
      await js(`state.stateBytes = [0x68, state.selectedPreset - 1, 0xC2, 0x01, 0x05, 0x32, 0x2E, 0x33, 0x2E, 0x30, 0xC8, 0x02, ${dirty}]; parseBufferedCurrentState()`); await frame();
      const lines = await js(`__ui.logs.filter(l => l.seq > ${m}).map(l => l.text)`);
      const sel = await js('state.selectedPreset');
      check('a state read with the metronome window open parses completely (no upstream metronome UI runs): ' + tab + ' tab',
        !lines.some(l => /state parse failed/.test(l)) && lines.includes('Current preset: ' + sel + (dirty ? ' (edited)' : '')) && (await js('state.presetDirty')) === Boolean(dirty) && await js('__metro.state.open && __metro.state.tab === "' + tab.toLowerCase() + '"'),
        JSON.stringify(lines.filter(l => !/^CURRENT STATE/.test(l)).slice(0, 6)));
    };
    await settle();
    await js('document.activeElement.blur()');
    await key('n'); await waitFor('__metro.state.open');
    await readWithWindowOpen(1, 'Pedal');
    await click('[data-fk="metro-tab-computer"]'); await settle();
    await readWithWindowOpen(0, 'Computer');
    await key('Escape'); await waitFor('!__metro.state.open');
    await js('__demo.load(state.selectedPreset)'); await settle();
  }
  // The real pedal's behaviour, kept by the demo: a 3:1 frame without fields 7–11 resets them to the protocol defaults.
  {
    const b = await fieldTempo();
    await js(`writeC304('Test: short open', buildFrame([0x18, 0x01, 0x20, 0x00, 0x2D, ...float32LE(${b}), 0x30, 0x00], 145)); writeC304('Test: short tempo', buildFrame([0x18, 0x01, 0x20, 0x00, 0x2D, ...float32LE(${b}), 0x30, 0x00], 145))`);
    await settle();
    check('2.3.0 demo: a frame without the metronome fields resets them', await js('(() => { const m = __demo.pedalTempo.metro; return m.volume === 0 && m.muted === false && m.timeSig === 0 && m.note === 0 && m.sound === 0; })()'), await js('JSON.stringify(__demo.pedalTempo.metro)'));
    await js(`writeC304('Test: close', buildFrame([0x18, 0x00], 145))`); await settle();
  }
  // Firmware 2.2.1: no Pedal tab (its frames: the block above).
  await loadDemo('&demoFirmware=2.2.1');
  await js('document.activeElement.blur()');
  await key('n'); await waitFor('__metro.state.open');
  check('2.2.1: the metronome window has no Pedal tab (today\'s window, no tab bar), and the inspector no Global | Preset switch', await js('document.getElementById("metroTabs").hidden && document.getElementById("metroPedal").hidden && document.getElementById("metroStart").offsetParent !== null && document.querySelector(\'[data-fk="tempo-scope"]\').hidden'));
  await key('Escape'); await waitFor('!__metro.state.open');
  await js('localStorage.removeItem("pedalMetronome")');
  await loadDemo('');

  // ---------------------------------------------------------------- Bluetooth chooser (issue #15)
  // The shell's picker (src/bt-picker.js) with fake devices, its chooser drawn by this page and answered with real
  // clicks. The test carries the messages between them, as the shell's IPC does: views to __bleChooser.show(),
  // the page's choices (__ble.choices) and connect results (__ble.results) back to the picker.
  {
    const { createBluetoothPicker, sortDevices, realName } = require('../src/bt-picker');
    const dev = (deviceId, deviceName = '') => ({ deviceId, deviceName });
    const OTHERS = [dev('AA:01', 'JBL Flip 5'), dev('AA:02', 'Razer Nomv2X LE'), dev('AA:03', 'Bose QC45'), dev('AA:04'),
      dev('AA:05', 'Logitech MX Keys'), dev('AA:06', 'Nanoleaf Shapes'), dev('AA:07', 'Unknown or Unsupported Device (AA:07)'),
      dev('AA:08', 'Galaxy Buds2'), dev('AA:09', 'Sonos Roam'), dev('AA:0A', 'Cortex Speaker'), dev('AA:0B', 'Apple Watch'), dev('AA:0C')];
    const NANO = dev('NN:01', 'Neural DSP Nano Cortex');
    let saved = null;
    let pageQueue = Promise.resolve();
    const makePicker = () => {
      const p = { again: [], hints: [], picked: [] };
      p.picker = createBluetoothPicker({
        store: { get: () => saved, set: (v) => { saved = v; } },
        show: (view) => { pageQueue = pageQueue.then(() => js('__bleChooser.show(' + JSON.stringify(view) + ')')); },
        hint: async (h) => { p.hints.push(h); }, connectAgain: (o) => p.again.push(o), chooserMs: 40, autoMs: 150,
      });
      p.cb = (id) => p.picked.push(id);
      return p;
    };
    const synced = async () => { await pageQueue; await frame(); };
    const toShell = async (p) => {   // the page's answers, as the preload bridge would carry them
      for (const c of await js('__ble.choices.splice(0)')) p.picker.choose(c);
      for (const k of await js('__ble.results.splice(0)')) p.picker.result(k);
    };
    const chooserUp = () => js('!!document.querySelector(".bt-chooser")');
    const rowsText = () => js('[...document.querySelectorAll(".bt-row")].map(r => r.querySelector(".name").textContent + (r.querySelector(".tag") ? " [" + r.querySelector(".tag").textContent + "]" : "") + (r.textContent === r.querySelector(".name").textContent + (r.querySelector(".tag")?.textContent || "") ? "" : " <stray text>"))');
    // The core's log lines when the picked device has no A002/A003 (from the issue's log).
    const failNoService = () => js(`(() => { for (const u of ['0000a002', '0000a003']) log('Service unavailable ' + u + '-0000-1000-8000-00805f9b34fb: No Services matching UUID ' + u + '-0000-1000-8000-00805f9b34fb found in Device.');
      log('Connect failed: C304/C305 not found under A002/A003'); })()`);
    await js('__ble.choices.length = 0; __ble.results.length = 0');

    // Order and names
    const order = sortDevices(OTHERS.map(d => ({ id: d.deviceId, name: realName(d.deviceName, d.deviceId) })), { notNano: new Set(['AA:02']) }).map(d => d.id);
    check('chooser order: Nano-like names, then unnamed devices, then the rest, then devices that failed the service check',
      order.join() === 'AA:06,AA:0A,AA:04,AA:07,AA:0C,AA:01,AA:03,AA:05,AA:08,AA:09,AA:0B,AA:02', order.join());
    check('a name made from the address ("Unknown or Unsupported Device (…)") counts as unnamed', realName('Unknown or Unsupported Device (AA:07)', 'AA:07') === '' && realName('Neural DSP Nano Cortex', 'NN:01') === 'Neural DSP Nano Cortex');

    // A fresh install scans for the Nano's service; a pedal found that way is taken at once, even without a name.
    let p = makePicker();
    check('with nothing remembered, Connect scans for the Nano Cortex service only ("nano" scan)', p.picker.beginRequest({}) === 'nano');
    p.picker.onSelect([dev('NN:02')], p.cb);
    check('"nano" scan: the first device offering the service is picked without a chooser, even unnamed', p.picked.join() === 'NN:02' && !(await chooserUp()));
    check('picking it does not remember it yet', saved === null);
    await js('__ui.demo = false; setStatus("Connected", true); __ui.demo = true'); await toShell(p);
    check('remembered once the editor found C304/C305 on it (the page reports "ok")', saved && saved.id === 'NN:02' && saved.via === 'nano' && saved.name === 'Nano Cortex', JSON.stringify(saved));
    saved = null;

    // Nothing found yet: the chooser waits, with the pairing hint and the way to every device.
    p = makePicker();
    p.picker.beginRequest({});
    p.picker.onSelect([], p.cb);
    await waitFor(chooserUp); await synced();
    check('"nano" scan, nothing yet: "Looking for your Nano Cortex" with the pairing hint',
      (await js('document.querySelector("[data-fk=bt-title]").textContent')) === 'Looking for your Nano Cortex'
      && /^Put the Nano Cortex in pairing mode: hold EXIT \+ CAPTURE for about a second, until the Gain ring lights up\./.test(await js('document.querySelector("[data-fk=bt-hint]").textContent')),
      await js('document.querySelector("[data-fk=bt-hint]").textContent'));
    check('"nano" scan: an empty list explains itself and offers Show all Bluetooth devices', await js('!!document.querySelector("[data-fk=bt-empty]") && !document.querySelector("[data-fk=bt-all]").hidden'));
    await shot('bt-chooser-waiting');
    await click('[data-fk="bt-all"]');
    check('Show all Bluetooth devices closes the chooser and asks for an "all" scan', !(await chooserUp()) && JSON.stringify(await js('__ble.choices')) === '["all"]');
    await toShell(p);
    check('… which cancels the filtered request (the page starts the next one)', p.picked.join() === '' && p.picked.length === 1);

    // Every device nearby: all listed, sorted, live, nothing remembered by picking.
    p = makePicker();
    check('the fallback list is an "all" scan', p.picker.beginRequest({ want: 'all' }) === 'all');
    p.picker.onSelect(OTHERS.slice(0, 3), p.cb);
    await waitFor(chooserUp); await synced();
    check('"all" scan: no Nano-like name, so the chooser opens', (await js('document.querySelector("[data-fk=bt-title]").textContent')) === 'Choose your Nano Cortex' && (await js('document.querySelector("[data-fk=bt-all]").hidden')));
    p.picker.onSelect(OTHERS, p.cb);
    await synced();
    const listed = await rowsText();
    check('more than 8 devices: all 12 are listed (no cap)', listed.length === 12, listed.length + ': ' + listed.join(' | '));
    check('the list updates while the chooser stays open', await chooserUp() && /Scanning… 12 devices nearby\./.test(await js('document.querySelector("[data-fk=bt-status]").textContent')));
    check('in the chooser: Nano-like names first, then unnamed devices, then the rest',
      listed.slice(0, 5).join(' | ') === 'Nanoleaf Shapes [Looks like a Nano Cortex] | Cortex Speaker [Looks like a Nano Cortex] | Unnamed device · …AA04 | Unnamed device · …AA07 | Unnamed device · …AA0C'
      && listed[5] === 'JBL Flip 5', listed.join(' | '));
    check('the list scrolls instead of growing past the window', await js('(() => { const l = document.querySelector(".bt-list"); return l.scrollHeight > l.clientHeight + 20 && document.querySelector(".bt-chooser").getBoundingClientRect().bottom <= innerHeight; })()'));
    await shot('bt-chooser-all');
    const razer = await js('[...document.querySelectorAll(".bt-row")].findIndex(r => r.dataset.id === "AA:02")');
    await click('[data-fk="bt-dev-' + razer + '"]');   // scrolled into view, then a real click
    await toShell(p);
    check('clicking a row picks that device', p.picked.join() === 'AA:02' && !(await chooserUp()));
    await failNoService(); await toShell(p);
    check('a non-Nano pick is not remembered (its services were not found)', saved === null && p.picker.notNano.has('AA:02'));
    check('… and the chooser is asked for again, with a notice', JSON.stringify(p.again) === '[{"want":"all","choose":true,"notice":"not-nano"}]', JSON.stringify(p.again));
    p.picker.beginRequest(p.again[0]);
    p.picker.onSelect(OTHERS, p.cb);
    await waitFor(chooserUp); await synced();
    const again = await rowsText();
    check('the device that failed sorts last, marked "Not a Nano Cortex", and the notice says why',
      again[again.length - 1] === 'Razer Nomv2X LE [Not a Nano Cortex]' && /isn’t a Nano Cortex/.test(await js('document.querySelector("[data-fk=bt-notice]").textContent')), again.join(' | '));
    p.picker.onSelect([...OTHERS, NANO], p.cb);
    await synced();
    check('the Nano Cortex turning up while the chooser is open is picked by its name, and the chooser closes', p.picked.join() === 'AA:02,NN:01' && !(await chooserUp()));
    await js('__ui.demo = false; setStatus("Connected", true); __ui.demo = true'); await toShell(p);
    check('found via the full list: remembered with via "all", so the next scan starts there', saved && saved.id === 'NN:01' && saved.name === 'Neural DSP Nano Cortex' && saved.via === 'all' && p.picker.beginRequest({}) === 'all', JSON.stringify(saved));
    p.picker.onSelect([NANO], p.cb);
    check('the remembered pedal is picked at once', p.picked.slice(-1)[0] === 'NN:01');
    await js('__ui.connectError = ""; render()');

    // 1.0.0 remembered a Razer headset: the service failure forgets it and the chooser opens again.
    saved = { id: 'AA:02', name: 'Razer Nomv2X LE', at: '2026-10-17T13:47:35.739Z' };
    p = makePicker();
    p.picker.beginRequest({ want: 'all' });
    p.picker.onSelect(OTHERS, p.cb);
    check('a remembered device is picked without asking', p.picked.join() === 'AA:02');
    await failNoService(); await toShell(p);
    check('a service failure (No Services matching A002/A003) clears the remembered device', saved === null);
    check('… and asks for the chooser again', p.again.length === 1 && p.again[0].choose === true);
    p.picker.beginRequest(p.again[0]);
    p.picker.onSelect(OTHERS, p.cb);
    await waitFor(chooserUp); await synced();
    check('the forgotten device is not picked again; the chooser opens at once', p.picked.join() === 'AA:02' && await chooserUp());
    await key('Escape'); await toShell(p);
    check('Esc cancels the chooser', !(await chooserUp()) && p.picked.join() === 'AA:02,');
    await js('__ui.connectError = ""; render()');

    // A dropped link while looking for the services proves nothing: the remembered pedal stays.
    saved = { id: 'NN:01', name: 'Neural DSP Nano Cortex', at: '2026-10-20T10:00:00.000Z', via: 'nano' };
    p = makePicker();
    p.picker.beginRequest({});
    p.picker.onSelect([NANO], p.cb);
    await js(`(() => { log('Requesting Nano Cortex...'); log('Service unavailable 0000a002-0000-1000-8000-00805f9b34fb: GATT Server is disconnected. Cannot retrieve services.'); log('Connect failed: C304/C305 not found under A002/A003'); })()`);
    await toShell(p);
    check('a dropped link during service discovery keeps the remembered pedal', saved && saved.id === 'NN:01' && p.again.length === 0);
    await js('__ui.connectError = ""; render()');

    // Scan again, and reconnect at launch.
    p = makePicker();
    p.picker.beginRequest({ want: 'all' });
    p.picker.onSelect([dev('AA:01', 'JBL Flip 5')], p.cb);
    await waitFor(chooserUp); await synced();
    await click('[data-fk="bt-rescan"]');
    check('Scan again closes the chooser and asks for a new scan', !(await chooserUp()) && (await js('__ble.choices.slice(-1)[0]')) === 'rescan');
    await toShell(p);
    check('… cancelling the running request first', p.picked.join() === '');
    p = makePicker();
    p.picker.beginRequest({ auto: true });
    p.picker.onSelect([dev('NN:03', 'Neural DSP Nano Cortex'), ...OTHERS], p.cb);
    await waitFor(() => p.picked.length > 0, { timeout: 2000 });
    check('reconnect at launch takes only the remembered pedal: another Nano is not picked, no chooser', p.picked.join() === '' && p.hints.join() === 'auto-none' && !(await chooserUp()));
    saved = null;
    await js('__ble.choices.length = 0; __ble.results.length = 0; __ui.connectError = ""; render()');
  }

  // ---------------------------------------------------------------- update notifications
  // src/updates.js (the shell's side) with a fake electron-updater and fake timers; its events drive the page's modal
  // (__updates.event, as the preload bridge does) and the modal's answers (__updates.actions) go back to it.
  {
    const { createUpdates, installMode, notesExcerpt, FIRST_MS, DAY_MS } = require('../src/updates');
    const { EventEmitter } = require('events');
    check('updates: the macOS zip, the NSIS installer and the AppImage install themselves; the portable exe and the deb only link to the release',
      installMode('darwin', {}) === 'install' && installMode('win32', {}) === 'install' && installMode('win32', { PORTABLE_EXECUTABLE_FILE: 'C:\\x\\nce.exe' }) === 'notify'
      && installMode('linux', { APPIMAGE: '/home/x/nce.AppImage' }) === 'install' && installMode('linux', {}) === 'notify');
    const HTML = '<h3>Fixed</h3>\n<ul>\n<li>Connecting on a computer with many Bluetooth devices (<a href="https://github.com/x">#15</a>).</li>\n<li>Only a real Nano Cortex is remembered &amp; reused.</li>\n</ul>\n<hr>\n<p>macOS builds are signed with a Developer ID.</p>';
    check('release notes become plain text: headings, bullets, entities; the footer after the rule is left out',
      notesExcerpt(HTML) === 'Fixed\n• Connecting on a computer with many Bluetooth devices (#15).\n• Only a real Nano Cortex is remembered & reused.', JSON.stringify(notesExcerpt(HTML)));
    const long = notesExcerpt('word '.repeat(200), 100);
    check('long release notes are cut at a word with an ellipsis', long.length <= 100 && long.endsWith('…') && !/wor…$/.test(long), JSON.stringify(long));

    let settings = { auto: true, skipped: null };
    let pageQueue = Promise.resolve();
    const make = (mode) => {
      const u = new EventEmitter();
      u.calls = []; u.onCheck = null;
      u.checkForUpdates = async () => { u.calls.push('check'); if (u.onCheck) return u.onCheck(); return {}; };
      u.downloadUpdate = async () => { u.calls.push('download'); };
      u.quitAndInstall = (...a) => u.calls.push('quitAndInstall ' + a.join(','));
      const t = { timers: [], setTimeout: (fn, ms) => t.timers.push({ fn, ms, every: false, on: true }), setInterval: (fn, ms) => t.timers.push({ fn, ms, every: true, on: true }) };
      t.clearTimeout = t.clearInterval = (id) => { if (t.timers[id - 1]) t.timers[id - 1].on = false; };
      const r = { u, t, opened: [], events: [] };
      r.up = createUpdates({
        updater: u, store: { get: () => settings, set: (patch) => Object.assign(settings, patch) },
        send: (ev) => { r.events.push(ev); pageQueue = pageQueue.then(() => js('__updates.event(' + JSON.stringify(ev) + ')')); },
        openExternal: (url) => r.opened.push(url), currentVersion: '1.0.1', mode, releaseUrl: (v) => LINKS.releases + '/tag/v' + v, timers: t,
      });
      return r;
    };
    const synced = async () => { await pageQueue; await frame(); };
    const answer = async (r) => { for (const a of await js('__updates.actions.splice(0)')) r.up.action(a); };   // the page's answers, as the bridge carries them
    const modalUp = () => js('!!document.querySelector(".upd-modal")');
    const buttons = () => js('[...document.querySelectorAll(".upd-modal .row button")].map(b => b.textContent).join("|")');
    const toastText = () => js('document.getElementById("toast").classList.contains("show") ? document.getElementById("toast").textContent : ""');
    const offer = async (r, version, notes = HTML) => { r.u.emit('update-available', { version, releaseNotes: notes }); await synced(); };

    let r = make('install');
    check('updates: nothing downloads by itself; a download the user started installs on quit', r.u.autoDownload === false && r.u.autoInstallOnAppQuit === true);
    r.up.start();
    check('updates: the first check ' + FIRST_MS / 1000 + ' s after launch, then every 24 hours', r.t.timers.length === 2 && r.t.timers[0].ms === FIRST_MS && !r.t.timers[0].every && r.t.timers[1].ms === DAY_MS && r.t.timers[1].every && DAY_MS === 86400000);
    r.t.timers[0].fn();
    check('the scheduled check asks the updater', r.u.calls.join() === 'check');

    await offer(r, '1.0.2');
    check('an update opens the modal: the new version, a notes excerpt and a link to the full notes',
      await modalUp() && (await js('document.querySelector("[data-fk=upd-title]").textContent')) === 'Version 1.0.2 is available'
      && (await js('document.querySelector("[data-fk=upd-notes]").textContent')).startsWith('Fixed\n• Connecting on a computer')
      && (await js('document.querySelector("[data-fk=upd-notes-link]").href')) === LINKS.releases + '/tag/v1.0.2');
    check('the three choices: Skip this version, Remind me later, Download and install', (await buttons()) === 'Skip this version|Remind me later|Download and install', await buttons());
    await shot('update-available');
    await click('[data-fk="upd-later"]'); await answer(r);
    check('Remind me later closes the modal and stores nothing', !(await modalUp()) && settings.skipped === null);
    r.t.timers[1].fn(); await offer(r, '1.0.2');
    check('… and the next scheduled check offers it again', await modalUp());
    await click('[data-fk="upd-skip"]'); await answer(r);
    check('Skip this version closes the modal and stores the version', !(await modalUp()) && settings.skipped === '1.0.2');
    const n0 = r.events.length;
    r.t.timers[1].fn(); await offer(r, '1.0.2');
    check('a skipped version is never offered by the automatic checks', r.events.length === n0 && !(await modalUp()));
    await offer(r, '1.0.3');
    check('a newer version is offered again', await modalUp() && (await js('document.querySelector("[data-fk=upd-title]").textContent')) === 'Version 1.0.3 is available');
    await key('Escape'); await answer(r);
    check('Esc means Remind me later', !(await modalUp()) && settings.skipped === '1.0.2');

    // Download and install: progress, then Restart to update / Later.
    await offer(r, '1.0.3');
    await click('[data-fk="upd-download"]'); await answer(r);
    check('Download and install starts the download and shows progress', r.u.calls.includes('download') && await js('!document.querySelector("[data-fk=upd-progress]").hidden') && (await buttons()) === '');
    r.u.emit('download-progress', { percent: 42.4 }); await synced();
    check('the progress bar follows the download', (await js('document.querySelector("[data-fk=upd-pct]").textContent')) === 'Downloading… 42\u202f%' && (await js('document.querySelector(".upd-bar > span").style.width')) === '42%');
    await key('Escape');
    check('Esc does nothing while downloading', await modalUp());
    await shot('update-downloading');
    r.u.emit('update-downloaded', { version: '1.0.3' }); await synced();
    check('downloaded: "Version 1.0.3 is ready" with Later and Restart to update', (await js('document.querySelector("[data-fk=upd-title]").textContent')) === 'Version 1.0.3 is ready' && (await buttons()) === 'Later|Restart to update', await buttons());
    await click('[data-fk="upd-later"]'); await answer(r);
    check('Later closes it and says the update installs on quit', !(await modalUp()) && (await toastText()) === 'The update installs when you quit.' && !r.u.calls.some(c => c.startsWith('quitAndInstall')));
    const c0 = r.u.calls.length;
    await r.up.check(true); await synced();
    check('Check for Updates… after a download offers the restart again, without checking', (await buttons()) === 'Later|Restart to update' && r.u.calls.length === c0, (await buttons()) + ' ' + r.u.calls.join());
    await click('[data-fk="upd-restart"]'); await answer(r);
    check('Restart to update quits and installs (and relaunches)', r.u.calls.includes('quitAndInstall false,true'));
    await js('__updates.close()');

    // Manual checks answer; automatic ones stay quiet unless there is something to offer.
    r = make('install');
    r.u.onCheck = () => { r.u.emit('update-not-available', { version: '1.0.1' }); return {}; };
    await r.up.check(true); await synced();
    check('Check for Updates…: "You’re up to date."', (await toastText()) === 'You’re up to date.' && r.events.map(e => e.type).join() === 'checking,none');
    r.u.onCheck = () => { r.u.emit('error', new Error('Cannot find latest-mac.yml in the latest release artifacts\nstack…')); throw new Error('x'); };
    await r.up.check(true); await synced();
    check('Check for Updates…: an error shows as a toast', (await toastText()) === 'Couldn’t check for updates: Cannot find latest-mac.yml in the latest release artifacts', await toastText());
    const e0 = r.events.length;
    await r.up.check(false); await synced();
    check('an automatic check that fails says nothing', r.events.length === e0);
    r.u.onCheck = () => { r.u.emit('update-available', { version: '1.0.2', releaseNotes: HTML }); return {}; };   // the updater emits during the check
    await r.up.check(true); await synced();
    r.u.onCheck = null;
    check('Check for Updates… offers a skipped version (it was asked for)', await modalUp() && (await js('document.querySelector("[data-fk=upd-title]").textContent')) === 'Version 1.0.2 is available');
    await click('[data-fk="upd-download"]'); await answer(r);
    r.u.emit('error', new Error('net::ERR_INTERNET_DISCONNECTED')); await synced();
    check('a failed download closes the modal with a toast', !(await modalUp()) && (await toastText()) === 'The update couldn’t be downloaded: net::ERR_INTERNET_DISCONNECTED', await toastText());
    // macOS: the zip is in ('update-downloaded'), then Squirrel.Mac refuses its signature (seen with ad-hoc builds).
    r.u.onCheck = () => { r.u.emit('update-available', { version: '1.0.3', releaseNotes: '' }); return {}; };
    await r.up.check(true); await synced(); r.u.onCheck = null;
    await click('[data-fk="upd-download"]'); await answer(r);
    r.u.emit('update-downloaded', { version: '1.0.3' }); await synced();
    r.u.emit('error', new Error('Error: Code signature at URL file:///x/Nano%20Cortex%20Editor.app/ did not pass validation: code failed to satisfy specified code requirement(s)')); await synced();
    check('an install refused after the download (Squirrel.Mac) closes the modal: nothing to restart', !(await modalUp()) && /^The update couldn’t be installed: Error: Code signature/.test(await toastText()) && r.up.state.downloaded === null, await toastText());
    await r.up.check(true); await synced();
    check('… and the next Check for Updates… checks again', r.u.calls.filter(c => c === 'check').length >= 3);

    // Notify only (the portable exe, the deb): Download opens the release page.
    r = make('notify');
    check('notify-only builds never install on quit', r.u.autoInstallOnAppQuit === false);
    await offer(r, '1.0.3');
    check('notify-only: Skip this version, Remind me later, Download', (await buttons()) === 'Skip this version|Remind me later|Download', await buttons());
    await click('[data-fk="upd-download"]'); await answer(r);
    check('notify-only: Download opens the release page and downloads nothing', !(await modalUp()) && r.opened.join() === LINKS.releases + '/tag/v1.0.3' && !r.u.calls.includes('download'));

    // The setting: off stops the schedule, on starts it again.
    r = make('install');
    r.up.start();
    r.up.setAuto(false);
    check('turning automatic checks off stores it and cancels the schedule', settings.auto === false && r.t.timers.every(x => !x.on));
    const r2 = make('install'); r2.up.start();
    check('with automatic checks off, nothing is scheduled at launch', r2.t.timers.length === 0);
    r2.up.setAuto(true);
    check('turning them on schedules them again', settings.auto === true && r2.t.timers.filter(x => x.on).length === 2);
    settings = { auto: true, skipped: null };

    // Settings → General → Advanced, and the Help menu.
    await key(',', [MOD]);
    await waitFor('!!document.querySelector(\'[data-fk="set-autoupdate"]\')');
    check('Settings → Advanced: "Check for updates automatically", disabled outside the desktop app',
      (await js('document.querySelector(\'[data-fk="set-autoupdate"]\').textContent')) === 'Check for updates automatically' && await js('document.querySelector(\'[data-fk="set-autoupdate"]\').disabled')
      && (await js('document.querySelector(\'[data-fk="set-autoupdate-note"]\').textContent')) === 'Only in the desktop app.');
    await key('Escape'); await waitFor('!document.querySelector(".modal")');
    const help = menuFor(false).join(',');
    check('Help → Check for Updates…', /Show Log File,-,Check for Updates…,Support the Project…/.test(help), help);
  }

  // ---------------------------------------------------------------- dev remote hardening (src/dev-remote.js)
  // No window involved: who the remote answers (not a browser, not another Host name) and where /shot may write.
  {
    const { devRemoteRequestAllowed, refuseBrowserRequest, devShotPath, shotRoots } = require('../src/dev-remote');
    const http = require('http');
    const os = require('os');
    const curl = { host: '127.0.0.1:4848', 'user-agent': 'curl/8.7.1', accept: '*/*' };
    const ok = (extra, port = 4848, base = curl) => devRemoteRequestAllowed({ ...base, ...extra }, port);
    check('dev remote: a plain curl (127.0.0.1 or localhost, with the right port) is allowed',
      ok({}) && ok({ host: 'localhost:4848' }) && ok({ host: 'LocalHost:4848' }) && ok({ 'content-type': 'application/x-www-form-urlencoded' }));
    check('dev remote: any Origin header is refused, whatever its value or spelling',
      !ok({ origin: 'https://example.com' }) && !ok({ Origin: 'https://example.com' }) && !ok({ ORIGIN: 'null' }) && !ok({ origin: '' }) && !ok({ origin: 'http://127.0.0.1:4848' }));
    check('dev remote: any Sec-Fetch-Site / -Mode / -Dest header is refused (an <img> or a no-cors fetch carries them)',
      !ok({ 'sec-fetch-site': 'cross-site' }) && !ok({ 'Sec-Fetch-Mode': 'no-cors' }) && !ok({ 'SEC-FETCH-DEST': 'image' }) && !ok({ 'sec-fetch-site': 'same-origin' }));
    check('dev remote: a Host that is not exactly 127.0.0.1:<port> or localhost:<port> is refused (DNS rebinding)',
      !ok({ host: 'attacker.example:4848' }) && !ok({ host: 'attacker.example' }) && !ok({ host: '127.0.0.1' }) && !ok({ host: '127.0.0.1:4849' }) && !ok({ host: 'localhost' })
      && !ok({ host: '127.0.0.1.attacker.example:4848' }) && !ok({ host: 'localhost.attacker.example:4848' }) && !ok({ host: '127.0.0.1:4848.attacker.example' })
      && !ok({ host: '[::1]:4848' }) && !ok({ host: '0.0.0.0:4848' }) && !ok({ host: '' }) && !ok({ host: ['127.0.0.1:4848', 'attacker.example'] })
      && !devRemoteRequestAllowed({ 'user-agent': 'curl' }, 4848) && !devRemoteRequestAllowed(undefined, 4848));
    check('dev remote: the port in Host must be the remote\'s own', ok({ host: '127.0.0.1:4881' }, 4881) && !ok({ host: '127.0.0.1:4848' }, 4881));

    // The same rules over a real socket: Node's own client sends exactly the headers given.
    const server = http.createServer((req, res) => {
      if (refuseBrowserRequest(req, res, server.address().port)) return;
      res.setHeader('Content-Type', 'application/json'); res.end('{"ok":true,"ran":true}');
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const call = (headers, method = 'GET') => new Promise((resolve, reject) => {
      const rq = http.request({ host: '127.0.0.1', port, path: '/eval', method, headers }, (res) => {
        let body = ''; res.on('data', (c) => { body += c; }); res.on('end', () => resolve({ status: res.statusCode, body }));
      });
      rq.on('error', reject); rq.end(method === 'POST' ? '1+1' : undefined);
    });
    const plain = await call({}), withOrigin = await call({ Origin: 'https://example.com' }, 'POST');
    const fetchImg = await call({ 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Mode': 'no-cors', 'Sec-Fetch-Dest': 'image' });
    const rebound = await call({ Host: 'attacker.example:' + port }), viaName = await call({ Host: 'localhost:' + port });
    server.close();
    check('dev remote over HTTP: a plain request runs; Origin, Sec-Fetch-* and a foreign Host get 403 {ok:false,error:"browser requests are refused"} and nothing runs',
      plain.status === 200 && JSON.parse(plain.body).ran === true && viaName.status === 200
      && [withOrigin, fetchImg, rebound].every((r) => r.status === 403 && r.body === '{"ok":false,"error":"browser requests are refused"}'),
      JSON.stringify([plain, withOrigin, fetchImg, rebound, viaName]));

    // /shot: a .png inside test-output/, docs/images/ or a temp folder, nothing else.
    const shotBase = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nano-devshot-')));
    const repo = path.join(shotBase, 'repo'), outside = path.join(shotBase, 'outside');
    fs.mkdirSync(path.join(repo, 'test-output'), { recursive: true }); fs.mkdirSync(path.join(repo, 'docs', 'images'), { recursive: true }); fs.mkdirSync(outside);
    fs.symlinkSync(outside, path.join(repo, 'test-output', 'link-out'));
    fs.symlinkSync(path.join(outside, 'later.png'), path.join(repo, 'test-output', 'dangling.png'));
    fs.symlinkSync(path.join(outside, 'target.png'), path.join(repo, 'test-output', 'to-file.png')); fs.writeFileSync(path.join(outside, 'target.png'), 'x');
    const tmp = path.join(shotBase, 'tmp'); fs.mkdirSync(tmp);
    // Explicit roots: the real list also has /tmp, which on Linux CI holds this fixture, and the "outside" cases must stay outside.
    const roots = [path.join(repo, 'test-output'), path.join(repo, 'docs', 'images'), tmp];
    check('dev remote /shot: the folders are test-output/, docs/images/ and the temp folder (plus /tmp off Windows)',
      shotRoots(repo, tmp).slice(0, 3).join('|') === roots.join('|') && (process.platform === 'win32' || shotRoots(repo, tmp)[3] === '/tmp'));
    const sp = (f) => devShotPath(f, repo, roots);
    check('dev remote /shot: a .png in test-output/, docs/images/ or the temp folder is written (relative paths start at the repo root; not-yet-existing folders are fine)',
      sp('test-output/a.png') === path.join(repo, 'test-output', 'a.png') && sp(path.join(repo, 'docs', 'images', 'x.PNG')) === path.join(repo, 'docs', 'images', 'x.PNG')
      && sp(path.join(tmp, 'nano-shot.png')) === path.join(tmp, 'nano-shot.png') && sp('test-output/new-dir/deep/a.png') === path.join(repo, 'test-output', 'new-dir', 'deep', 'a.png')
      && devShotPath(path.join(os.tmpdir(), 'nano-shot.png'), repo) === path.join(fs.realpathSync(os.tmpdir()), 'nano-shot.png')   // the default roots include the real OS temp folder
      && (process.platform === 'win32' || devShotPath('/tmp/nano-shot.png', repo) === path.join(fs.realpathSync('/tmp'), 'nano-shot.png')));
    check('dev remote /shot: not a .png, outside the three folders, or reaching out by ".." or by a symlink is refused (400 in the server)',
      sp('test-output/a.txt') === null && sp('test-output/a.png.sh') === null && sp('test-output/png') === null && sp('test-output/') === null && sp('') === null && sp(undefined) === null && sp(null) === null
      && sp('/etc/passwd.png') === null && sp(path.join(outside, 'x.png')) === null && sp('src/main.png') === null && sp('package.png') === null && sp('docs/x.png') === null
      && sp('test-output/../src/x.png') === null && sp('test-output/../../outside/x.png') === null && sp('../outside/x.png') === null
      && sp(path.join(repo, 'test-output') + '.png') === null && sp(path.join(repo, 'test-output-evil', 'a.png')) === null
      && sp('test-output/link-out/x.png') === null && sp('test-output/dangling.png') === null && sp('test-output/to-file.png') === null
      && sp('test-output/a\0.png') === null && sp(path.join(os.homedir(), 'Desktop', 'x.png')) === null && sp(path.join(os.homedir(), '.ssh', 'authorized_keys.png')) === null);
    fs.rmSync(shotBase, { recursive: true, force: true });
  }

  // ---------------------------------------------------------------- AI assistants (MCP): src/mcp-server.js, src/mcp-shell.js, pro/agent.js
  // The shell's agent half (the same module main uses) on a temporary NANO_MCP_DIR, wired to this window, whose preload
  // is exactly src/editor-preload.js's nanoAgent block. An MCP helper (mcp/helper.js, run by this Electron as Node)
  // talks MCP over stdio; every edit is checked by the packets it sends.
  {
    const A = agentT;
    const sock = path.join(A.dir, 'editor.sock'), tokenFile = path.join(A.dir, 'token');
    const CONTRACT = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'mcp', 'tools.json'), 'utf8'));
    const ERR = CONTRACT.errors;
    const helperPath = path.join(__dirname, '..', 'mcp', 'helper.js');
    const hexOf = (bytes) => bytes.map(b => b.toString(16).toUpperCase().padStart(2, '0')).join(' ');
    const varint = (v) => { const o = []; while (v > 0x7f) { o.push((v & 0x7f) | 0x80); v >>>= 7; } o.push(v); return o; };
    const f32hex = (v) => { const b = Buffer.alloc(4); b.writeFloatLE(v); return hexOf([...b]); };
    const ampHex = (id, raw) => { const p = [0, 0xC0, 0x18, id, 0x20, ...varint(raw), 0x28, 0x00, 0x1A, 0, 0, 0]; p[0] = p.length - 2; return hexOf(p); };
    const statusText = () => js('(document.querySelector(\'[data-fk="ai-status"]\') || {}).textContent || ""');
    const assistantLines = (n) => js('__ui.logs.filter(l => l.seq > ' + n + ' && /^Assistant: /.test(l.text)).map(l => l.text)');
    const reads = (tx) => tx.filter(t => !/^TX (Current preset state request|.* param refresh|Preview keep-alive|Cab\/IR settings|Library content|Retrieve|Metadata|FE metadata|Preset list request|Tempo screen)/i.test(t));
    function mcpClient(name) {
      const child = spawn(process.execPath, [helperPath], { env: { ...A.env, ELECTRON_RUN_AS_NODE: '1' }, stdio: ['pipe', 'pipe', 'pipe'] });
      const waiting = new Map();
      let id = 0, buf = '';
      child.stdout.on('data', (d) => {
        buf += d;
        for (let i; (i = buf.indexOf('\n')) >= 0;) {
          const line = buf.slice(0, i); buf = buf.slice(i + 1);
          if (!line.trim()) continue;
          const m = JSON.parse(line); const w = waiting.get(m.id);
          if (w) { waiting.delete(m.id); w(m); }
        }
      });
      const request = (method, params, ms = 30000) => new Promise((resolve) => {
        const n = ++id;
        const t = setTimeout(() => { waiting.delete(n); resolve({ timeout: true }); }, ms);
        waiting.set(n, (m) => { clearTimeout(t); resolve(m); });
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: n, method, params }) + '\n');
      });
      const call = async (tool, args = {}, ms) => {
        const r = await request('tools/call', { name: tool, arguments: args }, ms);
        const res = r.result || {};
        return { isError: !!res.isError, text: res.content && res.content[0] ? res.content[0].text : '', data: res.structuredContent || null, raw: r };
      };
      return { child, call, init: () => request('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name, version: '1' } }), close: () => { try { child.stdin.end(); child.kill(); } catch { /* gone */ } } };
    }
    const openAiSettings = async () => {
      if (!(await js('!!document.querySelector(".settings-modal")'))) await click('#settingsBtn');
      await click('[data-fk="set-tab-general"]');
      await waitFor('!!document.querySelector(\'[data-fk="set-ai"]\') && !document.querySelector(\'[data-fk="set-ai"]\').closest("[hidden]")');
    };
    const closeSettings = async () => { if (await js('!!document.querySelector(".settings-modal")')) { await click('.settings-modal .row .btn.primary'); await waitFor('!document.querySelector(".modal-bg")'); } };
    const modalTitle = () => js('(document.querySelector(".modal-bg:last-of-type .modal h2") || {}).textContent || ""');
    const modalAsked = () => js('(document.querySelector(".modal-bg:last-of-type .modal-asked") || {}).textContent || ""');
    const modalButton = (label) => '.modal-bg:last-of-type .modal .row button:nth-child(' + (label === 'cancel' ? 1 : 2) + ')';

    await loadDemo('');
    const mc = mcpClient('claude-code');
    const init = await mc.init();
    check('MCP: the helper answers initialize (server nano-cortex)', init.result && init.result.serverInfo && init.result.serverInfo.name === 'nano-cortex', JSON.stringify(init).slice(0, 200));
    let r = await mc.call('get_status');
    check('MCP: with AI assistants off every call answers errors.editorNotRunning', r.isError && r.text === ERR.editorNotRunning, r.text);

    // One switch, Settings → General → AI assistants: off by default, and while it is off nothing AI shows and
    // nothing listens. The launch path (shell.start()) with the setting off listens to nothing.
    const MSG = CONTRACT.messages;
    A.shell.start();
    await click('#settingsBtn');
    await waitFor('!!document.querySelector(".settings-modal") && !!document.querySelector(\'[data-fk="set-ai"]\')');
    check('Settings → General has the AI assistants switch, off by default, worded messages.aiSwitch / aiExplain, word for word',
      (await js('document.querySelector(\'[data-fk="set-ai"]\').getAttribute("aria-checked")')) === 'false'
      && (await js('document.querySelector(\'[data-fk="set-ai"]\').textContent')) === MSG.aiSwitch
      && (await js('document.querySelector(\'[data-fk="ai-explain"]\').textContent')) === MSG.aiExplain
      && await js('!document.querySelector(\'[data-fk="set-ai"]\').closest("[hidden]") && document.querySelector(\'[data-fk="set-tab-general"]\').classList.contains("on")'));
    check('… while it is off: no AI tab, no status, no buttons, no indicator, and no socket',
      await js('!document.querySelector(\'[data-fk="set-tab-ai"]\') && [...document.querySelectorAll(".settings-tabs [role=tab]")].map(b => b.textContent).join("|") === "General|Device|About" && document.querySelector(\'[data-fk="ai-on"]\').hidden && document.getElementById("agentPill").hidden')
      && !fs.existsSync(sock) && A.shell.status().phase === 'off');
    check('the switch lines up with the other toggles on the page (same left edge as Developer tools)',
      await js('Math.abs(document.querySelector(\'[data-fk="set-ai"]\').getBoundingClientRect().left - document.querySelector(\'[data-fk="set-devtools"]\').getBoundingClientRect().left) < 1'),
      await js('document.querySelector(\'[data-fk="set-ai"]\').getBoundingClientRect().left + " vs " + document.querySelector(\'[data-fk="set-devtools"]\').getBoundingClientRect().left'));
    await click('[data-fk="set-ai"]');
    await checkSoon('turning the switch on (a real click) starts listening: editor.sock appears, the status says messages.statusWaiting, the setting is stored', async () => fs.existsSync(sock) && (await statusText()) === MSG.statusWaiting && A.on === true, async () => (await statusText()) + ' on=' + A.on);
    check('… and General shows, under it, the status, Add to Claude Desktop… (not on Linux), Add to ChatGPT… and the manual line; still no AI tab',
      await js('!document.querySelector(\'[data-fk="ai-on"]\').hidden && !document.querySelector(\'[data-fk="set-tab-ai"]\')')
      && (await js('document.querySelector(\'[data-fk="ai-add-claude"]\').textContent')) === MSG.addClaude
      && (await js('document.querySelector(\'[data-fk="ai-add-claude-row"]\').hidden')) === !A.setup.claudeDesktop
      && (await js('document.querySelector(\'[data-fk="ai-add-chatgpt"]\').textContent')) === MSG.addChatGPT
      && (await js('document.querySelector(\'[data-fk="ai-other"]\').textContent')) === MSG.otherAssistants
      && await js('document.querySelector(\'[data-fk="ai-status"]\').getBoundingClientRect().height < 40 && document.querySelector(\'[data-fk="ai-explain"]\').getBoundingClientRect().height < 90')
      && await js('(() => { const x = (q) => document.querySelector(q).getBoundingClientRect().left; const edge = x(\'[data-fk="set-devtools-note"]\'); return [\'[data-fk="ai-explain"]\', \'[data-fk="ai-status"]\', \'[data-fk="ai-add-claude"]\', \'[data-fk="ai-add-chatgpt"]\', \'[data-fk="ai-other"]\'].filter(q => document.querySelector(q).getClientRects().length).every(q => Math.abs(x(q) - edge) < 1) && Math.abs(edge - x(\'[data-fk="set-autoupdate-note"]\')) < 1; })()')
      && await js('!document.querySelector(\'[data-fk="ai-claude-code-copy"], [data-fk="ai-cursor-install"], [data-fk="ai-vscode-install"], [data-fk="ai-json-copy"], .ai-setup-name\')'));
    if (process.platform !== 'win32') check('the token file is private (0600) and the folder 0700', (fs.statSync(tokenFile).mode & 0o777) === 0o600 && (fs.statSync(A.dir).mode & 0o777) === 0o700);
    await js('document.querySelector(\'[data-fk="ai-on"]\').scrollIntoView({ block: "center" }), true');
    await shot('ai-01-settings-on');
    const exe = process.execPath;
    const before = opened.length;
    await click('[data-fk="ai-other"]');
    await checkSoon('"Other assistants …: see the manual" opens the manual\'s AI assistants chapter in the browser', () => opened.length === before + 1 && opened[before] === LINKS.manual + '#17-ai-assistants', () => JSON.stringify(opened.slice(before)));

    // Claude Desktop: shows the entry, asks, merges keeping every other entry, backs up the old file.
    if (A.setup.claudeDesktop) {
      const cfg = A.setup.claudeDesktop;
      fs.mkdirSync(path.dirname(cfg), { recursive: true });
      const old = JSON.stringify({ theme: 'dark', mcpServers: { other: { command: '/usr/bin/other', args: ['x'] } } }, null, 2);
      fs.writeFileSync(cfg, old);
      await click('[data-fk="ai-add-claude"]');
      await checkSoon('Add to Claude Desktop… shows the entry it will write and the file, and asks first', async () => (await js('!document.querySelector(\'[data-fk="ai-add-claude-confirm"]\').hidden')) && JSON.parse(await js('document.querySelector(\'[data-fk="ai-add-claude-entry"]\').textContent'))['nano-cortex'].command === exe && fs.readFileSync(cfg, 'utf8') === old);
      await click('[data-fk="ai-add-claude-cancel"]');
      check('… Cancel leaves the file alone', fs.readFileSync(cfg, 'utf8') === old && !fs.existsSync(cfg + '.bak'));
      await click('[data-fk="ai-add-claude"]');
      await click('[data-fk="ai-add-claude-confirm-add"]');
      await checkSoon('… Add merges nano-cortex into claude_desktop_config.json, keeps the other entries and settings, and backs up the old file', () => {
        try {
          const now = JSON.parse(fs.readFileSync(cfg, 'utf8'));
          return now.theme === 'dark' && now.mcpServers.other.command === '/usr/bin/other' && JSON.stringify(now.mcpServers['nano-cortex']) === JSON.stringify({ command: exe, args: [helperPath], env: { ELECTRON_RUN_AS_NODE: '1' } }) && fs.readFileSync(cfg + '.bak', 'utf8') === old;
        } catch { return false; }
      }, () => (fs.existsSync(cfg) ? fs.readFileSync(cfg, 'utf8') : 'no file'));
      check('… and says so', /^Added to Claude Desktop/.test(await js('document.querySelector(\'[data-fk="ai-add-claude-note"]\').textContent')));
    }

    // ChatGPT: the desktop app reads ~/.codex/config.toml (here a temporary CODEX_HOME). Shows the table, asks, appends
    // it keeping the file, backs up the old file; an existing nano-cortex table is left alone.
    {
      const toml = A.setup.chatgpt;
      const table = '[mcp_servers.nano-cortex]\ncommand = ' + JSON.stringify(exe) + '\nargs = [' + JSON.stringify(helperPath) + ']\nenv = { ELECTRON_RUN_AS_NODE = "1" }\n';
      const addChatGPT = async () => { await click('[data-fk="ai-add-chatgpt"]'); await waitFor('!document.querySelector(\'[data-fk="ai-add-chatgpt-confirm"]\').hidden'); };
      const note = () => js('document.querySelector(\'[data-fk="ai-add-chatgpt-note"]\').hidden ? "" : document.querySelector(\'[data-fk="ai-add-chatgpt-note"]\').textContent');
      check('ChatGPT: the file is CODEX_HOME/config.toml (~/.codex/config.toml by default)', toml === path.join(A.env.CODEX_HOME, 'config.toml') && !fs.existsSync(toml), toml);
      await addChatGPT();
      check('Add to ChatGPT… shows the [mcp_servers.nano-cortex] table and the file, and asks first', (await js('document.querySelector(\'[data-fk="ai-add-chatgpt-entry"]\').textContent')) === table
        && (await js('document.querySelector(\'[data-fk="ai-add-chatgpt-confirm"]\').textContent')).includes(toml) && !fs.existsSync(toml), await js('document.querySelector(\'[data-fk="ai-add-chatgpt-entry"]\').textContent'));
      await click('[data-fk="ai-add-chatgpt-cancel"]');
      check('… Cancel writes nothing', !fs.existsSync(toml));
      await addChatGPT();
      await click('[data-fk="ai-add-chatgpt-confirm-add"]');
      await checkSoon('… with no config.toml yet: creates it holding exactly the table, no backup, and says "Restart the ChatGPT app, then use a Work chat or Codex"', async () => fs.existsSync(toml) && fs.readFileSync(toml, 'utf8') === table && !fs.existsSync(toml + '.bak') && /Restart the ChatGPT app, then use a Work chat or Codex/.test(await note()), note);
      const other = '# my settings\nmodel = "gpt-5"\n\n[mcp_servers.other]\ncommand = "/usr/bin/other"\nargs = ["x"]\n\n[profiles.fast]\nmodel = "gpt-5-mini"';
      fs.writeFileSync(toml, other);
      fs.rmSync(toml + '.bak', { force: true });
      await addChatGPT();
      await click('[data-fk="ai-add-chatgpt-confirm-add"]');
      await checkSoon('… with other tables: appends the table after them, keeps the file otherwise byte for byte, backs up the old file', () => fs.readFileSync(toml, 'utf8') === other + '\n\n' + table && fs.existsSync(toml + '.bak') && fs.readFileSync(toml + '.bak', 'utf8') === other, () => fs.readFileSync(toml, 'utf8'));
      const mine = other + '\n\n[mcp_servers."nano-cortex"]\ncommand = "/somewhere/else"\n';
      fs.writeFileSync(toml, mine);
      fs.rmSync(toml + '.bak', { force: true });
      await addChatGPT();
      await click('[data-fk="ai-add-chatgpt-confirm-add"]');
      await checkSoon('… with a nano-cortex table already there: changes nothing, no backup, and says so', async () => fs.readFileSync(toml, 'utf8') === mine && !fs.existsSync(toml + '.bak') && /already/.test(await note()), note);
      const { codexTable, tomlString } = require('../src/mcp-setup');
      check('TOML strings are escaped (Windows backslashes, quotes, control characters)',
        tomlString('C:\\Program Files\\Nano "X"\\nano.exe') === '"C:\\\\Program Files\\\\Nano \\"X\\"\\\\nano.exe"' && tomlString('a\tb\x01') === '"a\\tb' + String.fromCharCode(92) + 'u0001"'
        && codexTable({ command: 'C:\\A\\b.exe', args: ['C:\\h.js'], env: { ELECTRON_RUN_AS_NODE: '1' } }) === '[mcp_servers.nano-cortex]\ncommand = "C:\\\\A\\\\b.exe"\nargs = ["C:\\\\h.js"]\nenv = { ELECTRON_RUN_AS_NODE = "1" }\n');
      fs.rmSync(path.dirname(toml), { recursive: true, force: true });
    }

    // An assistant connects: status line, indicator, toast.
    let n0 = await mark();
    r = await mc.call('get_status');
    check('MCP get_status through the helper: edition, connected, preset, assistants', !r.isError && r.data.editor.edition === 'electron' && r.data.editor.version === LINKS.version && r.data.connected === true && r.data.preset.number === (await js('state.selectedPreset')) && r.data.preset.unsaved === false && r.data.audition === null && JSON.stringify(r.data.assistants.clients) === '["Claude Code"]', r.text.slice(0, 300));
    const label = CONTRACT.clients.names['claude-code'];
    await checkSoon('Settings shows messages.statusConnected with the client\'s display name from tools.json → clients ("Connected: Claude Code")', async () => (await statusText()) === MSG.statusConnected.replace('{clients}', label) && label === 'Claude Code', statusText);
    await checkSoon('a toast says messages.connected ("Claude Code connected")', async () => (await toastText()) === MSG.connected.replace('{client}', label), toastText);
    check('the status bar shows messages.pill ("Assistant connected"), its tooltip names the client', await js('!document.getElementById("agentPill").hidden && /Claude Code/.test(document.getElementById("agentPill").title)') && (await js('document.getElementById("agentPill").textContent')) === MSG.pill);
    await closeSettings();
    check('… it is a label, not a button: not focusable, no role', await js('(() => { const p = document.getElementById("agentPill"); return p.tagName === "SPAN" && p.tabIndex < 0 && !p.getAttribute("role"); })()'));
    await click('#agentPill');
    await sleep(300);
    check('… and clicking it does nothing (no Settings)', await js('!document.querySelector(".settings-modal")'));
    await shot('ai-02-connected');
    await closeSettings();

    // While another preset loads, the editor still holds the old one's amounts: wait for the read, or say busy.
    {
      const home = await js('state.selectedPreset'), away = home === 5 ? 6 : 5;
      await js('NanoLive.gate.setPercent(70); __demo.hooks.dropStateReads = true');
      await js(`void selectPreset(${away})`);
      const asked = mc.call('get_current_preset');
      const edit = mc.call('set_gate', { reduction: 30 });
      await waitFor(() => js(`state.selectedPreset === ${away} && state.protocol.presetLoad && !state.presetLoadTimer`));   // the state is asked for
      await sleep(400);
      const n1 = await mark();
      const early = (await txSince(n0)).filter(t => /Gate reduction/.test(t));
      await js(`(() => { state.stateBytes = [0x08, 1, 0x18, 0x7F, 0x48, 3, 0x68, ${away - 1}, 0xAD, 0x03, ...float32LE(158 / 255), 0xC5, 0x03, ...float32LE(120)]; parseBufferedCurrentState(); })()`);
      const a = await asked, e = await edit;
      check('get_current_preset while a preset loads waits for its values (not the last preset’s 70 %)', !a.isError && a.data.number === away && a.data.gate.reduction === 50, JSON.stringify(a.data && [a.data.number, a.data.gate]));
      check('… and an edit asked for meanwhile is sent only after that read', !e.isError && early.length === 0 && (await txSince(n1)).some(t => /Gate reduction 30%/.test(t)), JSON.stringify([early, await txSince(n1)]));
      await js(`void selectPreset(${home})`);
      const none = await mc.call('get_current_preset');
      check('… when the pedal never answers, it refuses as busy', none.isError && none.text === CONTRACT.errors.busy, JSON.stringify(none.text || none.data));
      await js('__demo.hooks.dropStateReads = false');
      await js(`selectPreset(${home}).then(() => __demo.load(${home}))`);
      await waitFor(() => js('!state.protocol.presetLoad && !state.presetLoadTimer && state.stateMode === "idle"')); await settle();
      await js('state.presetDirty = false; clearLocalEdit(); render()'); await frame();

      // Back to `home` with the demo's own values, whatever a check before left behind.
      const goHome = async () => {
        await js('__demo.hooks.dropStateReads = false; __demo.hooks.writeDelay = 0');
        await loaded(); await settle();
        await js(`selectPreset(${home}).then(() => __demo.load(${home}))`);
        await loaded(); await settle();
        await js('state.presetDirty = false; clearLocalEdit(); render()'); await frame();
      };
      const third = [5, 6, 7].find(n => n !== home && n !== away);
      const edits = async (n) => (await txSince(n)).filter(t => /^TX (Amp|Gate|Capture volume)/.test(t));
      const answered = (n, raw) => js(`(() => { ${gateState(n, raw)} })()`);
      const requested = (n) => waitFor(() => js(`state.selectedPreset === ${n} && state.protocol.presetLoad && !state.presetLoadTimer && gattWriteQueue.length === 0 && !gattWritePumpRunning`));
      let m;

      // An edit belongs to the preset the pedal was on when the assistant asked.
      m = await mark();
      await js('__demo.hooks.dropStateReads = true');
      await js(devicePreset(away)); await requested(away);
      let waiting = mc.call('set_gate', { reduction: 30 });
      await sleep(400);
      await js(devicePreset(third)); await requested(third); await answered(third, 158);
      let res = await waiting;
      check('an edit waiting for one preset is refused when the pedal goes to a third', res.isError && /went to another preset/.test(res.text) && /Nothing was sent/.test(res.text) && (await edits(m)).length === 0 && (await js('NanoLive.gate.raw')) === 158, JSON.stringify([res.text.slice(0, 200), await edits(m)]));
      await goHome();
      // … also when it is still behind another call, outside the page.
      m = await mark();
      await js('__demo.hooks.dropStateReads = true');
      await js(devicePreset(away)); await requested(away);
      const reading = mc.call('get_current_preset');
      waiting = mc.call('set_gate', { reduction: 30 });
      await sleep(400);
      await js(devicePreset(third)); await requested(third); await answered(third, 158);
      const readThird = await reading;
      res = await waiting;
      check('… also when it was still queued behind another call', readThird.data.number === third && res.isError && /went to another preset/.test(res.text) && (await edits(m)).length === 0, JSON.stringify([readThird.data && readThird.data.number, res.text.slice(0, 200), await edits(m)]));
      await goHome();
      // The assistant's own preset change, asked for just before, is what it meant.
      m = await mark();
      const [selected, after] = await Promise.all([mc.call('select_preset', { number: away }), mc.call('set_gate', { reduction: 30 })]);
      check('select_preset and set_gate sent together: the edit goes to the selected preset', !selected.isError && !after.isError && (await js('state.selectedPreset')) === away && (await edits(m)).length === 1, JSON.stringify([selected.text.slice(0, 120), after.text.slice(0, 200), await edits(m)]));
      await js('state.presetDirty = false; clearLocalEdit()');
      await goHome();

      // set_tempo and set_cab_mic wait for the preset like the others, and stay with it.
      const tempoSent = async (n) => (await txSince(n)).filter(t => /^TX (Live tempo|Preset tempo|Tempo \d)/.test(t));
      const micSent = async (n) => (await txSince(n)).filter(t => /^TX Cab mic/.test(t));
      const dialogOpen = () => js('!!document.querySelector(".modal-bg .modal-asked")');
      m = await mark();
      await js('__demo.hooks.dropStateReads = true');
      await js(devicePreset(away)); await requested(away);
      waiting = mc.call('set_tempo', { bpm: 133 });
      await sleep(600);
      const tempoEarly = await tempoSent(m);
      await answered(away, 158);
      res = await waiting;
      check('set_tempo while a preset loads waits until it was read', tempoEarly.length === 0 && !res.isError && res.data.bpm === 133 && (await tempoSent(m)).some(t => /133 BPM/.test(t)) && (await js('state.presetTempo')) === 133, JSON.stringify([tempoEarly, res.text.slice(0, 200), await tempoSent(m)]));
      await goHome();
      m = await mark();
      await js('__demo.hooks.dropStateReads = true');
      await js(devicePreset(away)); await requested(away);
      waiting = mc.call('set_tempo', { bpm: 133 });
      await sleep(400);
      await js(devicePreset(third)); await requested(third); await answered(third, 158);
      res = await waiting;
      check('… and is refused when the pedal goes to another preset meanwhile', res.isError && /went to another preset/.test(res.text) && (await tempoSent(m)).length === 0, JSON.stringify([res.text.slice(0, 200), await tempoSent(m)]));
      await goHome();
      m = await mark();
      await js(`__demo.hooks.writeDelay = 700; void writeC304('Read device info', buildFrame([0x08, 0x03, 0x18, 0x01], 21)); 0`);
      waiting = mc.call('set_tempo', { bpm: 133 });
      await waitFor(() => js('gattWriteQueue.some(job => /^(Tempo|Live tempo)/.test(job.label))'));
      await js(devicePreset(away));
      res = await waiting;
      await js('__demo.hooks.writeDelay = 0'); await loaded(); await settle();
      check('… and does not report a tempo that was dropped with the old preset', res.isError && /Nothing was sent/.test(res.text) && !(await tempoSent(m)).some(t => /133 BPM/.test(t)), JSON.stringify([res.text.slice(0, 200), await tempoSent(m)]));
      await goHome();
      // A tempo the pedal did not take is sent again when it is asked for again, on both kinds of firmware.
      const pedalFirmware = await js('state.firmware');
      for (const [fw, refuse, frame23] of [['2.2.1', 'Preset tempo 133', false], ['2.3.0', 'Tempo 133', true], ['2.3.0', 'Tempo screen open', true]]) {
        await js(`state.firmware = '${fw}'; __demo.hooks.refuseWrite = '${refuse}'`);
        const first = await mc.call('set_tempo', { bpm: 133 });
        await js('__demo.hooks.refuseWrite = ""'); m = await mark();
        const again = await mc.call('set_tempo', { bpm: 133 });
        const sent = (await tempoSent(m)).filter(t => frame23 ? /^TX Tempo 133/.test(t) : /^TX Preset tempo 133/.test(t));
        check(fw + ': set_tempo after a failed write (' + refuse + ') says so, and the same tempo asked for again is sent', first.isError && /did not take/.test(first.text) && !again.isError && again.data.bpm === 133 && sent.length === 1 && (await js('state.presetTempo')) === 133, JSON.stringify([first.text.slice(0, 120), again.text.slice(0, 120), sent]));
        m = await mark();
        const third = await mc.call('set_tempo', { bpm: 133 });
        check('… and once the pedal has it, asking again needs no write', !third.isError && (await tempoSent(m)).length === 0, JSON.stringify([third.text.slice(0, 120), await tempoSent(m)]));
        await goHome();
      }
      await js(`state.firmware = ${JSON.stringify(pedalFirmware)}`);
      const micHome = await js('JSON.stringify([state.cabIR.mic, state.cabIR.position])');
      const otherPosition = (await js('Number(state.cabIR.position)')) === 4 ? 5 : 4;
      m = await mark();
      await js('__demo.hooks.dropStateReads = true');
      await js(devicePreset(away)); await requested(away);
      waiting = mc.call('set_cab_mic', { position: otherPosition }, 60000);
      await sleep(600);
      const askedEarly = await dialogOpen();
      await js(devicePreset(third)); await requested(third); await js('__demo.hooks.dropStateReads = false');
      await js(`selectPreset(${third}).then(() => __demo.load(${third}))`);
      const settledMic = await Promise.race([waiting, waitFor(dialogOpen).then(() => null)]);
      if (!settledMic) { await js('document.querySelector(".modal-bg .modal .row button").click()'); }
      res = await waiting;
      check('set_cab_mic while a preset loads asks nothing yet, and is refused when the pedal moves on', askedEarly === false && res.isError && /went to another preset/.test(res.text) && (await micSent(m)).length === 0, JSON.stringify([askedEarly, res.text.slice(0, 200)]));
      await goHome();
      m = await mark();
      waiting = mc.call('set_cab_mic', { position: otherPosition }, 60000);
      await waitFor(dialogOpen);
      await js(devicePreset(away)); await loaded();
      await js(devicePreset(home)); await loaded(); await settle();   // away and back while the dialog is open
      await js('document.querySelector(".modal-bg .modal .row .btn.primary").click()');
      res = await waiting;
      check('… also when it went away and came back while the dialog was open', res.isError && /changed while the dialog was open/.test(res.text) && (await micSent(m)).length === 0, JSON.stringify([micHome, res.text.slice(0, 200), await micSent(m)]));
      await goHome();

      // … or another slot was picked meanwhile, also when it holds the same cab.
      const [cabSlot, cabName] = JSON.parse(await js('JSON.stringify([__nanoAgentUI.activeIRSlot(), state.irNames.get(__nanoAgentUI.activeIRSlot())])'));
      const twinSlot = cabSlot === 5 ? 4 : 5, twinCab = await js(`state.irNames.get(${twinSlot})`);
      m = await mark();
      waiting = mc.call('set_cab_mic', { position: otherPosition }, 60000);
      await waitFor(dialogOpen);
      await js(`state.irNames.set(${twinSlot}, ${JSON.stringify(cabName)}); void __nanoAgentUI.pickCabSlot(${twinSlot}); 0`); await settle();
      await js('document.querySelector(".modal-bg .modal .row .btn.primary").click()');
      res = await waiting;
      check('… and when another slot with the same cab was picked while the dialog was open', res.isError && /changed while the dialog was open/.test(res.text) && (await micSent(m)).length === 0, JSON.stringify([cabSlot, twinSlot, cabName, res.text.slice(0, 200), await micSent(m)]));
      await js(`state.irNames.set(${twinSlot}, ${JSON.stringify(twinCab)})`);
      await goHome();
      // A mic the pedal did not take is asked for and sent again. The pedal's own state names the mic it still plays.
      const micAnswer = async (args) => {
        const call = mc.call('set_cab_mic', args, 60000);
        if (await Promise.race([call.then(() => true), waitFor(dialogOpen).then(() => false)])) return { res: await call, asked: false };
        await js('document.querySelector(".modal-bg .modal .row .btn.primary").click()');
        return { res: await call, asked: true };
      };
      const [oldMic, oldPosition] = JSON.parse(await js('JSON.stringify([state.cabIR.mic, Number(state.cabIR.position)])'));
      await js('__demo.hooks.refuseWrite = "Cab mic"');
      const micFirst = await micAnswer({ position: otherPosition });
      await js('__demo.hooks.refuseWrite = ""; __demo.hooks.dropStateReads = true'); m = await mark();
      const micAgain = micAnswer({ position: otherPosition });
      await Promise.race([micAgain, waitFor(async () => (await txSince(m)).some(t => /^TX Current preset state request/.test(t)))]);
      const bytes = (s) => [...new TextEncoder().encode(s)], full = bytes(cabName + '/' + oldMic + '/' + (oldPosition - 1)), short = bytes(cabName);
      await js(`(() => { state.stateBytes = [0x08, 1, 0x18, 0x7F, 0x48, 3, 0x60, ${cabSlot}, 0x68, ${home - 1}, 0x8A, 0x02, ${short.length + full.length + 4}, 0x12, ${short.length}, ${short}, 0x1A, ${full.length}, ${full}, 0xC5, 0x03, ...float32LE(120)]; parseBufferedCurrentState(); })()`);
      const micSecond = await micAgain;
      await js('__demo.hooks.dropStateReads = false');
      check('set_cab_mic after a failed write says so, and the same mic asked for again is sent', micFirst.res.isError && /did not take/.test(micFirst.res.text) && micSecond.asked && !micSecond.res.isError && (await micSent(m)).length === 1, JSON.stringify([micFirst.res.text.slice(0, 160), micSecond.asked, micSecond.res.text.slice(0, 160), await micSent(m)]));
      await goHome();

      // apply_tone meets a preset change halfway, at its last write and while it reads back: it says how far it got.
      m = await mark();
      await js('__demo.hooks.writeDelay = 600');
      let tone = mc.call('apply_tone', { amp: { gain: 2, bass: 3 }, gate: { reduction: 35 } });
      await waitFor(async () => (await txSince(m)).some(t => /^TX Amp gain/.test(t)));
      await js(devicePreset(away));
      res = await tone;
      await js('__demo.hooks.writeDelay = 0');
      check('apply_tone stops when the pedal changes presets halfway: only the first write was sent', (await edits(m)).length === 1 && /^TX Amp gain/.test((await edits(m))[0]) && (await js('state.selectedPreset')) === away, JSON.stringify(await edits(m)));
      check('… and says what was and was not sent', res.isError && /Sent before that: amp Gain 2\.0\. Not sent: amp Bass 3\.0; gate reduction 35 %\./.test(res.text), res.text.slice(0, 300));
      await goHome();
      m = await mark();
      await js('__demo.hooks.writeDelay = 1200; void setCaptureVolumeDb(-5)');   // a write under way, so the edit has to queue
      const last = mc.call('set_amp', { gain: 2 });
      await waitFor(() => js('gattWriteQueue.some(job => /^Amp gain/.test(job.label))'));
      await js(devicePreset(away));
      res = await last;
      check('an edit whose only write was dropped with the old preset is not reported as done', res.isError && /Nothing was sent/.test(res.text) && !(await edits(m)).some(t => /^TX Amp gain/.test(t)), JSON.stringify([res.text.slice(0, 200), await edits(m)]));
      await goHome();
      m = await mark();
      await js('__demo.hooks.dropStateReads = true');
      tone = mc.call('apply_tone', { amp: { gain: 2 } });
      await waitFor(async () => (await txSince(m)).some(t => /^TX Current preset state request/.test(t)));
      await js(devicePreset(away)); await requested(away); await answered(away, 158);
      res = await tone;
      check('apply_tone does not report success when the pedal changes presets while it reads back', res.isError && /went to another preset/.test(res.text) && /Sent before that: amp Gain 2\.0\./.test(res.text), res.text.slice(0, 300));
      await goHome();
      m = await mark();
      await js('__demo.hooks.refuseWrite = "Amp bass"');
      res = await mc.call('set_amp', { gain: 2, bass: 3 });
      await js('__demo.hooks.refuseWrite = ""');
      check('a write the link refuses is named as not sent', res.isError && /did not take amp Bass 3\.0\. Sent before that: amp Gain 2\.0\. Not sent: amp Bass 3\.0\./.test(res.text), res.text.slice(0, 300));
      await goHome();

      // Save from an assistant is for the preset it was asked on, as it was then.
      await js('state.presetDirty = true; render()');
      m = await mark();
      const saving = mc.call('save', {}, 60000);
      await waitFor('!!document.querySelector(".modal-bg .modal-asked")');
      await js(devicePreset(away)); await loaded(); await js(devicePreset(home)); await loaded(); await settle(); await js('state.presetDirty = true');
      await js('document.querySelector(".modal-bg .btn.primary").click()');
      res = await saving;
      check('save is refused when the pedal went away and came back while its dialog was open', res.isError && /nothing was saved/.test(res.text) && !(await txSince(m)).some(t => /save preset/.test(t)), JSON.stringify([res.text, (await txSince(m)).filter(t => /save/.test(t))]));
      await goHome();

      // The cab's level and filters are null until they are known, and then a level can't be checked.
      const cabTx = async (n) => (await txSince(n)).filter(t => /^TX (Amp|Cab\/IR)/.test(t));
      const cabOf = async () => (({ level_db, high_pass_hz, low_pass_hz }) => JSON.stringify([level_db, high_pass_hz, low_pass_hz]))((await mc.call('get_current_preset')).data.cab);
      await js(`Object.assign(state.cabIR, { on: true, selectedSlot: null, fromLibrary: true, levelDb: -3, highPassHz: 111, lowPassHz: 7777 }); state.currentIR = { shortName: 'Library Cab', fullName: 'Library Cab', inBank: false }; render()`);
      const unknownCab = await cabOf();
      check('get_current_preset: the level and filters of a cab straight from the library are null', unknownCab === '[null,null,null]', unknownCab);
      m = await mark();
      res = await mc.call('set_cab_tone', { level_db: -2 });
      check('set_cab_tone refuses a level it cannot check', res.isError && /not reported the cab level/.test(res.text) && (await cabTx(m)).length === 0, JSON.stringify([res.text, await cabTx(m)]));
      res = await mc.call('apply_tone', { amp: { gain: 2 }, cab_tone: { level_db: -2, high_pass_hz: 90 } });
      check('… and apply_tone refuses the whole call before anything is sent', res.isError && /not reported the cab level/.test(res.text) && (await cabTx(m)).length === 0, JSON.stringify([res.text, await cabTx(m)]));
      res = await mc.call('set_cab_tone', { high_pass_hz: 90 });
      check('… but a filter can be set, and is known then', !res.isError && JSON.stringify(res.data.cab) === '{"level_db":null,"high_pass_hz":90,"low_pass_hz":null}' && (await cabTx(m)).length === 1, JSON.stringify([res.data || res.text, await cabTx(m)]));
      await js('setCabIRLevelDb(-6)');
      res = await mc.call('set_cab_tone', { level_db: -5 });
      check('… and a level the user set is what the next step is checked against', !res.isError && res.data.cab.level_db === -5, JSON.stringify(res.data || res.text));
      await goHome();
      const otherSlot = (await js('__nanoAgentUI.activeIRSlot()')) === 2 ? 3 : 2;
      m = await mark();
      res = await mc.call('apply_tone', { amp: { gain: 2 }, cab_slot: otherSlot, cab_tone: { level_db: 1 } });
      check('apply_tone refuses a level together with another cab slot, whose level is not known yet, before anything is sent', res.isError && /Change the slot first/.test(res.text) && (await cabTx(m)).length === 0, JSON.stringify([res.text || res.data, await cabTx(m)]));
      // Switched on: the level is read before a step is checked against it.
      await js(`__ui.demo = false; __demo.hooks.cabReplies = { 1: [-20, 100, 9000], 2: [-20, 100, 9000], 3: [-20, 100, 9000], 4: [-20, 100, 9000], 5: [-20, 100, 9000] }; state.cabIR.levelDb = 0`);
      await mc.call('use_cab_slot', { on: false });
      await mc.call('use_cab_slot', { on: true });
      m = await mark();
      res = await mc.call('set_cab_tone', { level_db: 1 });
      check('a cab just switched on: the step is checked against its own level once that was read', res.isError && /smaller steps/.test(res.text) && !(await cabTx(m)).some(t => /level/.test(t)) && (await js('Math.round(state.cabIR.levelDb)')) === -20, JSON.stringify([res.text || res.data, await js('state.cabIR.levelDb')]));
      await js('__demo.hooks.cabReplies = null; __ui.demo = true');
      await goHome();
    }

    // Read tools.
    n0 = await mark();
    const cur = await mc.call('get_current_preset');
    const p = cur.data || {};
    check('get_current_preset: number, name, amp knobs 0–10 (raw / 25.5), capture, cab with mics, gate, five effects, tempo',
      !cur.isError && p.number === (await js('state.selectedPreset')) && p.name === (await js('document.querySelector(".preset-title .name").textContent'))
      && p.amp.gain === Math.round((await js('state.amp.gain')) / 25.5 * 10) / 10 && typeof p.amp.volume_db === 'number'
      && p.capture.on === true && Number.isInteger(p.capture.slot) && typeof p.capture.name === 'string'
      && p.cab.factory === true && p.cab.mics.length === 5 && typeof p.cab.level_db === 'number' && p.gate.reduction >= 0
      && p.effects.length === 5 && p.effects.map(e => e.slot).join() === 'pre1,pre2,post1,post2,post3' && p.tempo.bpm > 0, cur.text.slice(0, 400));
    const anEffect = p.effects.find(e => e.model !== 'None');
    check('… an effect lists every parameter with value, display, unit, min, max, step (or options)', anEffect && anEffect.params.length > 0 && anEffect.params.every(q => (q.options && q.options.includes(q.value)) || (typeof q.value === 'number' && 'display' in q && 'min' in q && 'max' in q && 'step' in q)), JSON.stringify(anEffect).slice(0, 300));
    const pl = (await mc.call('list_presets')).data;
    check('list_presets: 64 presets with number, name, empty; the current one; four footswitches', pl.presets.length === 64 && pl.current === p.number && pl.presets.some(x => x.empty) && Object.keys(pl.footswitches).join() === 'IA,IB,IIA,IIB', JSON.stringify(pl.footswitches));
    check('list_presets: an empty preset\'s name is null', pl.presets.filter(x => x.empty).every(x => x.name === null) && pl.presets.filter(x => !x.empty).every(x => typeof x.name === 'string'), JSON.stringify(pl.presets.slice(22, 26)));
    const lib = (await mc.call('list_library', { kind: 'capture' })).data;
    check('list_library capture: every slot and the factory and user library with type and instrument', lib.slots.length === 25 && lib.library.some(x => x.source === 'factory' && x.name === 'Plexi 1959 SLP' && x.type === 'amp_head' && x.instrument === 'guitar') && lib.library.some(x => x.source === 'user'), JSON.stringify(lib.library.slice(0, 2)));
    const bass = (await mc.call('list_library', { kind: 'capture', instrument: 'bass' })).data;
    check('list_library filters the library part (instrument=bass), slots stay complete', bass.library.length === 1 && bass.library[0].name === 'SVT CL Bass' && bass.slots.length === 25, JSON.stringify(bass.library));
    const cabs = (await mc.call('list_library', { kind: 'cab' })).data;
    check('list_library cab: slots, factory cabs and user IRs (no type/instrument)', cabs.slots.length === 5 && cabs.library.some(x => x.source === 'factory' && x.name === '412 V30' && !('type' in x)) && cabs.library.some(x => x.source === 'user'), JSON.stringify(cabs.library.slice(0, 2)));
    const fx = (await mc.call('list_effects')).data;
    check('list_effects: five slots, models with category and params, no "None"', fx.slots.length === 5 && fx.slots.every(s => s.models.length > 0 && !s.models.some(m => m.name === 'None')) && fx.slots[4].models.some(m => m.category === 'Reverb'), JSON.stringify(fx.slots.map(s => s.models.length)));
    const one = (await mc.call('list_effects', { slot: 'post2' })).data;
    check('list_effects slot=post2: that slot only', one.slots.length === 1 && one.slots[0].slot === 'post2');
    const usage = (await mc.call('get_slot_usage')).data;
    check('get_slot_usage without a scan: scanned false', usage.scanned === false && usage.capture === null);
    const lines = await assistantLines(n0);
    check('Activity: one "Assistant: …" line per call (reads too)', lines.length === 8 && lines[0] === 'Assistant: read the current preset' && lines.includes('Assistant: listed the presets'), JSON.stringify(lines));
    check('reads send nothing that changes the pedal', reads(await txSince(n0)).length === 0, JSON.stringify(await txSince(n0)));
    const wasNamed = await js('state.presetNames.get(50)');
    await js('state.presetNames.set(50, "Empty"); state.emptyPresets?.delete(50); state.presetNames.delete(51); state.emptyPresets?.delete(51); 0');
    const odd = (await mc.call('list_presets')).data.presets;
    await js(`state.presetNames.set(50, ${JSON.stringify(wasNamed)}); state.presetNames.set(51, 'Empty'); state.emptyPresets?.add(50); state.emptyPresets?.add(51); 0`);
    check('list_presets: a preset called "Empty", or without a readable name, is not empty', odd[49].empty === false && odd[49].name === 'Empty' && odd[50].empty === false && odd[50].name === 'Preset 51' && odd[51].empty === true, JSON.stringify(odd.slice(48, 53)));

    await js('state.protocol.metadataLoaded = false'); const unreadSent = await mark();
    const unreadCalls = []; for (const [tool, args] of [['list_presets', {}], ['save_as', { name: 'Asked For' }], ['rename', { name: 'Asked For' }], ['assign_footswitch', { footswitch: 'IB', preset: 9 }]]) unreadCalls.push(await mc.call(tool, args));
    await js('state.protocol.metadataLoaded = true');
    check('before the preset list was read, the tools that rely on it say so and send nothing', unreadCalls.every(r => r.isError && /preset list has not been read/.test(r.text)) && reads(await txSince(unreadSent)).length === 0, JSON.stringify(unreadCalls.map(r => [r.isError, String(r.text).slice(0, 90)])));

    // apply_tone: everything validated first, applied in order, read back; the exact packets, the UI updated.
    const post3 = fx.slots.find(s => s.slot === 'post3');
    const post3Now = await js('state.blocks.post3.model');
    const reverb = post3.models.find(m => m.category === 'Reverb' && m.params.some(q => /^mix$/i.test(q.name)) && m.name !== post3Now);
    const mixSpec = reverb.params.find(q => /^mix$/i.test(q.name));
    const mixValue = Math.round((mixSpec.min + (mixSpec.max - mixSpec.min) * 0.3) / (mixSpec.step || 1)) * (mixSpec.step || 1);
    const beforeAmp = await js('({ ...state.amp })');
    const gateWasOn = await js('state.gate.on');
    const post3WasOn = await js('state.blocks.post3.on');
    const capSlot = (await js('state.capture.selectedSlot')) === 3 ? 4 : 3;
    const levelTo = Math.min(10, Math.round(beforeAmp.level / 25.5 * 10) / 10 + 1);
    n0 = await mark();
    r = await mc.call('apply_tone', {
      capture_slot: capSlot, amp: { gain: 5, level: levelTo }, gate: { on: !gateWasOn, reduction: 40 },
      effects: [{ slot: 'post3', model: reverb.name.toUpperCase(), params: { [mixSpec.name.toLowerCase()]: mixValue }, on: true }],
    });
    let tx = reads(await txWait(n0, t => t.some(x => /^TX Post FX 3 (ON|param)/.test(x))));
    const modelId = await js('JSON.stringify(state.blocks.post3.models.find(m => m.name === ' + JSON.stringify(reverb.name) + ').id)');
    const mixNorm = await js('(() => { const b = state.blocks.post3; const q = b.params.find(x => x.name === ' + JSON.stringify(mixSpec.name) + '); return hex(float32LE(paramValueToNormalized({ ...q, value: ' + mixValue + ' }))); })()');
    const mixIndex = await js('(() => { const q = state.blocks.post3.params.find(x => x.name === ' + JSON.stringify(mixSpec.name) + '); return q.wireIndex === undefined ? q.index : q.wireIndex; })()');
    const ids = JSON.parse(modelId);
    const wantTx = [
      'TX 08C0 capture change ' + capSlot + ': 08 C0 18 04 20 ' + hexOf([capSlot - 1]) + ' 1C 00 00 00',
      'TX Amp gain = 128: ' + ampHex(0, 128),
      'TX Amp level = ' + Math.round(levelTo * 25.5) + ': ' + ampHex(1, Math.round(levelTo * 25.5)),
      'TX Gate reduction 40%: ' + hexOf([0x0B, 0xC0, 0x18, 0x0B, 0x20, ...varint(148), 0x28, 0x00, 0x1A, 0, 0, 0]),
      'TX Post FX 3 model select ' + reverb.name + ': ' + hexOf([7 + ids.length, 0xC0, 0x18, 0x04, 0x20, ...ids, 0x88, 0, 0, 0]),
      'TX Post FX 3 param ' + mixSpec.name + '=',   // checked below with its exact bytes
      'TX Gate ' + (gateWasOn ? 'OFF' : 'ON') + ': 0A C0 08 01 18 09 20 ' + (gateWasOn ? '01' : '00') + ' 1F 00 00 00',
      'TX Post FX 3 ON: 0A C0 08 01 18 08 20 00 1F 00 00 00',
    ];
    if (post3WasOn) wantTx.pop();   // already on: the switch sends nothing
    const mixTx = tx.find(t => t.startsWith(wantTx[5])) || '';
    check('apply_tone sends exactly: capture slot, amp gain and level, gate reduction, the reverb model, its Mix, then the gate and Post FX 3 switches',
      tx.length === wantTx.length && wantTx.every((w, i) => i === 5 ? true : tx.includes(w)) && mixTx.endsWith(': 0F C0 08 01 18 04 20 ' + hexOf([mixIndex]) + ' 2D ' + mixNorm + ' 63 00 00 00')
      && tx.indexOf(wantTx[4]) < tx.indexOf(mixTx) && (post3WasOn || tx.indexOf(mixTx) < tx.indexOf(wantTx[7])) && tx.indexOf(wantTx[0]) < tx.indexOf(wantTx[1]),
      JSON.stringify(tx));
    check('apply_tone returns one line per change and the preset read back', !r.isError && r.data.changes.length === 6 && r.data.changes[0] === 'capture slot ' + capSlot + ' “' + (await js('state.captureNames.get(' + capSlot + ')')) + '”' && r.data.changes[1] === 'amp Gain 5.0, Level ' + levelTo.toFixed(1) && r.data.preset.amp.gain === 5 && r.data.preset.effects[4].model === reverb.name && r.data.preset.effects[4].on === true && r.data.preset.capture.slot === capSlot, r.text.slice(0, 500));
    check('… and waited for a state read of the pedal', (await txSince(n0)).some(t => /^TX Current preset state request/.test(t)));
    const rb = await js('__agent.lastReadBack');
    check('apply_tone\'s read-back checks the effect models: not a confirmatory re-read after the slot change (skipFXModelApply off), asked after every model select', rb && rb.skipFXModelApply === false && rb.askedAfterModels === true, JSON.stringify(rb));
    check('the UI follows: Post FX 3 node shows the reverb, the Gain knob 50 %', (await js('document.querySelector(\'[data-fk="node-post3"] .model\').textContent')) === reverb.name && (await js('state.amp.gain')) === 128);
    check('Activity: "Assistant: applied a tone: …"', (await assistantLines(n0)).length === 1 && /^Assistant: applied a tone: capture slot /.test((await assistantLines(n0))[0]), JSON.stringify(await assistantLines(n0)));
    await shot('ai-03-apply-tone');

    // Single live tools, each with its exact packet and summary.
    const single = async (tool, args, label) => { const m = await mark(); const res = await mc.call(tool, args); const t = reads(await txWait(m, x => x.length > 0)); return { res, tx: t, lines: await assistantLines(m), label }; };
    let s = await single('set_amp', { bass: 3.2 });
    check('set_amp bass 3.2 → one packet, amp bass raw 82; summary "amp Bass 3.2"', s.tx.length === 1 && s.tx[0] === 'TX Amp bass = 82: ' + ampHex(2, 82) && s.res.data.summary === 'amp Bass 3.2' && s.res.data.amp.bass === 3.2 && s.lines[0] === 'Assistant: amp Bass 3.2', JSON.stringify(s));
    s = await single('set_amp', { volume_db: -3 });
    check('set_amp volume_db -3 → the capture volume packet', s.tx.length === 1 && s.tx[0] === 'TX Capture volume -3.0 dB: ' + hexOf([0x0A, 0xC0, 0x18, 0x0A, 0x20, ...varint(112), 0x28, 0x00, 0x1A, 0, 0, 0]), JSON.stringify(s.tx));
    s = await single('set_gate', { reduction: 55 });
    check('set_gate reduction 55 → one packet (55 + 108)', s.tx.length === 1 && s.tx[0] === 'TX Gate reduction 55%: ' + hexOf([0x0B, 0xC0, 0x18, 0x0B, 0x20, ...varint(163), 0x28, 0x00, 0x1A, 0, 0, 0]) && s.res.data.gate.reduction === 55, JSON.stringify(s.tx));
    // The pedal's gate knob leaves the range this editor knows: unknown for the assistant, never a percentage.
    await rxLiveParameter(0x0B, 82); await frame();
    const oddGate = (await mc.call('get_current_preset')).data.gate;
    check('get_current_preset: a gate amount outside the known range is null', oddGate.reduction === null && typeof oddGate.on === 'boolean', JSON.stringify(oddGate));
    await rxLiveParameter(0x0B, 163); await frame();
    check('… and a number again once it is known', (await mc.call('get_current_preset')).data.gate.reduction === 55);
    s = await single('set_effect_param', { slot: 'post3', param: mixSpec.name, value: mixValue + (mixSpec.max - mixSpec.min) / 10 });
    check('set_effect_param → one parameter packet for that slot and index', s.tx.length === 1 && new RegExp('^TX Post FX 3 param ' + mixSpec.name + '=.*: 0F C0 08 01 18 04 20 ' + hexOf([mixIndex]) + ' 2D ([0-9A-F]{2} ){4}63 00 00 00$').test(s.tx[0]) && s.res.data.param === mixSpec.name, JSON.stringify(s));
    s = await single('set_effect', { slot: 'post3', on: false });
    check('set_effect on=false → the Post FX 3 OFF packet', s.tx.length === 1 && s.tx[0] === 'TX Post FX 3 OFF: 0A C0 08 01 18 08 20 01 1F 00 00 00' && s.res.data.on === false, JSON.stringify(s.tx));
    s = await single('set_cab_tone', { high_pass_hz: 100 });
    const hpNorm = await js('hex(float32LE(cabIRRangeToNormalized(100, 20, 800, 1.68)))');
    check('set_cab_tone high_pass_hz 100 → the cab high-pass packet', s.tx.length === 1 && s.tx[0] === 'TX Cab/IR high pass 100 Hz: 09 C0 35 ' + hpNorm + ' 5E 00 00 00' && s.res.data.cab.high_pass_hz === 100, JSON.stringify(s.tx));
    const capTo = capSlot === 3 ? 2 : 3;
    s = await single('use_capture_slot', { slot: capTo });
    check('use_capture_slot → the capture slot packet; result names the capture', s.tx.length === 1 && s.tx[0] === 'TX 08C0 capture change ' + capTo + ': 08 C0 18 04 20 ' + hexOf([capTo - 1]) + ' 1C 00 00 00' && s.res.data.capture.slot === capTo, JSON.stringify(s));
    const irTo = (await js('state.cabIR.selectedSlot')) === 2 ? 3 : 2;
    s = await single('use_cab_slot', { slot: irTo });
    check('use_cab_slot → the cab slot packet', s.tx.length === 1 && s.tx[0] === 'TX Cab/IR slot select ' + irTo + ': 08 C0 18 03 20 ' + hexOf([irTo]) + ' 1C 00 00 00' && s.res.data.cab.slot === irTo, JSON.stringify(s.tx));
    n0 = await mark();
    r = await mc.call('set_tempo', { bpm: 133.5 });
    tx = await txWait(n0, t => t.some(x => /^TX Tempo /.test(x) && x.includes(f32hex(133.5))));
    check('set_tempo 133.5 → the tempo goes out (NanOS 2.3: decimals) and the field shows it', !r.isError && r.data.bpm === 133.5 && tx.some(x => /^TX Tempo /.test(x) && x.includes('2D ' + f32hex(133.5))) && (await js('state.presetTempo')) === 133.5, JSON.stringify(tx));

    // Refusals: loudness, names, schema, apply_tone all-or-nothing, unsaved edits, busy, not connected.
    n0 = await mark();
    const lvl = await js('Math.round(state.amp.level / 25.5 * 10) / 10');
    r = await mc.call('set_amp', { level: Math.min(10, lvl + 2.5) });
    check('loudness: amp Level may rise by at most 2 per call (stepRefusal)', r.isError && r.text === 'Raise Level in smaller steps (at most 2 per call) so the user can check the volume between steps.', r.text);
    r = await mc.call('set_amp', { volume_db: 3 });
    r = await mc.call('set_amp', { volume_db: 9.5 });
    check('loudness: volume_db may rise by at most 6 dB per call', r.isError && r.text === 'Raise volume_db in smaller steps (at most 6 dB per call) so the user can check the volume between steps.', r.text);
    r = await mc.call('set_amp', { volume_db: 7 });
    check('loudness: volume_db is limited to +6 dB (maxRefusal)', r.isError && r.text === 'volume_db is limited to +6 dB when an assistant sets it; the user can go higher in the editor.', r.text);
    r = await mc.call('set_cab_tone', { level_db: 6.5 });
    check('loudness: cab level_db is limited to +6 dB', r.isError && /^cab level_db (is limited to \+6 dB|in smaller steps)|^Raise cab level_db in smaller steps/.test(r.text), r.text);
    const levelModel = await js('(() => { for (const k of ["pre1","pre2"]) { const m = state.blocks[k].models.find(m => m.params && m.params.some(q => /^level$/i.test(q.name) && q.meta && q.meta.kind !== "enum")); if (m) return { slot: k, name: m.name, p: m.params.find(q => /^level$/i.test(q.name)).meta }; } return null; })()');
    if (levelModel) {
      await mc.call('set_effect', { slot: levelModel.slot, model: levelModel.name });
      const curLevel = (await mc.call('get_current_preset')).data.effects.find(e => e.slot === levelModel.slot).params.find(q => /^level$/i.test(q.name)).value;
      const share = (levelModel.p.max - levelModel.p.min) * 0.25;
      r = await mc.call('set_effect_param', { slot: levelModel.slot, param: 'level', value: Math.min(levelModel.p.max, curLevel + share + (levelModel.p.max - levelModel.p.min) * 0.05) });
      check('loudness: an effect Level may rise by at most a quarter of its range ("25 % of its range")', r.isError && /^Raise (Pre FX [12]) Level in smaller steps \(at most 25 % of its range per call\)/.test(r.text), r.text);
    }
    r = await mc.call('set_effect', { slot: 'post3', model: 'No Such Verb' });
    check('an unknown model is refused, naming the slot', r.isError && r.text === 'Post FX 3 has no effect “No Such Verb”. list_effects lists the models for post3.', r.text);
    r = await mc.call('set_effect_param', { slot: 'post3', param: 'Wobble', value: 1 });
    check('an unknown parameter is refused and the real ones are named', r.isError && /^Post FX 3 .+ has no parameter “Wobble”\. Its parameters: /.test(r.text), r.text);
    r = await mc.call('set_effect', { slot: 'post9', on: true });
    check('schema: "slot must be one of pre1, pre2, post1, post2, post3."', r.isError && r.text === 'slot must be one of pre1, pre2, post1, post2, post3.', r.text);
    r = await mc.call('set_amp', { gain: 11 });
    check('schema: a range ("gain must be between 0 and 10.")', r.isError && r.text === 'gain must be between 0 and 10.', r.text);
    r = await mc.call('set_amp', { gian: 4 });
    check('schema: an unknown key is refused', r.isError && r.text === 'gian is not an input of set_amp.', r.text);
    r = await mc.call('apply_tone', { amp: { gain: 2 }, effects: [{ slot: 'pre1', model: 'Nope' }] });
    check('apply_tone validates everything first: one bad part refuses the whole call', r.isError && /^Pre FX 1 has no effect “Nope”/.test(r.text), r.text);
    check('refusals sent nothing', reads(await txSince(n0)).filter(t => !/^TX (Amp|Capture volume|Pre FX [12] model select)/.test(t) || false).length === 0 && !(await txSince(n0)).some(t => /^TX Amp gain/.test(t)), JSON.stringify(reads(await txSince(n0))));
    check('Activity: "Assistant: refused set_amp: Raise Level in smaller steps …"', (await assistantLines(n0)).includes('Assistant: refused set_amp: Raise Level in smaller steps (at most 2 per call) so the user can check the volume between steps.'), JSON.stringify(await assistantLines(n0)));
    await waitFor('state.presetDirty');
    n0 = await mark();
    r = await mc.call('select_preset', { number: 9 });
    check('select_preset with unsaved edits is refused (errors.unsavedEdits), nothing is sent, the user sees a toast', r.isError && r.text === ERR.unsavedEdits && !(await txSince(n0)).some(t => /^TX Preset change/.test(t)) && /save or discard your edits first/.test(await toastText()), r.text + ' | ' + (await toastText()));
    await click('#renameBtn');
    await waitFor('!!document.querySelector(".modal-bg")');
    r = await mc.call('set_amp', { treble: 4 });
    check('busy: while a dialog of the user\'s own is open, live tools answer errors.busy', r.isError && r.text === ERR.busy, r.text);
    r = await mc.call('get_current_preset');
    check('… reads still work', !r.isError && r.data.number > 0);
    await key('Escape');
    await waitFor('!document.querySelector(".modal-bg")');
    // cloud_preview is a pedal action too: refused while the user's own dialog is open.
    await click('#renameBtn');
    await waitFor('!!document.querySelector(".modal-bg")');
    r = await mc.call('cloud_preview', { product_id: await js('__agent.demoCloud[1].product_id') });
    check('busy: cloud_preview is refused (errors.busy) while a dialog of the user\'s own is open', r.isError && r.text === ERR.busy, r.text);
    await key('Escape');
    await waitFor('!document.querySelector(".modal-bg")');
    await js('__ui.presetReorderBusy = true');
    r = await mc.call('set_amp', { treble: 4 });
    await js('__ui.presetReorderBusy = false');
    check('busy: also while a preset move runs', r.isError && r.text === ERR.busy, r.text);

    // The contract's refusals (tools.json → messages), word for word.
    n0 = await mark();
    r = await mc.call('apply_tone', { capture_slot: 30 });
    check('messages.captureSlotRange with the field filled in ("capture_slot must be between 1 and 25 …")', r.isError && r.text === MSG.captureSlotRange.replace('{field}', 'capture_slot').replace('{count}', '25'), r.text);
    r = await mc.call('use_cab_slot', { slot: 6 });
    check('messages.cabSlotRange ("slot must be between 1 and 5 …")', r.isError && r.text === MSG.cabSlotRange.replace('{field}', 'slot').replace('{count}', '5'), r.text);
    r = await mc.call('use_capture_slot', { slot: 2, on: false });
    check('messages.slotOrOff for use_*_slot with slot and on:false', r.isError && r.text === MSG.slotOrOff, r.text);
    r = await mc.call('set_tempo', { bpm: 245 });
    const r35 = await mc.call('set_tempo', { bpm: 35 });
    check('set_tempo outside the pedal\'s range is refused with messages.tempoRange (NanOS 2.3: 40–240), not clamped', r.isError && r.text === MSG.tempoRange.replace('{min}', '40').replace('{max}', '240') && r35.isError && r35.text === r.text, r.text + ' | ' + r35.text);
    await js('__demo.hooks.midiClock = true; __demo.reportTempo()');
    await waitFor('__nanoAgentUI.tempoLocked()');
    r = await mc.call('set_tempo', { bpm: 120 });
    await js('__demo.hooks.midiClock = false; __demo.reportTempo()');
    await waitFor('!__nanoAgentUI.tempoLocked()');
    check('set_tempo is refused while an external MIDI clock sets the tempo (the pedal would ignore it)', r.isError && /external MIDI clock/.test(r.text), r.text);
    check('… none of these sent anything', reads(await txSince(n0)).filter(t => !/^TX Tempo/.test(t)).length === 0 && !(await txSince(n0)).some(t => /^TX Tempo /.test(t) && t.includes('2D ' + f32hex(120))), JSON.stringify(reads(await txSince(n0))));

    // Loudness after a model change is measured from what the pedal will restore (the cached values), not the default.
    if (levelModel) {
      const k = levelModel.slot;
      await mc.call('set_effect', { slot: k, model: levelModel.name });
      await js('state.blocks.' + k + '.paramsLoaded = true');   // read from the pedal: setFXParam caches its values
      await mc.call('set_effect_param', { slot: k, param: 'Level', value: levelModel.p.min });
      await mc.call('set_effect', { slot: k, model: 'None' });
      n0 = await mark();
      r = await mc.call('apply_tone', { effects: [{ slot: k, model: levelModel.name, params: { Level: levelModel.p.min + (levelModel.p.max - levelModel.p.min) * 0.75 } }] });
      check('loudness: emptying a slot and choosing the same effect again cannot jump its Level (measured from the cached value the pedal restores)', r.isError && /in smaller steps \(at most 25 % of its range per call\)/.test(r.text) && reads(await txSince(n0)).length === 0, r.text);
    }

    // A model can come back with a stored output of +12 dB: an assistant choosing it or switching it on starts it at 0 dB.
    {
      await mc.call('set_effect', { slot: 'post1', model: 'Chief CE2W (ST)', on: false });
      await js("(() => { const q = state.blocks.post1.params.find(x => x.name === 'Output'); q.value = 12; return 1; })()");
      n0 = await mark();
      r = await mc.call('apply_tone', { effects: [{ slot: 'post1', on: true }] });
      let t = reads(await txSince(n0));
      const iOut = t.findIndex(x => /^TX Post FX 1 param Output=/.test(x)), iOn = t.findIndex(x => /^TX Post FX 1 ON/.test(x));
      check('loudness: switching an effect on writes a stored output above 0 dB as 0.0 dB first, with a line in the changes',
        !r.isError && r.data.changes.includes('Post FX 1 Output → 0.0 dB') && iOut >= 0 && iOn > iOut && (await js("state.blocks.post1.params.find(x => x.name === 'Output').value")) === 0,
        JSON.stringify({ changes: r.data && r.data.changes, t }));
      r = await mc.call('apply_tone', { effects: [{ slot: 'post1', model: 'Chief DC2W (ST)', params: { Output: 12 } }] });
      check('… and an output the call sets itself after a model change is stepped from 0 dB (+12 dB refused)', r.isError && /in smaller steps \(at most 25 % of its range per call\)/.test(r.text), r.text);
      await mc.call('set_effect', { slot: 'post1', on: false });
    }

    // use_*_slot on: true reads the slot after the switch's write is done.
    await mc.call('use_cab_slot', { on: false });
    r = await mc.call('use_cab_slot', { on: true });
    check('use_cab_slot on:false then on:true: the result names the slot the cab is back on', !r.isError && r.data.cab.on === true && Number.isInteger(r.data.cab.slot) && r.data.cab.slot >= 1, JSON.stringify(r.data));

    // Confirmation tools: the editor's own dialog, "Asked by Claude Code." first; packets only after the click.
    const confirmFlow = async (tool, args, { title, cancelWith = 'click' } = {}) => {
      const out = {};
      const focus0 = A.focus;
      let m = await mark();
      let pending = mc.call(tool, args, 60000);
      out.opened = await waitFor('!!document.querySelector(".modal-bg .modal-asked")');
      out.title = await modalTitle(); out.asked = await modalAsked(); out.front = A.focus > focus0;
      await shot('ai-confirm-' + tool);
      out.beforeClick = reads(await txSince(m)).length;
      if (cancelWith === 'escape') await key('Escape'); else await click(modalButton('cancel'));
      out.cancel = await pending;
      await settle();
      out.afterCancel = reads(await txSince(m));
      m = await mark();
      pending = mc.call(tool, args, 60000);
      await waitFor('!!document.querySelector(".modal-bg .modal-asked")');
      out.title2 = await modalTitle();
      await click(modalButton('ok'));
      out.ok = await pending;
      out.tx = reads(await txWait(m, x => x.length > 0, { timeout: 8000 }));
      return out;
    };
    // save
    let c = await confirmFlow('save', {});
    const pn = await js('state.selectedPreset'), pname = await js('__nanoAgentUI.presetName(state.selectedPreset)');
    check('save: "Save changes to preset N “Name”?" with "Asked by Claude Code." first; the window comes to the front', c.opened && c.title === 'Save changes to preset ' + pn + ' “' + pname + '”?' && c.asked === 'Asked by Claude Code.' && c.front, JSON.stringify(c).slice(0, 300));
    check('save: nothing is sent before the click; Cancel → errors.cancelled and nothing saved', c.beforeClick === 0 && c.cancel.isError && c.cancel.text === ERR.cancelled && c.afterCancel.length === 0, JSON.stringify(c.afterCancel));
    check('save: the Save click saves (type 3) and returns { saved, number, name }', !c.ok.isError && c.ok.data.saved === true && c.ok.data.number === pn && c.tx.some(t => /^TX save preset/.test(t) || /^TX Save preset/.test(t)), JSON.stringify(c.ok.data) + ' ' + JSON.stringify(c.tx));
    await waitFor('!state.presetDirty');
    // save_as: the Save as dialog prefilled; Escape once.
    const empty = (await mc.call('list_presets')).data.presets.find(x => x.empty && x.number > 30).number;
    c = await confirmFlow('save_as', { name: 'Agent Tone', number: empty }, { cancelWith: 'escape' });
    check('save_as: the Save as dialog, prefilled with the name and the destination, "Asked by …" first', c.title === 'Save as a new preset' && c.asked === 'Asked by Claude Code.', c.title);
    check('save_as: Escape → errors.cancelled, nothing sent', c.cancel.isError && c.cancel.text === ERR.cancelled && c.afterCancel.length === 0, JSON.stringify(c.afterCancel));
    check('save_as: the click saves into preset ' + empty + ' as "Agent Tone", says it was sent (not saved) and switches to it', !c.ok.isError && c.ok.data.sent === true && !('saved' in c.ok.data) && c.ok.data.number === empty && c.ok.data.name === 'Agent Tone' && c.tx.some(t => new RegExp('^TX save preset ' + empty + ': ').test(t)) && (await js('state.selectedPreset')) === empty, JSON.stringify(c.ok.data) + JSON.stringify(c.tx));
    // rename
    c = await confirmFlow('rename', { name: 'Agent Tone Two' });
    check('rename: the Rename dialog with the name filled in; Cancel → cancelled; Rename → type 111', c.title === 'Rename preset ' + empty && c.asked === 'Asked by Claude Code.' && c.cancel.text === ERR.cancelled && c.afterCancel.length === 0 && !c.ok.isError && c.ok.data.name === 'Agent Tone Two' && c.tx.some(t => new RegExp('^TX Rename preset ' + empty + ' to "Agent Tone Two": .*6F 00 00 00$').test(t)), JSON.stringify(c).slice(0, 400));
    // load_capture_into_slot / load_cab_into_slot
    c = await confirmFlow('load_capture_into_slot', { source: 'factory', name: 'plexi 1959 slp', slot: 9 });
    check('load_capture_into_slot: "Load “X” into capture slot N?"; Cancel sends nothing; Load sends type 80', c.title === 'Load “Plexi 1959 SLP” into capture slot 9?' && c.cancel.text === ERR.cancelled && c.afterCancel.length === 0 && !c.ok.isError && c.ok.data.loaded && c.ok.data.slot === 9 && c.tx.some(t => /^TX Load library capture "Plexi 1959 SLP" into slot 9: .*50 00 00 00$/.test(t)), JSON.stringify(c).slice(0, 500));
    c = await confirmFlow('load_cab_into_slot', { source: 'factory', name: '412 Greenback', slot: 4 });
    check('load_cab_into_slot: "Load “X” into cab slot N?"; Cancel sends nothing; Load sends the cab slot content', c.title === 'Load “412 Greenback” into cab slot 4?' && c.cancel.text === ERR.cancelled && c.afterCancel.length === 0 && !c.ok.isError && c.ok.data.slot === 4 && c.tx.some(t => /^TX Load library cab "412 Greenback" into cab slot 4: /.test(t)), JSON.stringify(c).slice(0, 500));
    // Two slots hold the same cab now (2 and 4): the reads that follow ask for the one in use, and it stays the one in use.
    await js('state.irNames.set(2, "412 Greenback"); void requestCabIRParamRefresh(); 0'); const sameCab = await js('[state.cabIR.selectedSlot, currentIRSlotIndex()]');
    check('two slots with the same cab: its level is read from the slot in use, which stays the one in use', JSON.stringify(sameCab) === '[4,4]' && (await js('__ui.logs.filter(l => /^TX Cab\\/IR param refresh slot/.test(l.text)).at(-1).text')).startsWith('TX Cab/IR param refresh slot 4:'), JSON.stringify(sameCab));
    // set_cab_mic
    const micNow = await js('state.cabIR.mic');
    const micTo = ['Ribbon 160', 'Condenser 414'].find(m => m !== micNow);
    c = await confirmFlow('set_cab_mic', { mic: micTo.toLowerCase(), position: 4 });
    check('set_cab_mic: "Change the mic of cab slot N?" with old → new; Cancel sends nothing; Change sends the mic packet (94)', /^Change the mic of (cab slot \d|the cab)/.test(c.title) && c.cancel.text === ERR.cancelled && c.afterCancel.length === 0 && !c.ok.isError && c.ok.data.mic === micTo && c.ok.data.position === 4 && c.tx.some(t => /^TX Cab mic\/position [^:]+: [0-9A-F]{2} C0 1A .* 5E 00 00 00$/.test(t)), JSON.stringify(c).slice(0, 500));
    // assign_footswitch: the mic change left unsaved edits, so after Assign the editor's own unsaved-edits question comes.
    await waitFor('state.presetDirty');
    n0 = await mark();
    let pending = mc.call('assign_footswitch', { footswitch: 'IB', preset: 12 }, 60000);
    await waitFor('!!document.querySelector(".modal-bg .modal-asked")');
    const fsTitle = await modalTitle();
    await click(modalButton('cancel'));
    r = await pending;
    check('assign_footswitch: "Assign preset N “Name” to footswitch IB?"; Cancel → cancelled, nothing sent', fsTitle === 'Assign preset 12 “' + (await js('__nanoAgentUI.presetName(12)')) + '” to footswitch IB?' && r.isError && r.text === ERR.cancelled && !(await txSince(n0)).some(t => /^TX Assign/.test(t)), fsTitle + ' ' + r.text);
    pending = mc.call('assign_footswitch', { footswitch: 'IB', preset: 12 }, 60000);
    await waitFor('!!document.querySelector(".modal-bg .modal-asked")');
    await click(modalButton('ok'));
    await waitFor('/^Save changes to /.test((document.querySelector(".modal-bg .modal h2") || {}).textContent || "") && !document.querySelector(".modal-bg .modal-asked")');
    check('… Assign, then the editor\'s own unsaved-edits question (as for the user\'s own click); nothing sent yet', /Assigning a footswitch discards edits/.test(await js('document.querySelector(".modal-bg .modal p").textContent')) && !(await txSince(n0)).some(t => /^TX Assign/.test(t)));
    await click('.modal-bg .modal .row button:nth-child(2)');   // Don't save
    r = await pending;
    tx = reads(await txWait(n0, t => t.some(x => /^TX Assign/.test(x))));
    const fsWant = await js('hex(__footswitchFrame("b1", 11))');
    check('… "Don’t save" assigns: exactly the assignment frame, result { assigned, footswitch, preset }', !r.isError && r.data.assigned && r.data.footswitch === 'IB' && r.data.preset === 12 && tx.filter(t => /^TX Assign/.test(t)).length === 1 && tx.includes('TX Assign preset 12 to footswitch IB: ' + fsWant), JSON.stringify(r.data) + JSON.stringify(tx));

    // Cortex Cloud (demo: three made-up captures).
    n0 = await mark();
    r = await mc.call('cloud_search', { query: 'glass' });
    check('cloud_search (demo): the made-up set, with the result fields; onPedal false', !r.isError && r.data.total === 1 && r.data.results[0].name === 'Glass Clean Combo' && r.data.results[0].onPedal === false && 'product_id' in r.data.results[0] && !('hash' in r.data.results[0]), r.text.slice(0, 300));
    const cloudId = r.data.results[0].product_id;
    r = await mc.call('cloud_open', { product_id: cloudId });
    check('cloud_open: the shell loads that capture page in the Cloud tab', !r.isError && A.opened.includes(cloudId), JSON.stringify(A.opened));
    r = await mc.call('cloud_open', { product_id: 'not-a-uuid' });
    check('cloud_open: a product_id that is not a UUID is refused', r.isError && /product_id is not a Cortex Cloud product id/.test(r.text), r.text);
    c = await confirmFlow('cloud_send', { product_id: cloudId });
    check('cloud_send: the existing Send dialog with "Asked by …"; Cancel sends nothing; Send uploads (type 13)', c.title === 'Send Glass Clean Combo to the pedal?' && c.asked === MSG.askedBy.replace('{client}', label) && c.cancel.text === ERR.cancelled && c.afterCancel.length === 0 && !c.ok.isError && c.ok.data.sent && c.ok.data.name === 'Glass Clean Combo' && c.tx.some(t => /^TX Capture upload "Glass Clean Combo"/.test(t)), JSON.stringify(c).slice(0, 500));
    await settle();
    check('cloud_send leaves no "Load … into a slot now?" dialog behind (the assistant loads it itself)', !(await js('!!document.querySelector(".modal-bg")')));
    c = await confirmFlow('load_capture_into_slot', { source: 'user', name: 'Glass Clean Combo', slot: 12 });
    check('… so the follow-up load_capture_into_slot is not busy and loads it', !c.ok.isError && c.ok.data.slot === 12 && c.tx.some(t => /^TX Load library capture "Glass Clean Combo" into slot 12: /.test(t)), JSON.stringify(c.ok).slice(0, 300));
    r = await mc.call('cloud_search', { query: 'glass' });
    check('cloud_search: onPedal true once the capture is in the pedal\'s library', r.data.results[0].onPedal === true, r.text.slice(0, 200));
    n0 = await mark();
    r = await mc.call('cloud_preview', { product_id: await js('__agent.demoCloud[1].product_id') });
    tx = await txWait(n0, t => t.some(x => /^TX Capture preview "Velvet Crunch Head"/.test(x)));
    check('cloud_preview: a Live Preview (type 150) of the capture; get_status reports it', !r.isError && r.data.audition.kind === 'capture' && tx.some(x => /^TX Capture preview "Velvet Crunch Head" 1\/\d+:/.test(x)) && (await mc.call('get_status')).data.audition.name === 'Velvet Crunch Head', r.text);
    n0 = await mark();
    r = await mc.call('stop_preview');
    tx = await txWait(n0, t => t.some(x => /^TX Stop capture preview/.test(x)));
    check('stop_preview: the stop (148) and a state read', !r.isError && r.data.stopped === true && tx.some(x => /^TX Stop capture preview/.test(x)), JSON.stringify(tx));
    n0 = await mark();
    r = await mc.call('preview_cab', { source: 'factory', name: '412 V30' });
    tx = await txWait(n0, t => t.some(x => /^TX Preview IR "412 V30"/.test(x)));
    check('preview_cab: the IR audition (158) of a factory cab', !r.isError && r.data.audition.name === '412 V30' && tx.some(x => /^TX Preview IR "412 V30": /.test(x)) && (await js('!!__nanoAgentUI.irAudition.active')), JSON.stringify(tx));
    n0 = await mark();
    r = await mc.call('stop_preview');
    tx = await txWait(n0, t => t.some(x => /^TX Stop IR preview/.test(x)));
    check('stop_preview ends the cab audition', !r.isError && r.data.stopped && !(await js('!!__nanoAgentUI.irAudition.active')), JSON.stringify(tx));

    // discard_edits and select_preset (clean): the preset change.
    await mc.call('set_amp', { mid: 7 });
    await waitFor('state.presetDirty');
    const here = await js('state.selectedPreset');
    n0 = await mark();
    r = await mc.call('discard_edits');
    tx = await txWait(n0, t => t.some(x => /^TX Preset change \d+:/.test(x)));
    check('discard_edits: reloads the preset (one preset change), no dialog, edits gone', !r.isError && tx.filter(x => /^TX Preset change \d+:/.test(x)).length === 1 && tx.some(x => x.startsWith('TX Preset change ' + here + ':')) && !(await js('state.presetDirty')) && !(await js('!!document.querySelector(".modal-bg")')), JSON.stringify(tx));
    n0 = await mark();
    r = await mc.call('select_preset', { number: 5 });
    tx = await txWait(n0, t => t.some(x => /^TX Preset change \d+:/.test(x)));
    check('select_preset 5 (no unsaved edits): one preset change, the list follows', !r.isError && r.data.number === 5 && tx.filter(x => /^TX Preset change \d+:/.test(x)).length === 1 && tx.some(x => x.startsWith('TX Preset change 5:')) && (await js('document.querySelector(".preset-row.active .t").textContent')) === r.data.name, JSON.stringify(tx));
    r = await mc.call('get_slot_usage', { scan: true }, 120000);
    check('get_slot_usage scan=true: scans the presets and comes back', !r.isError && r.data.scanned === true && Object.keys(r.data.capture).length > 0 && (await js('state.selectedPreset')) === 5, r.text.slice(0, 200));
    const libUsers = await js('__ui.usage.library');
    check('get_slot_usage: key "0" lists the presets that play a capture straight from the library', libUsers.length > 0 && JSON.stringify(r.data.capture['0']) === JSON.stringify(libUsers), JSON.stringify(r.data.capture['0']) + ' vs ' + JSON.stringify(libUsers));
    await mc.call('preview_cab', { source: 'factory', name: '412 V30' });
    await js('__demo.hooks.refuseStop = true');
    r = await mc.call('get_slot_usage', { scan: true }, 60000);
    await js('__demo.hooks.refuseStop = false');
    check('get_slot_usage scan=true is refused when the scan could not start (the preview did not stop)', r.isError && /scan did not start/.test(r.text), r.text);
    await mc.call('stop_preview');
    await waitFor('!__nanoAgentUI.irAudition.active');
    // save: refused with messages.nothingToSave on a clean preset, and while the editor does not know the preset.
    r = await mc.call('save');
    check('save without unsaved edits is refused with messages.nothingToSave', r.isError && r.text === MSG.nothingToSave.replace('{number}', '5'), r.text);
    await mc.call('set_amp', { mid: 6 });
    await waitFor('state.presetDirty');
    await js('__ui.presetUnknown = true');
    r = await mc.call('save');
    const rd = await mc.call('discard_edits');
    await js('__ui.presetUnknown = false');
    check('save and discard_edits are refused while the editor does not know which preset the pedal is on', r.isError && rd.isError && r.text === 'The editor doesn’t know which preset the pedal is on. Refresh (or pick a preset) to read it again.' && rd.text === r.text, r.text + ' | ' + rd.text);
    n0 = await mark();
    let pend = mc.call('save', {}, 60000);
    await waitFor('!!document.querySelector(".modal-bg .modal-asked")');
    await js('state.selectedPreset = 6');   // the pedal switched presets (a footswitch) while the dialog is open
    await click(modalButton('ok'));
    r = await pend;
    await js('state.selectedPreset = 5');
    check('save: if the pedal switched presets while the dialog was open, nothing is saved', r.isError && /switched to another preset/.test(r.text) && !(await txSince(n0)).some(t => /^TX save preset/i.test(t)), r.text);
    await mc.call('discard_edits');
    await waitFor('!state.presetDirty');

    // Phase A MCP preset & local library tools (contract v2: 7 new tools, offline allowlist, unsaved-only import, zero off-FX reads)
    {
      await mc.call('select_preset', { number: 1 });   // Princeton Clean has Analog Delay OFF in post2
      await settle();
      await js('__demo.fx.bad.length = 0; 0');

      // The pedal's own effect floats go out in exports as long as the value is untouched (2026-12-22: Analog Delay
      // Sync Note 0.5 came out as 0.538). The reply goes through the real parameter parser.
      {
        const exported = async () => (await mc.call('export_current_preset', {})).data.preset.preset.effects.post2;
        const sent = (n0) => txSince(n0).then((t) => t.filter((x) => /^TX .* param (Mix|Sync Note)=/.test(x)));
        await js(`(() => {
          const b = state.blocks.post2;
          window.__wasPost2 = { on: b.on };
          b.on = true;
          const floats = b.params.map(() => 0.5);
          floats[b.params.find((p) => p.name === 'Mix').wireIndex ?? b.params.find((p) => p.name === 'Mix').index] = 0.3333;
          state.pendingParamBlock = 'post2';
          const reply = [0, 0xC0, 0x08, 0x06, 0x22, floats.length * 4, ...floats.flatMap(float32LE), 0x8A, 0, 0, 0];
          reply[0] = reply.length - 2;
          window.handleFXParamRefreshResponse(Uint8Array.from(reply));
        })()`);
        const read = await exported();
        const f32 = Math.fround(0.3333);
        check('export keeps the pedal\u2019s exact effect floats: Analog Delay Sync Note 0.5 stays 0.5 (not 0.538)', read.model === 'Analog Delay' && read.params['Sync Note'].raw === 0.5 && read.params.Mix.raw === f32, JSON.stringify(read));
        const shown = await js(`(() => { const p = state.blocks.post2.params.find((q) => q.name === 'Sync Note'); return p.value; })()`);
        let n0 = await mark();
        await js(`(async () => { const p = state.blocks.post2.params.find((q) => q.name === 'Sync Note'); p.value = ${shown} + 1; await setFXParam('post2', p); p.value = ${shown}; await setFXParam('post2', p); })()`);
        await settle();
        const back = await exported(), writes = await sent(n0);
        check('… an edited parameter drops its float, also when turned back; the untouched one keeps it', back.params['Sync Note'].raw !== 0.5 && Math.abs(back.params['Sync Note'].raw - shown / 13) < 1e-6 && back.params.Mix.raw === f32 && writes.length === 2, JSON.stringify([back.params, writes]));
        // A change too small to show is still kept (and cached); an edit to the value already shown drops the float.
        const sub = await js(`(() => {
          const b = state.blocks.post2, p = b.params.find((q) => q.name === 'Mix'), i = p.wireIndex ?? p.index;
          b.paramsLoaded = true;
          const report = (raw) => { const d = buildFrame([0x08, 0x01, 0x18, 3, ...(i ? [0x20, i] : []), 0x2D, ...float32LE(raw)], 99); window.onC305({ target: { value: { buffer: d.buffer } } }); };
          report(128);
          const first = p.value;
          report(128.02);
          const cached = readFxParamCache()[fxParamCacheKey('post2', b)].floats[i];
          return { same: p.value === first, raw: p.pedalRaw, cached, want: 128.02 / 255 };
        })()`);
        check('a pedal report too small to show still updates the kept and the cached float', sub.same && Math.abs(sub.raw - sub.want) < 1e-6 && Math.abs(sub.cached - sub.want) < 1e-6, JSON.stringify(sub));
        const equal = await js(`(async () => {
          const p = state.blocks.post2.params.find((q) => q.name === 'Mix');
          await setFXParam('post2', p, p.value);
          return { raw: p.pedalRaw === undefined, value: p.value };
        })()`);
        check('… and an edit to the value already shown drops it', equal.raw === true, JSON.stringify(equal));
        const exact = await js(`(async () => {
          const p = state.blocks.post2.params.find((q) => q.name === 'Mix');
          p.pedalRaw = 0.501; p.pedalValue = p.value;
          await setFXParam('post2', p, null, false, true);
          return p.pedalRaw;
        })()`);
        check('… while an exact (imported) float is written and kept', exact === 0.501, JSON.stringify(exact));
        await js(`(() => { state.blocks.post2.on = window.__wasPost2.on; delete window.__wasPost2; })()`);
        await mc.call('discard_edits'); await waitFor('!state.presetDirty'); await settle();
      }

      // Loading the same preset again (discard): nothing counts as read, imported or the pedal's own until it arrives.
      {
        const again = await js(`(async () => {
          const b = state.blocks.pre1, p = state.blocks.post2.params[0];
          b.paramsLoaded = true; b.importedModel = b.model; b.importedPreset = state.selectedPreset; p.pedalRaw = 0.25; p.pedalValue = p.value;
          const pending = selectPreset(state.selectedPreset);
          const now = { loaded: b.paramsLoaded, imported: b.importedModel, at: b.importedPreset, raw: p.pedalRaw === undefined };
          await pending;
          await NanoLive.presetChange.result;
          __demo.load(state.selectedPreset); NanoLive.presetKnown();
          return now;
        })()`);
        check('selecting the loaded preset again forgets what was read, imported and kept of its effects', again.loaded === false && again.imported === '' && again.at === 0 && again.raw === true, JSON.stringify(again));
        await settle();
        const parsed = await js(`(() => {
          const b = state.blocks.post2, id = b.models.find((m) => m.name === b.model).id;
          b.paramsLoaded = true; b.paramsPreset = state.selectedPreset; b.importedModel = b.model; b.importedPreset = state.selectedPreset;
          b.params[0].pedalRaw = 0.25; b.params[0].pedalValue = b.params[0].value;
          const was = state.protocol.presetLoad;
          state.protocol.presetLoad = true; state.protocol.skipFXModelApply = false;
          applyFXModelsFromCurrentState({ 51: [{ raw: Uint8Array.from(id) }] });
          state.protocol.presetLoad = was;
          return { model: b.model, imported: b.importedModel, at: b.importedPreset, raw: b.params[0].pedalRaw, restored: b.paramsLoaded && !b.paramsFromCache };
        })()`);
        check('a state read that loads the same preset again starts its effects over', parsed.imported === '' && parsed.at === 0 && parsed.restored === false, JSON.stringify(parsed));
        await js('__demo.load(state.selectedPreset); state.presetDirty = false; render()');
        await settle();
      }

      // A preset change whose answer gets lost is not success, and does not take the next change's answer.
      {
        const here = await js('state.selectedPreset');
        const other = [5, 6, 7].filter((n) => n !== here);
        await js(`NanoLive.hooks.answerMs = 300; __demo.hooks.dropPresetAnswer = [${other[0]}]; 0`);
        const lost = await mc.call('select_preset', { number: other[0] });
        check('MCP select_preset does not report success for a change the pedal never answered', lost.isError === true && /did not confirm switching/.test(lost.text), JSON.stringify(lost.text));
        await waitFor('!NanoLive.desynced', 5000);
        await js(`__demo.hooks.refusePreset = [${other[1]}]; 0`);
        const next = await js(`(async () => { await selectPreset(${other[1]}); const c = NanoLive.presetChange; const r = await Promise.race([c.result, new Promise((x) => setTimeout(() => x('none'), 2000))]); if (c.refused) await c.why; return { r, refused: c.refused }; })()`);
        check('… and the next change gets its own answer', next.r === 'refused' && next.refused === true, JSON.stringify(next));
        // Back to back, without waiting: the second change is held until the first is retired, and gets its own refusal.
        await js(`__demo.hooks.dropPresetAnswer = [${other[0]}]; __demo.hooks.refusePreset = [${other[1]}]; NanoLive.hooks.answerMs = 600; 0`);
        await js(`selectPreset(${here}).then(() => NanoLive.presetChange.result).then(() => { __demo.load(${here}); NanoLive.presetKnown(); state.presetDirty = false; render(); })`);
        await settle();
        const m0 = await mark();
        const both = await js(`(async () => {
          const p1 = selectPreset(${other[0]}), c1 = p1.change || NanoLive.presetChange;
          const p2 = selectPreset(${other[1]}), c2 = p2.change || NanoLive.presetChange;
          const out = () => new Promise((x) => setTimeout(() => x('none'), 4000));
          const r = [await Promise.race([c1.result, out()]), await Promise.race([c2.result, out()])];
          if (c2.refused) await c2.why;
          return r;
        })()`);
        const sent = (await txSince(m0)).filter((x) => /^TX Preset change/.test(x));
        check('a lost answer does not take the next refusal: the change queued behind it is not sent', both.join() === 'unanswered,unsent' && sent.length === 1, JSON.stringify([both, sent.length]));
        await waitFor('!NanoLive.desynced', 5000);
        await js(`__demo.hooks.refusePreset = null; __demo.hooks.dropPresetAnswer = null; 0`);
        await js(`selectPreset(${here}).then(() => __demo.load(${here})).then(() => { NanoLive.presetKnown(); state.presetDirty = false; render(); })`);
        await settle();
        // The same preset again (discard): the state read names it anyway, so only the answer counts.
        await js(`__demo.hooks.dropPresetAnswer = [${here}]; 0`);
        const discarded = await mc.call('discard_edits');
        check('discard does not report success for a reload the pedal never answered', discarded.isError === true && /not discarded for sure/.test(discarded.text), JSON.stringify(discarded.text));
        await waitFor('!NanoLive.desynced', 5000);
        await js(`__demo.hooks.dropPresetAnswer = null; __demo.hooks.refusePreset = [${here}]; 0`);
        const refusedDiscard = await mc.call('discard_edits');
        check('… nor for a refused one', refusedDiscard.isError === true, JSON.stringify(refusedDiscard.text));
        await js(`NanoLive.hooks.answerMs = 3000; __demo.hooks.dropPresetAnswer = null; __demo.hooks.refusePreset = null; 0`);
        await waitFor('!NanoLive.desynced', 5000);
        await js(`selectPreset(${here}).then(() => __demo.load(${here})).then(() => { NanoLive.presetKnown(); state.presetDirty = false; render(); })`);
        await settle();
      }

      // Unsaved edits show up (a state read's field 41) while a second change waits for the first one's refusal.
      {
        const here = await js('state.selectedPreset');
        const [a, b] = [5, 6, 7].filter((n) => n !== here);
        const m0 = await mark();
        await js(`__demo.hooks.refusePreset = [${a}]; __demo.hooks.stateDelay = 600; 0`);
        const r = await js(`(async () => {
          const p1 = selectPreset(${a}), c1 = p1.change || NanoLive.presetChange;
          const p2 = selectPreset(${b}), c2 = p2.change || NanoLive.presetChange;
          await c1.result;
          const early = NanoLive.presetChange !== c1;   // sent before the refusal was verified
          state.presetDirty = true; NanoLive.noteStateRead({ tempo: false });   // field 41 = 1
          const out = () => new Promise((x) => setTimeout(() => x('none'), 8000));
          const second = await Promise.race([c2.result, out()]);
          await c1.why;
          return { early, second };
        })()`);
        const sent = (await txSince(m0)).filter((x) => /^TX Preset change/.test(x));
        check('a change queued behind a refusal waits for its verification and is dropped when field 41 says unsaved', r.early === false && r.second === 'unsent' && sent.length === 1, JSON.stringify([r, sent.length]));
        await js(`__demo.hooks.refusePreset = null; __demo.hooks.stateDelay = 0; state.presetDirty = false; 0`);
        await settle();
        await js(`selectPreset(${here}).then(() => NanoLive.presetChange.result).then(() => { __demo.load(${here}); NanoLive.presetKnown(); state.presetDirty = false; render(); })`);
        await settle();
      }

      // A write queue that is stuck: the answer's time starts when the change goes out on the link, not when it is asked for.
      {
        const here = await js('state.selectedPreset');
        const [a, b] = [5, 6, 7].filter((n) => n !== here);
        const stalled = await js(`(async () => {
          NanoLive.hooks.answerMs = 300;
          __demo.hooks.writeDelay = 900;
          const blocker = writeC304('Probe', buildFrame([0x18, 0x01], 17));   // in flight for 900 ms
          const p = selectPreset(${a}), c = p.change || NanoLive.presetChange;
          const early = await Promise.race([c.result, new Promise((x) => setTimeout(() => x('waiting'), 600))]);
          __demo.hooks.writeDelay = 0;
          const end = await c.result;
          await blocker;
          return { early, end };
        })()`);
        check('the answer timer starts at transmission: a change held in a stalled write queue is not retired unsent', stalled.early === 'waiting' && stalled.end === 'taken', JSON.stringify(stalled));
        await js(`selectPreset(${here}).then(() => NanoLive.presetChange.result).then(() => { __demo.load(${here}); NanoLive.presetKnown(); state.presetDirty = false; render(); })`);
        await settle();

        // After a change that went unanswered, nothing is sent until the pedal answered a read asked for since.
        const m0 = await mark();
        const after = await js(`(async () => {
          __demo.hooks.dropPresetAnswer = [${a}];
          __demo.hooks.dropStateReads = false;
          const p = selectPreset(${a}), c = p.change || NanoLive.presetChange;
          await new Promise((x) => setTimeout(x, 100));
          __demo.hooks.dropStateReads = true;   // the read that would resynchronise gets no answer
          const first = await c.result;
          const q = selectPreset(${b}), d = q.change || NanoLive.presetChange;
          const second = await Promise.race([d.result, new Promise((x) => setTimeout(() => x('none'), 1000))]);
          return { first, second, desynced: NanoLive.desynced };
        })()`);
        const sent = (await txSince(m0)).filter((x) => /^TX Preset change/.test(x));
        check('after an unanswered change the next is rejected until resynchronised', after.first === 'unanswered' && after.second === 'unsent' && after.desynced === true && sent.length === 1, JSON.stringify([after, sent.length]));
        await js(`__demo.hooks.dropStateReads = false; __demo.hooks.dropPresetAnswer = null; NanoLive.hooks.answerMs = 3000; refreshLists(); 0`);
        const again = await waitFor('!NanoLive.desynced', 15000).then(() => true, () => false);
        const resent = await js(`(async () => { const q = selectPreset(${here}), d = q.change || NanoLive.presetChange; const r = await d.result; __demo.load(${here}); NanoLive.presetKnown(); state.presetDirty = false; render(); return r; })()`);
        check('… and sent again once it is (Refresh)', again && resent === 'taken', JSON.stringify([again, resent]));
        await settle();
      }

      // A change dropped at dispatch (unsaved edits show up while it waits in the write queue): not loaded, and the
      // editor is back on the preset at once. A write the link fails half-way may still be answered: resync first.
      {
        const here = await js('state.selectedPreset');
        const [a, b] = [5, 6, 7].filter((n) => n !== here);
        const hold = () => js(`(() => { __demo.hooks.writeDelay = 3000; window.__blocker = writeC304('Probe', buildFrame([0x18, 0x01], 17)); setTimeout(() => { __demo.hooks.writeDelay = 0; }, 300); })()`);
        const clean = async () => { await js(`__blocker`); await js('state.presetDirty = false; render()'); await settle(); };
        let m0 = await mark();   // before the queue is held: it takes a while
        await hold();
        const dropped = await js(`(async () => {
          const p = selectPreset(${a}), c = p.change;
          state.presetDirty = true; NanoLive.noteStateRead({ tempo: false });   // field 41 = 1
          const r = await c.result;
          return { r, on: state.selectedPreset };
        })()`);
        let sent = (await txSince(m0)).filter((x) => /^TX Preset change/.test(x));
        check('a change dropped at dispatch leaves the editor on the preset it was on, at once', dropped.r === 'unsent' && dropped.on === here && sent.length === 0, JSON.stringify([dropped, sent.length]));
        await clean();
        m0 = await mark();
        await hold();
        const asking = mc.call('select_preset', { number: a });
        await waitFor(`NanoLive.presetChange && NanoLive.presetChange.preset === ${a} && !NanoLive.presetChange.held`, 5000);
        await js('state.presetDirty = true; NanoLive.noteStateRead({ tempo: false })');
        const told = await asking;
        sent = (await txSince(m0)).filter((x) => /^TX Preset change/.test(x));
        check('MCP select_preset does not report a change dropped at dispatch as loaded', told.isError === true && /did not switch/.test(told.text) && sent.length === 0, JSON.stringify([told.text, sent.length]));
        await clean();

        const failed = await js(`(async () => {
          __demo.hooks.dropStateReads = true;   // keeps the read that would resynchronise unanswered
          __demo.hooks.refuseWrite = 'Preset change';
          const p = selectPreset(${a}), c = p.change;
          const first = await c.result, desynced = NanoLive.desynced;
          __demo.hooks.refuseWrite = null;
          const q = selectPreset(${b}), second = await Promise.race([q.change.result, new Promise((x) => setTimeout(() => x('none'), 1000))]);
          return { first, desynced, second };
        })()`);
        check('a write that fails half-way retires the change like a lost answer: nothing sent until resynchronised', failed.first === 'unanswered' && failed.desynced === true && failed.second === 'unsent', JSON.stringify(failed));
        await js(`__demo.hooks.dropStateReads = false; refreshLists(); 0`);
        await waitFor('!NanoLive.desynced', 15000).catch(() => {});
        await js(`selectPreset(${here}).change.result.then(() => { __demo.load(${here}); NanoLive.presetKnown(); state.presetDirty = false; render(); })`);
        await settle();
      }

      // 1. export_current_preset (with meta, raw, expression, and zero off-FX reads)
      const expRes = await mc.call('export_current_preset', { meta: { author: 'MCP Test', description: 'Clean test' } });
      const expNoRaw = await mc.call('export_current_preset', { include_raw: false, include_expression: false });
      check('MCP export_current_preset exports valid nano-preset v1.0 with zero off-FX reads and supports include_raw:false',
        !expRes.isError && expRes.data.preset && expRes.data.preset.format === 'nano-preset'
        && expRes.data.preset.formatVersion === '1.0'
        && expRes.data.preset.meta && expRes.data.preset.meta.author === 'MCP Test'
        && !('wav' in expRes.data.preset.preset.cab)
        && Array.isArray(expRes.data.unread_slots)
        && Array.isArray(expRes.data.incomplete) && expRes.data.incomplete.includes('irPhase')
        && !expNoRaw.isError && !('raw' in expNoRaw.data.preset.preset.amp.gain) && !('expression' in expNoRaw.data.preset.preset)
        && (await js('__demo.fx.bad.length')) === 0,
        JSON.stringify({ err: expRes.text && expRes.text.slice(0, 200), badFx: await js('__demo.fx.bad') }));

      // 2. save_preset_to_library (from_current: true) + never overwrites
      const save1 = await mc.call('save_preset_to_library', {
        from_current: true,
        tags: ['Clean', 'Live'],
        folder: 'Gig Rig',
        notes: 'Neck pickup',
        favorite: true,
      });
      const save2 = await mc.call('save_preset_to_library', {
        from_current: true,
        name: 'Princeton Alt',
        tags: ['Studio'],
        folder: 'Studio',
      });
      check('MCP save_preset_to_library (from_current) saves unique opaque IDs without overwriting',
        !save1.isError && save1.data.saved === true && /^p_[0-9a-f]{8}$/.test(save1.data.id)
        && !save2.isError && save2.data.saved === true && save2.data.id !== save1.data.id
        && save2.data.name === 'Princeton Alt'
        && (await js('__demo.fx.bad.length')) === 0,
        JSON.stringify({ save1: save1.data || save1.text, save2: save2.data || save2.text }));

      // 3. inspect_preset (connected -> enriched pedal_check) + invalid preset + both/neither args refusal
      const inspConn = await mc.call('inspect_preset', { library_id: save1.data.id });
      const inspBad = await mc.call('inspect_preset', { preset: { format: 'nano-preset', formatVersion: '1.0', preset: { name: 'Bad' } } });
      const inspBoth = await mc.call('inspect_preset', { preset: expRes.data.preset, library_id: save1.data.id });
      check('MCP inspect_preset validates library_id with pedal_check when connected, reports errors on invalid JSON, and refuses both args',
        !inspConn.isError && inspConn.data.ok === true && inspConn.data.pedal_check && inspConn.data.pedal_check.connected === true
        && inspConn.data.pedal_check.capture.found === true && inspConn.data.pedal_check.cab.found === true
        && !inspBad.isError && inspBad.data.ok === false && inspBad.data.errors.length > 0
        && inspBoth.isError && /not both/i.test(inspBoth.text),
        JSON.stringify({ conn: inspConn.data && inspConn.data.pedal_check, bad: inspBad.data && inspBad.data.ok, both: inspBoth.text }));

      // 4. import_preset: cancel, preset-switch-while-open, and confirmed unsaved-only apply (apply_expression default false, zero Save/cabMic/exp/off-FX packets)
      await mc.call('select_preset', { number: 2 });
      await settle();
      await js('__demo.fx.bad.length = 0; 0');
      // 4a. Cancel
      n0 = await mark();
      let impPend = mc.call('import_preset', { library_id: save1.data.id }, 60000);
      await waitFor('!!document.querySelector(\'[data-fk="agent-import-modal"]\')');
      const askedLine = await modalAsked();
      const impTitle = await js('document.querySelector(".modal h2")?.textContent || ""');
      await click(modalButton('cancel'));
      const impCancel = await impPend;
      check('MCP import_preset dialog shows Asked by + title, and Cancel sends 0 writes',
        askedLine === MSG.askedBy.replace('{client}', 'Claude Code')
        && /Apply “Princeton Clean” to preset 2 as unsaved edits\?/.test(impTitle)
        && impCancel.isError && impCancel.text === ERR.cancelled
        && (await txSince(n0)).length === 0,
        JSON.stringify({ askedLine, impTitle, impCancel: impCancel.text }));

      // 4b. Preset switch while dialog open -> refuses with 0 writes
      n0 = await mark();
      impPend = mc.call('import_preset', { library_id: save1.data.id }, 60000);
      await waitFor('!!document.querySelector(\'[data-fk="agent-import-modal"]\')');
      await js('NanoLive.loadStarts(); state.selectedPreset = 3; __demo.load(3); NanoLive.presetKnown(); 0');
      await click(modalButton('ok'));
      const impSwitched = await impPend;
      check('MCP import_preset refuses with 0 writes when pedal switches presets while dialog is open',
        impSwitched.isError && /switched to another preset/i.test(impSwitched.text)
        && !(await txSince(n0)).some((t) => !/^TX Expression assignments/.test(t)),
        impSwitched.text);

      // 4c. Confirmed apply onto preset 3 (with loudness jump & expression present in file, apply_expression omitted -> false!)
      const loudPreset = JSON.parse(JSON.stringify(expRes.data.preset));
      loudPreset.preset.amp.level = { value: 9.8, raw: 250 };
      loudPreset.preset.expression = { sweeps: { gain: { heel: { raw: 20 }, toe: { raw: 200 }, inverted: false } }, switches: {} };
      n0 = await mark();
      impPend = mc.call('import_preset', { preset: loudPreset }, 60000);
      await waitFor('!!document.querySelector(\'[data-fk="agent-import-modal"]\')');
      const hasLoudNotice = await js('!!document.querySelector(\'[data-fk="agent-import-loudness"]\')');
      await click(modalButton('ok'));
      const impOk = await impPend;
      const impTx = await txSince(n0);
      check('MCP import_preset shows loudness notice, applies unsaved live edits only (0 Save, 0 cabMic, 0 exp-save, 0 off-FX reads)',
        hasLoudNotice && !impOk.isError && impOk.data.applied === true && impOk.data.verified === true && impOk.data.unsaved === true && impOk.data.number === 3
        && (await js('state.presetDirty')) === true
        && !impTx.some((t) => /^TX (Save preset|Store preset|save preset)/i.test(t))
        && !impTx.some((t) => /Cab mic\/position/.test(t))
        && !impTx.some((t) => /Save expression assignments/.test(t))
        && (await js('__demo.fx.bad.length')) === 0,
        JSON.stringify({ hasLoudNotice, impOk: impOk.data || impOk.text, badFx: await js('__demo.fx.bad') }));
      await mc.call('discard_edits');
      await waitFor('!state.presetDirty');

      // 4d. Finding 8: preset switch DURING async library_id lookup aborts cleanly without re-pinning to the new preset!
      {
        A.onLibraryGet = async () => {
          // Simulate pedal switching from preset 3 to preset 4 while library_id IPC lookup is in flight!
          await js('NanoLive.loadStarts(); state.selectedPreset = 4; __demo.load(4); NanoLive.presetKnown(); 0');
        };
        const impMidLookup = await mc.call('import_preset', { library_id: save1.data.id }, 60000);
        A.onLibraryGet = null;
        await js('__demo.load(3); state.selectedPreset = 3; NanoLive.presetKnown(); render(); 0');
        await settle();
        check('Finding 8: preset switch during async library_id lookup aborts import_preset without opening dialog or re-pinning',
          impMidLookup.isError && /switched to another preset/i.test(impMidLookup.text)
          && !(await js('!!document.querySelector(\'[data-fk="agent-import-modal"]\')')),
          impMidLookup.text);
      }

      // 4e. Finding 9: absent read-back verification in import_preset refuses instead of falsely returning applied:true!
      {
        await js('__demo.hooks.dropStateReads = true; 0');
        impPend = mc.call('import_preset', { library_id: save1.data.id }, 60000);
        await waitFor('!!document.querySelector(\'[data-fk="agent-import-modal"]\')');
        await click(modalButton('ok'));
        const impNoRb = await impPend;
        await js('__demo.hooks.dropStateReads = false; 0');
        check('Finding 9: import_preset with absent read-back verification refuses honestly (never reports applied:true)',
          impNoRb.isError && /Could not verify|no fresh read-back/i.test(impNoRb.text),
          impNoRb.text);
        await mc.call('discard_edits');
        await waitFor('!state.presetDirty');
      }

      // 5. Offline allowlist (disconnected pedal): inspect + 4 library tools succeed; pedal-required tools refuse with errors.notConnected
      await js('__demo.stop()');
      await waitFor('!state.connected');
      const offList = await mc.call('list_library_presets', { sort: 'name' });
      const offGet = await mc.call('get_library_preset', { library_id: save1.data.id, include_raw: false });
      const offSearch = await mc.call('search_library_presets', { tag: 'live', favorite: true });
      const offInspect = await mc.call('inspect_preset', { library_id: save1.data.id });
      const offSaveInline = await mc.call('save_preset_to_library', { preset: { ...expRes.data.preset, formatVersion: '1.1' }, name: 'Offline Added', tags: ['Offline'] });
      const offSaveLive = await mc.call('save_preset_to_library', { from_current: true });
      const offExport = await mc.call('export_current_preset', {});
      const offImport = await mc.call('import_preset', { library_id: save1.data.id });
      check('offline allowlist: list/get/search/inspect/save(inline) work with pedal disconnected; export/import/save(from_current) return errors.notConnected',
        !offList.isError && offList.data.total === 2 && offList.data.library_ready === true
        && !offGet.isError && offGet.data.id === save1.data.id && !('raw' in offGet.data.preset.preset.amp.gain)
        && !offSearch.isError && offSearch.data.total === 1 && offSearch.data.presets[0].id === save1.data.id
        && !offInspect.isError && offInspect.data.ok === true && offInspect.data.pedal_check === null
        && !offSaveInline.isError && offSaveInline.data.saved === true && offSaveInline.data.name === 'Offline Added'
        && offSaveInline.data.warnings.some((w) => /^formatVersion: The file has version 1\.1 /.test(w))   // stored as 1.0, but said
        && offSaveLive.isError && offSaveLive.text === ERR.notConnected
        && offExport.isError && offExport.text === ERR.notConnected
        && offImport.isError && offImport.text === ERR.notConnected,
        JSON.stringify({
          offList: offList.isError ? offList.text : offList.data.total,
          offGet: offGet.isError ? offGet.text : offGet.data.id,
          offSearch: offSearch.isError ? offSearch.text : offSearch.data.total,
          offInspect: offInspect.isError ? offInspect.text : offInspect.data.pedal_check,
          offSaveInline: offSaveInline.isError ? offSaveInline.text : offSaveInline.data.id,
          offSaveLive: offSaveLive.text,
          offExport: offExport.text,
          offImport: offImport.text,
        }));
      await js('__demo.start()');
      await waitFor(BOOTED); await settle();
    }

    // Not connected: every pedal tool says so; get_status still answers.
    await js('__demo.stop()');
    await waitFor('!state.connected');
    r = await mc.call('set_amp', { gain: 1 });
    const st = await mc.call('get_status');
    check('not connected: tools answer errors.notConnected, get_status says connected false', r.isError && r.text === ERR.notConnected && !st.isError && st.data.connected === false && st.data.pedal === null, r.text);
    await js('__demo.start()');
    await waitFor(BOOTED); await settle();

    // The socket side: a wrong token and another contract are refused; one editor at a time.
    const hello = (msg) => new Promise((resolve) => {
      const c2 = net.createConnection(sock);
      let got = '';
      c2.on('connect', () => c2.write(JSON.stringify(msg) + '\n'));
      c2.on('data', (d) => { got += d; });
      c2.on('close', () => resolve(got.trim()));
      c2.on('error', () => resolve(got.trim()));
      setTimeout(() => c2.destroy(), 3000);
    });
    const tok = fs.readFileSync(tokenFile, 'utf8').trim();
    const bad = JSON.parse(await hello({ type: 'hello', token: 'f'.repeat(64), contract: CONTRACT.contractVersion, client: { name: 'x' } }) || '{}');
    const oldContract = JSON.parse(await hello({ type: 'hello', token: tok, contract: 1, client: { name: 'x' } }) || '{}');
    const other = JSON.parse(await hello({ type: 'hello', token: tok, contract: 99, client: { name: 'x' } }) || '{}');
    check('socket: a wrong token is refused (hello ok:false) and the connection closed', bad.type === 'hello' && bad.ok === false, JSON.stringify(bad));
    check('socket: contract v1 and another contract version are refused with messages.contractMismatch', oldContract.ok === false && oldContract.error === MSG.contractMismatch && other.ok === false && other.error === MSG.contractMismatch, JSON.stringify({ oldContract, other }));
    const { createMcpServer, ANOTHER_EDITOR } = require('../src/mcp-server');
    const second = createMcpServer({ env: A.env, onCall: async () => ({ ok: true }), retryMs: 200 });
    second.start();
    await waitFor(() => second.status().phase === 'blocked');
    check('one editor at a time: a second editor sees messages.anotherEditor and does not take over', second.status().phase === 'blocked' && second.status().error === ANOTHER_EDITOR && ANOTHER_EDITOR === MSG.anotherEditor && fs.existsSync(sock));
    check('… and leaves the serving editor\'s token alone', fs.readFileSync(tokenFile, 'utf8').trim() === tok);
    second.stop();

    // Over-long and malformed lines: the connection closes and nothing after them is acted on.
    const raw = (payload) => new Promise((resolve) => {
      const c2 = net.createConnection(sock);
      let got = '';
      c2.on('connect', () => c2.write(payload));
      c2.on('data', (d) => { got += d; });
      c2.on('close', () => resolve({ got, closed: true }));
      c2.on('error', () => resolve({ got, closed: true }));
      setTimeout(() => { c2.destroy(); resolve({ got, closed: false }); }, 3000);
    });
    const clients0 = JSON.stringify(A.shell.status().clients);
    const helloLine = JSON.stringify({ type: 'hello', token: tok, contract: CONTRACT.contractVersion, client: { name: 'intruder' } });
    const long = await raw(JSON.stringify({ type: 'hello', token: tok, contract: CONTRACT.contractVersion, client: { name: 'intruder' }, pad: 'x'.repeat(1024 * 1024 + 10) }) + '\n');
    const after = await raw('garbage\n' + helloLine + '\n');
    check('a line over 1 MiB (with a valid hello) is never acted on: no answer, the connection closes', long.got === '' && long.closed, JSON.stringify(long).slice(0, 200));
    check('a line after a malformed one (a valid hello) is never acted on: no answer, the connection closes, no new client', after.got === '' && after.closed && JSON.stringify(A.shell.status().clients) === clients0 && !A.log.some(l => /intruder/.test(l)), JSON.stringify(after) + ' ' + JSON.stringify(A.shell.status().clients));

    // An assistant that goes away while its confirmation is open: the dialog closes as cancelled, the queue moves on.
    const mc2 = mcpClient('codex-mcp-client');
    await mc2.init();
    await mc.call('set_amp', { mid: 6.5 });
    await waitFor('state.presetDirty');
    n0 = await mark();
    pend = mc2.call('save', {}, 60000);
    await waitFor('!!document.querySelector(".modal-bg .modal-asked")');
    check('the second assistant\'s dialog says "Asked by Codex." (tools.json → clients)', (await modalAsked()) === MSG.askedBy.replace('{client}', CONTRACT.clients.names['codex-mcp-client']), await modalAsked());
    mc2.close();
    await checkSoon('… when that assistant exits, its dialog closes (cancelled) and nothing is saved', async () => !(await js('!!document.querySelector(".modal-bg")')) && !(await txSince(n0)).some(t => /^TX save preset/i.test(t)));
    const t0 = Date.now();
    r = await mc.call('get_status');
    check('… and the next call from another assistant answers at once', !r.isError && Date.now() - t0 < 3000, String(Date.now() - t0) + ' ms');
    await mc.call('discard_edits');

    // AppImage / portable exe: the setup names the outer executable and a lasting copy of the helper.
    {
      const { stablePaths } = require('../src/mcp-setup');
      const ud = fs.mkdtempSync(path.join(os.tmpdir(), 'nano-ud-'));
      const sp = stablePaths({ packaged: true, execPath: '/tmp/.mount_abc/nano-cortex-editor', helper: helperPath, env: { APPIMAGE: '/home/me/Apps/nano-cortex-editor.AppImage' }, userData: ud, version: '9.8.7' });
      const plain = stablePaths({ packaged: true, execPath: '/opt/x/nano', helper: helperPath, env: {}, userData: ud, version: '9.8.7' });
      check('AppImage / portable: the setup names APPIMAGE (or PORTABLE_EXECUTABLE_FILE) and a helper copy in userData that carries the version; otherwise execPath',
        sp.exe === '/home/me/Apps/nano-cortex-editor.AppImage' && sp.helper === path.join(ud, 'mcp-helper', 'mcp', 'helper.js') && fs.existsSync(path.join(ud, 'mcp-helper', 'mcp', 'endpoint.js')) && fs.existsSync(path.join(ud, 'mcp-helper', 'mcp', 'tools.json'))
        && JSON.parse(fs.readFileSync(path.join(ud, 'mcp-helper', 'package.json'), 'utf8')).version === '9.8.7' && plain.exe === '/opt/x/nano' && plain.helper === helperPath, JSON.stringify(sp));
      fs.rmSync(ud, { recursive: true, force: true });
    }

    // Dialog deadline: an assistant's confirmation closes by itself as cancelled (here after 1.5 s; 9 minutes in use),
    // with the toast messages.dialogExpired, and nothing is written.
    {
      await js('__agent.setDialogDeadline(1500)');
      n0 = await mark();
      pend = mc.call('rename', { name: 'Late Click' }, 60000);
      await waitFor('!!document.querySelector(".modal-bg .modal-asked")');
      r = await pend;
      await checkSoon('dialog deadline: the assistant\'s dialog closes by itself, the call answers errors.cancelled, the toast says messages.dialogExpired, nothing is written',
        async () => !(await js('!!document.querySelector(".modal-bg")')) && r.isError && r.text === ERR.cancelled && (await toastText()) === CONTRACT.messages.dialogExpired && !(await txSince(n0)).some(t => /rename/i.test(t)),
        async () => r.text + ' | ' + (await toastText()));
      await js('__agent.setDialogDeadline(9 * 60 * 1000)');
    }

    // The switch off with an assistant's dialog open (Settings cannot open over a dialog, so through the page's
    // bridge, as the shell IPC gets it): the dialog closes, the call answers cancelled, nothing is saved.
    {
      r = await mc.call('set_amp', { mid: 6.5 });
      await waitFor('state.presetDirty');
      n0 = await mark();
      pend = mc.call('save', {}, 60000);
      await waitFor('!!document.querySelector(".modal-bg .modal-asked")');
      await js('nanoAgent.setEnabled(false).then(() => true)');
      r = await pend;
      await checkSoon('the switch off with an assistant\'s save dialog open: no socket, the dialog closes, the call answers errors.cancelled, nothing is saved',
        async () => !(await js('!!document.querySelector(".modal-bg")')) && r.isError && r.text === ERR.cancelled && !(await txSince(n0)).some(t => /^TX save preset/i.test(t)) && !fs.existsSync(sock) && A.on === false,
        () => r.text);
      await js('nanoAgent.setEnabled(true).then(() => true)');
      await checkSoon('… on again: listening again', async () => fs.existsSync(sock));
      await mc.call('discard_edits');
    }

    // Turning the switch off closes everything and removes the socket and the token.
    await openAiSettings();
    r = await mc.call('get_status');
    await waitFor('!document.getElementById("agentPill").hidden');
    await click('[data-fk="set-ai"]');
    await checkSoon('turning the switch off while an assistant is connected (a real click): editor.sock and the token are gone, no client, the status and the buttons are hidden, the indicator hides, the setting is stored off', async () => !fs.existsSync(sock) && !fs.existsSync(tokenFile) && !A.shell.status().clients.length && (await js('document.querySelector(\'[data-fk="ai-on"]\').hidden && document.getElementById("agentPill").hidden')) && A.on === false, () => JSON.stringify(A.shell.status()));
    r = await mc.call('get_status');
    check('… and the helper answers errors.editorNotRunning again', r.isError && /Nano Cortex Editor is not running/.test(r.text), r.text);
    await closeSettings();
    mc.close();
  }

  // ---------------------------------------------------------------- single-preset JSON export & import (nano-preset)
  {
    const { createPresetFiles, loadFormat } = require('../src/preset-files');
    const F = require('../pro/preset-format');
    const fmtDir = path.join(__dirname, '..', 'format');
    const { presetSchema, backupSchema, effects } = loadFormat(fmtDir);
    const checker = F.createChecker({ presetSchema, backupSchema, effects });
    const pdir = path.join(OUT, 'preset-io');
    fs.rmSync(pdir, { recursive: true, force: true });
    fs.mkdirSync(pdir, { recursive: true });

    let nextSavePath = null, nextOpenPath = null;
    const saveCalls = [], openCalls = [];
    const pf = createPresetFiles({
      formatDir: fmtDir,
      chooseSave: async (opts) => { saveCalls.push(opts); return nextSavePath; },
      chooseOpen: async (opts) => { openCalls.push(opts); return nextOpenPath; },
    });
    let pumping = true;
    const pump = (async () => {
      while (pumping) {
        let q = [];
        try { q = await js('typeof __pfb === "undefined" ? [] : __pfb.q.splice(0)'); } catch { /* reloading */ }
        for (const c of q) {
          const r = await pf.handle(c.op, c.arg);
          const out = r && r.bytes ? { ...r, bytes: Buffer.from(r.bytes).toString('base64') } : r;
          try { await js(`__pfb.done(${c.id}, ${JSON.stringify(out)})`); } catch { /* reloading */ }
        }
        await sleep(15);
      }
    })();
    await js(`(() => {
      window.__pfb = { n: 0, q: [], wait: {}, done(id, r) { if (r && r.bytes) r.bytes = Uint8Array.from(atob(r.bytes), c => c.charCodeAt(0)); this.wait[id](r); delete this.wait[id]; } };
      __presetIO.setBridge((op, arg) => new Promise((res) => { const id = ++__pfb.n; __pfb.wait[id] = res; __pfb.q.push({ id, op, arg }); }));
    })()`);

    const discardEdits = async () => {
      await js('__nanoAgentUI.discardNow()');
      await waitFor('!state.presetDirty && document.getElementById("discardBtn").hidden');
      await settle();
    };

    try {
      // Load preset 1 (Princeton Clean: post2 Analog Delay is OFF, cab slot 1 is 412 V30)
      await click('.preset-row[data-n="1"]');
      await checkSoon('preset-io: loaded preset 1 (Princeton Clean)', async () => (await js('state.selectedPreset')) === 1 && (await js('NanoLive.presetSettled()')));
      await settle();

      // Customise cab mic+position and switched-off post2 params
      await js(`(async () => {
        await __nanoAgentUI.ensureLibrary();
        await setCabIRMicPosition('Ribbon 160', 4);
        await setCabIRLevelDb(-1.5);
        await setCabIRHighPassHz(95);
        await setCabIRLowPassHz(7800);
        const b = state.blocks.post2;
        const mix = b.params.find(p => p.name === 'Mix');
        const fb = b.params.find(p => p.name === 'Feedback');
        if (mix) { mix.value = 33; await setFXParam('post2', mix); }
        if (fb) { fb.value = 45; await setFXParam('post2', fb); }
        state.amp.gain = 175; await setAmpKnob('gain', 175);
        render();
      })()`);
      await waitFor('!NanoLive.edits.pending() && gattWriteQueue.length === 0 && state.presetDirty && !document.getElementById("discardBtn").hidden');
      await settle();

      // 1. Export current preset via real click on #exportBtn
      const exportedFile = path.join(pdir, 'princeton-clean.nano-preset.json');
      nextSavePath = exportedFile;
      await js('__demo.fx.bad.length = 0; 0');
      await click('#exportBtn');
      await checkSoon('export preset writes sanitized .nano-preset.json via native save dialog', () => fs.existsSync(exportedFile));
      const exportedText = fs.readFileSync(exportedFile, 'utf8');
      const exportedCheck = checker.check(exportedText);
      const exportedObj = JSON.parse(exportedText);
      check('exported preset passes nano-preset schema with 0 errors and 0 warnings',
        saveCalls[0] && saveCalls[0].defaultName === 'Princeton Clean.nano-preset.json'
        && exportedCheck.ok && exportedCheck.errors.length === 0 && exportedCheck.warnings.length === 0,
        JSON.stringify({ defaultName: saveCalls[0] && saveCalls[0].defaultName, errors: exportedCheck.errors, warnings: exportedCheck.warnings }));
      check('exported preset keeps cab mic+pos (Ribbon 160 pos 4), switched-off post2 params (Mix=33, Feedback=45), references capture only, and never queries off FX',
        exportedObj.preset.cab.mic === 'Ribbon 160' && exportedObj.preset.cab.position === 4
        && exportedObj.preset.effects.post2.on === false && exportedObj.preset.effects.post2.params.Mix.value === 33 && exportedObj.preset.effects.post2.params.Feedback.value === 45
        && !('wav' in exportedObj.preset.cab) && !('cns' in exportedObj.preset.capture)
        && (await js('__demo.fx.bad.length')) === 0,
        JSON.stringify({ cab: exportedObj.preset.cab, post2: exportedObj.preset.effects.post2 }));

      // 2. Switch to preset 3 (discard edits on preset 1 first) and rename preset 3 to "Empty" (not free!)
      await discardEdits();
      await click('.preset-row[data-n="3"]');
      await checkSoon('preset-io: switched to preset 3', async () => (await js('state.selectedPreset')) === 3 && (await js('NanoLive.presetSettled()')));
      await js('state.presetNames.set(3, "Empty"); __ui.sideSig = ""; render(); 0');
      await settle();

      // 3. Import: Cancel sends nothing; modal shows opt-in checkbox for shared cab mic (unchecked by default)
      nextOpenPath = exportedFile;
      let n0 = await mark();
      await click('#importBtn');
      await waitFor('!!document.querySelector(\'[data-fk="preset-import-modal"]\')');
      const modalTxt = await js('document.querySelector(\'[data-fk="preset-import-modal"]\').textContent');
      const micOptUnchecked = await js('(() => { const c = document.querySelector(\'[data-fk="import-apply-cab-mic"]\'); return Boolean(c && c.checked === false); })()');
      check('import confirm modal shows preset name, target preset "Empty", unsaved-live-edits notice, and unchecked opt-in for shared cab mic',
        /Princeton Clean/.test(modalTxt) && /Preset 3/.test(modalTxt) && /Empty/.test(modalTxt) && /unsaved live edits/i.test(modalTxt) && /Ribbon 160, position 4/.test(modalTxt) && micOptUnchecked,
        modalTxt.slice(0, 300));
      await click('.modal-bg .modal .row button:first-child');   // Cancel
      await waitFor('!document.querySelector(".modal-bg")');
      check('import Cancel sends zero Bluetooth packets', (await txSince(n0)).length === 0, JSON.stringify(await txSince(n0)));

      // 4a. Default live-edit import (cab mic opt-in UNCHECKED): applies switched-off post2, does NOT mutate shared cab slot mic, NEVER sends Save, NEVER queries off FX
      n0 = await mark();
      await js('__demo.fx.bad.length = 0; 0');
      await click('#importBtn');
      await waitFor('!!document.querySelector(\'[data-fk="preset-import-modal"]\')');
      await click('.modal-bg .modal .row button.primary');
      await waitFor('!!document.querySelector(\'[data-fk="import-report"]\')', 10000);
      const defReportTxt = await js('document.querySelector(\'[data-fk="import-report"]\').textContent');
      await click('.modal-bg .modal .row button.primary');
      await waitFor('!document.querySelector(".modal-bg")');
      await checkSoon('default import marks preset as unsaved changes', async () => await js('!__ui.presetIOBusy && state.presetDirty && !document.getElementById("dirtyMark").hidden && !document.getElementById("discardBtn").hidden'), 10000);
      const txDef = await txSince(n0);
      const afterDef = await js(`({
        dirty: state.presetDirty,
        ampGain: state.amp.gain,
        cabName: state.currentIR.shortName,
        post2Model: state.blocks.post2.model,
        post2On: state.blocks.post2.on,
        post2Mix: state.blocks.post2.params.find(p => p.name === 'Mix')?.value,
        badReads: __demo.fx.bad.slice(),
      })`);
      check('default live-edit import applies switched-off post2 (Analog Delay Mix=33, off), skips persistent shared cab mic write (reported in summary), NEVER sends Save (type 3), and NEVER queries off FX',
        afterDef.dirty === true
        && Math.abs(afterDef.ampGain - 175) <= 1
        && afterDef.cabName === '412 V30'
        && afterDef.post2Model === 'Analog Delay' && afterDef.post2On === false && Math.abs(afterDef.post2Mix - 33) <= 1
        && afterDef.badReads.length === 0
        && !txDef.some((t) => /^TX save preset/i.test(t))
        && !txDef.some((t) => /Cab mic\/position/.test(t))
        && txDef.some((t) => /Post FX 2 model select Analog Delay/.test(t))
        && /Cab microphone.*not changed/i.test(defReportTxt),
        JSON.stringify({ afterDef, defReportTxt: defReportTxt.slice(0, 220) }));

      await discardEdits();

      // 4b. Opt-in shared cab mic import (checkbox CHECKED): confirms slot 1 then applies Ribbon 160 pos 4
      n0 = await mark();
      await js('__demo.fx.bad.length = 0; 0');
      await click('#importBtn');
      await waitFor('!!document.querySelector(\'[data-fk="import-apply-cab-mic"]\')');
      await click('[data-fk="import-apply-cab-mic"]');
      await click('.modal-bg .modal .row button.primary');
      await checkSoon('opt-in cab mic import finishes and marks preset unsaved', async () => await js('!__ui.presetIOBusy && state.presetDirty && !document.getElementById("dirtyMark").hidden'), 10000);
      if (await js('!!document.querySelector(".modal-bg")')) {
        await click('.modal-bg .modal .row button.primary');
        await waitFor('!document.querySelector(".modal-bg")');
      }
      const txOpt = await txSince(n0);
      const afterOpt = await js('({ cabName: state.currentIR.shortName, cabMic: state.cabIR.mic, cabPos: Number(state.cabIR.position), badReads: __demo.fx.bad.slice() })');
      check('opt-in cab mic import preserves cab mic+pos (412 V30 / Ribbon 160 pos 4) after confirming slot select, zero off-FX reads',
        afterOpt.cabName === '412 V30' && afterOpt.cabMic === 'Ribbon 160' && afterOpt.cabPos === 4
        && afterOpt.badReads.length === 0
        && txOpt.some((t) => /Cab mic\/position Ribbon 160 pos 4/.test(t)),
        JSON.stringify(afterOpt));

      await discardEdits();

      // 4c. Failed cab-slot select even with opt-in checked: ZERO cab mic writes sent!
      n0 = await mark();
      await js('__demo.hooks.refuseWrite = "Cab/IR slot select"; 0');
      await click('#importBtn');
      await waitFor('!!document.querySelector(\'[data-fk="import-apply-cab-mic"]\')');
      await click('[data-fk="import-apply-cab-mic"]');
      await click('.modal-bg .modal .row button.primary');
      await waitFor('!!document.querySelector(\'[data-fk="import-report"]\')', 10000);
      const failCabReport = await js('document.querySelector(\'[data-fk="import-report"]\').textContent');
      await click('.modal-bg .modal .row button.primary');
      await waitFor('!document.querySelector(".modal-bg")');
      await js('__demo.hooks.refuseWrite = ""; 0');
      const txFailCab = await txSince(n0);
      check('failed cab-slot select sends ZERO cab mic writes even when opt-in checked and reports failure/skip',
        !txFailCab.some((t) => /Cab mic\/position/.test(t))
        && /selecting cab slot 1 failed/i.test(failCabReport),
        JSON.stringify({ failCabReport: failCabReport.slice(0, 260) }));

      await discardEdits();

      // 4d. Missing/partial read-back replies (expression + cab + FX) are reported explicitly as unverified
      await js('__demo.hooks.dropExpReply = true; __demo.hooks.dropCabReply = true; __demo.hooks.dropFxReply = true; 0');
      await click('#importBtn');
      await waitFor('!!document.querySelector(\'[data-fk="preset-import-modal"]\')');
      await click('.modal-bg .modal .row button.primary');
      await waitFor('!!document.querySelector(\'[data-fk="import-report"]\')', 12000);
      const partialTxt = await js('document.querySelector(\'[data-fk="import-report"]\').textContent');
      await click('.modal-bg .modal .row button.primary');
      await waitFor('!document.querySelector(".modal-bg")');
      await js('__demo.hooks.dropExpReply = false; __demo.hooks.dropCabReply = false; __demo.hooks.dropFxReply = false; 0');
      check('missing expression, cab, and ON-FX read-back replies are explicitly reported under Differed on read-back',
        /Expression assignments could not be verified/i.test(partialTxt)
        && /Cab level and filters could not be verified/i.test(partialTxt)
        && /no fresh reply/i.test(partialTxt),
        partialTxt.slice(0, 350));

      await discardEdits();

      // 4e. Concurrent import rejection: second back-to-back call is rejected synchronously as busy
      {
        const beforeOpens = openCalls.length;
        nextOpenPath = exportedFile;
        const concRes = await js(`(async () => {
          const p1 = __presetIO.importPreset();
          const p2 = __presetIO.importPreset();
          const r2 = await p2;
          return { r2, busy: __ui.presetIOBusy };
        })()`);
        await waitFor('!!document.querySelector(\'[data-fk="preset-import-modal"]\')');
        await click('.modal-bg .modal .row button:first-child');   // Cancel first import
        await waitFor('!document.querySelector(".modal-bg") && !__ui.presetIOBusy');
        check('concurrent second import call is rejected synchronously with busy=true and opens only one dialog',
          concRes.r2 && !concRes.r2.ok && concRes.r2.busy === true && openCalls.length === beforeOpens + 1,
          JSON.stringify({ concRes, opens: openCalls.length - beforeOpens }));
      }

      // 5. Invalid JSON and wrong formatVersion rejected with clear modal and 0 TX
      const badJsonFile = path.join(pdir, 'broken.json');
      fs.writeFileSync(badJsonFile, '{ broken json');
      nextOpenPath = badJsonFile;
      n0 = await mark();
      await click('#importBtn');
      await waitFor('!!document.querySelector(\'[data-fk="import-errors"]\')');
      check('invalid JSON shows clear error modal and sends nothing',
        /not valid JSON/i.test(await js('document.querySelector(\'[data-fk="import-errors"]\').textContent')) && (await txSince(n0)).length === 0);
      await click('.modal-bg .modal .row button.primary');
      await waitFor('!document.querySelector(".modal-bg")');

      const badVerFile = path.join(pdir, 'wrong-ver.nano-preset.json');
      fs.writeFileSync(badVerFile, exportedText.replace(F.VERSION, '2.0'));
      nextOpenPath = badVerFile;
      n0 = await mark();
      await click('#importBtn');
      await waitFor('!!document.querySelector(\'[data-fk="import-errors"]\')');
      check('wrong schema version shows clear error modal and sends nothing',
        /reads version/i.test(await js('document.querySelector(\'[data-fk="import-errors"]\').textContent')) && (await txSince(n0)).length === 0);
      await click('.modal-bg .modal .row button.primary');
      await waitFor('!document.querySelector(".modal-bg")');

      // 6. Missing capture & missing cab warning: does not silently substitute slotHint
      const missingObj = JSON.parse(exportedText);
      missingObj.preset.name = 'Missing Refs';
      missingObj.preset.capture.name = 'Missing Boutique Amp';
      missingObj.preset.capture.hash = null;
      missingObj.preset.capture.source = 'pedal';
      missingObj.preset.capture.slotHint = 2;
      missingObj.preset.cab.name = 'Missing 212 Cab';
      missingObj.preset.cab.source = 'pedal';
      missingObj.preset.cab.mic = null;
      missingObj.preset.cab.position = null;
      missingObj.preset.cab.slotHint = 3;
      const missingFile = path.join(pdir, 'missing.nano-preset.json');
      fs.writeFileSync(missingFile, JSON.stringify(missingObj, null, 2));
      const beforeCap = await js('state.currentCapture.name');
      const beforeCab = await js('state.currentIR.shortName');
      nextOpenPath = missingFile;
      await click('#importBtn');
      await waitFor('!!document.querySelector(\'[data-fk="import-missing-capture"]\') && !!document.querySelector(\'[data-fk="import-missing-cab"]\')');
      await click('.modal-bg .modal .row button.primary');
      await waitFor('!!document.querySelector(\'[data-fk="import-report"]\')', 10000);
      const reportTxt = await js('document.querySelector(\'[data-fk="import-report"]\').textContent');
      check('missing capture & cab warn clearly, keep current capture/cab (never substitute slotHint), and report skipped items',
        /Missing Boutique Amp/.test(reportTxt) && /Missing 212 Cab/.test(reportTxt)
        && (await js('state.currentCapture.name')) === beforeCap
        && (await js('state.currentIR.shortName')) === beforeCab
        && (await js('__demo.fx.bad.length')) === 0,
        reportTxt.slice(0, 300));
      await click('.modal-bg .modal .row button.primary');
      await waitFor('!document.querySelector(".modal-bg")');
      await discardEdits();

      // 7. Preset switch mid-import stops immediately: capture log mark BEFORE switching, NO fake dirty reset!
      // Synchronize deterministically on the write/notify pipeline instead of racing a wall-clock writeDelay against
      // the demo's 30ms dirty notification timer: let Step 0 (Gate) complete, pause Step 1 (TX Amp gain) in-flight
      // until every queued preset-3 type-115 dirty notification has been delivered, then atomically switch to preset 4
      // and release the held write so zero stale notify timers remain pending.
      nextOpenPath = exportedFile;
      await js(`(() => {
        const origWrite = state.c304.writeValueWithResponse.bind(state.c304);
        const origOnC305 = window.onC305;
        let releaseGate = null;
        const gatePromise = new Promise((r) => { releaseGate = r; });
        const DIRTY_TYPES = new Set([26, 28, 31, 94, 99, 136]);
        const gate = {
          expected115: 0,
          received115: 0,
          paused: false,
          release() { if (releaseGate) { const fn = releaseGate; releaseGate = null; fn(); } },
          restore() {
            this.release();
            if (state.c304 && state.c304.writeValueWithResponse === wrappedWrite) state.c304.writeValueWithResponse = origWrite;
            if (window.onC305 === wrappedOnC305) window.onC305 = origOnC305;
            delete window.__importSwitchGate;
          },
        };
        const wrappedOnC305 = (e) => {
          const buf = e && e.target && e.target.value && e.target.value.buffer;
          if (buf && frameType(new Uint8Array(buf)) === MSG.PresetDirtyStateChanged) gate.received115++;
          return origOnC305(e);
        };
        const wrappedWrite = async (bytes) => {
          const u = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
          const t = frameType(u);
          if (DIRTY_TYPES.has(t)) gate.expected115++;
          const label = (window.__ui.logs.at(-1) || { text: '' }).text;
          const res = await origWrite(bytes);
          if (!gate.paused && label.startsWith('TX Amp gain')) {
            gate.paused = true;
            await gatePromise;
          }
          return res;
        };
        window.onC305 = wrappedOnC305;
        state.c304.writeValueWithResponse = wrappedWrite;
        window.__importSwitchGate = gate;
        return 0;
      })()`);
      let switchMark, abortTxt, leakedTx, p4State;
      try {
        await click('#importBtn');
        await waitFor('!!document.querySelector(\'[data-fk="preset-import-modal"]\')');
        await click('.modal-bg .modal .row button.primary');
        await waitFor('window.__importSwitchGate && __importSwitchGate.paused && __importSwitchGate.expected115 > 0 && __importSwitchGate.received115 >= __importSwitchGate.expected115 && __ui.presetIOBusy && state.presetDirty', 10000);
        // Capture log sequence, trigger preset switch, and release the held write atomically (never call settle() mid-import!).
        switchMark = await js('(() => { const m = __ui.logSeq; NanoLive.loadStarts(); state.selectedPreset = 4; __demo.load(4); NanoLive.presetKnown(); window.__importSwitchGate.release(); return m; })()');
        await waitFor('!!document.querySelector(\'[data-fk="import-aborted"]\')', 10000);
        await sleep(200);
        abortTxt = await js('document.querySelector(\'[data-fk="import-aborted"]\').textContent');
        leakedTx = (await txSince(switchMark)).filter((t) => !/^TX (Expression assignments request|Current preset state request)/.test(t));
        p4State = await js('({ preset: state.selectedPreset, dirty: state.presetDirty, pre1: state.blocks.pre1.model, pre2: state.blocks.pre2.model, post1: state.blocks.post1.model, post2: state.blocks.post2.model })');
      } finally {
        await js('window.__importSwitchGate && window.__importSwitchGate.restore(); 0');
      }
      check('preset switch mid-import stops immediately: preset 4 stays clean (without fake reset) with its own FX intact and zero leaked edit writes',
        /switched to another preset mid-import/i.test(abortTxt) && /Nothing was saved/i.test(abortTxt)
        && !/\b0 settings sent before stopping/i.test(abortTxt)
        && p4State.preset === 4 && p4State.dirty === false
        && p4State.pre1 === 'OD250' && p4State.pre2 === 'Utility Gate' && p4State.post1 === 'Parametric 3' && p4State.post2 === 'None'
        && leakedTx.length === 0,
        JSON.stringify({ abortTxt, p4State, leakedTx }));
      await click('.modal-bg .modal .row button.primary');
      await waitFor('!document.querySelector(".modal-bg")');
      await js('__demo.hooks.writeDelay = 0; __demo.load(2); state.selectedPreset = 2; NanoLive.presetKnown(); render(); 0');
      await settle();

      // 7b. Honest abort message AFTER an opt-in persistent shared cab mic write already went out!
      {
        nextOpenPath = exportedFile;
        await js('__demo.hooks.writeDelay = 80; 0');
        const beforeMicAbort = await mark();
        await click('#importBtn');
        await waitFor('!!document.querySelector(\'[data-fk="import-apply-cab-mic"]\')');
        await click('[data-fk="import-apply-cab-mic"]');
        await click('.modal-bg .modal .row button.primary');
        await waitFor(`__ui.logs.some(e => e.seq > ${beforeMicAbort} && e.text.startsWith('TX Cab mic/position'))`, 10000);
        await js('NanoLive.loadStarts(); state.selectedPreset = 4; __demo.load(4); NanoLive.presetKnown(); 0');
        await waitFor('!!document.querySelector(\'[data-fk="import-aborted"]\')', 10000);
        const micAbortTxt = await js('document.querySelector(\'[data-fk="import-aborted"]\').textContent');
        await click('.modal-bg .modal .row button.primary');
        await waitFor('!document.querySelector(".modal-bg")');
        await js('__demo.hooks.writeDelay = 0; __demo.load(3); state.selectedPreset = 3; NanoLive.presetKnown(); render(); 0');
        await settle();
        check('abort after persistent shared cab mic write does NOT falsely say "Nothing was saved" and reports the persistent change',
          !/Nothing was saved/i.test(micAbortTxt)
          && /preset itself was not saved/i.test(micAbortTxt)
          && /persistent cab-slot change went out before stopping/i.test(micAbortTxt)
          && /shared cab slot 1/i.test(micAbortTxt),
          micAbortTxt);
      }

      // 8. Single-packet 0xC1 state reply compatibility during post-import read-back (503B [0xF7, 0xC1])
      {
        await waitFor('fxReads.owed === 0 && state.stateMode === "idle"');
        const c1Res = await js(`(async () => {
          const enc = (s) => Array.from(new TextEncoder().encode(s));
          const varint = (v) => { const o = []; do { let b = v & 0x7f; v >>>= 7; if (v) b |= 0x80; o.push(b); } while (v); return o; };
          const len = (f, b) => [...varint((f << 3) | 2), ...varint(b.length), ...b];
          const num = (f, v) => [...varint(f << 3), ...varint(v)];
          // Build a 503B single-packet 0xC1 state reply for preset 3 (index 2), dirty=1, matching preset 3's off FX (pre1..post2 off, post3 on), gain=175
          const body = [
            ...num(3, 175), ...num(4, 150), ...num(5, 140), ...num(6, 130), ...num(7, 150),
            ...num(9, 1), ...num(11, 4), ...num(12, 1), ...num(13, 2),
            ...len(24, enc('2.3.0')), ...len(31, [1, 1, 1, 1, 0]), ...num(41, 1),
          ];
          const targetLen = 503;
          let pad = targetLen - body.length - 4 - 4;
          if (pad < 128) pad++;
          const full = [...body, ...len(99, Array(pad).fill(0)), 2, 0, 0, 0];
          const pkt = [targetLen & 0xFF, 0xC0 | ((targetLen >> 8) & 0x3F), ...full];
          __demo.fx.bad.length = 0;
          __demo.hooks.dropStateReads = true;
          const beforeReads = NanoLive.stateReads;
          const readP = NanoLive.readCurrentState(3000);
          await waitUntil(() => state.stateMode === 'current', 1000);
          window.onC305({ target: { value: { buffer: Uint8Array.from(pkt).buffer } } });
          const ok = await readP;
          __demo.hooks.dropStateReads = false;
          await new Promise(r => setTimeout(r, 80));
          return {
            ok,
            hdr: [pkt[0], pkt[1]],
            readsGrew: NanoLive.stateReads > beforeReads,
            preset: state.selectedPreset,
            dirty: state.presetDirty,
            gain: state.amp.gain,
            post2On: state.blocks.post2.on,
            settled: fxReads.settled === fxReads.change,
            badReads: __demo.fx.bad.slice(),
          };
        })()`);
        check('single-packet 0xC1 (503B [0xF7,0xC1]) post-import state read-back parses cleanly, keeps preset dirty and post2 off, and never queries off FX',
          c1Res.ok && c1Res.hdr[0] === 0xF7 && c1Res.hdr[1] === 0xC1 && c1Res.readsGrew
          && c1Res.preset === 3 && c1Res.dirty === true && c1Res.gain === 175 && c1Res.post2On === false
          && c1Res.settled && c1Res.badReads.length === 0,
          JSON.stringify(c1Res));
        await js('__demo.load(3); state.selectedPreset = 3; NanoLive.presetKnown(); render(); 0');
      }

      // 8b. Real-parser test: same-cab slots 1 and 3 ignored select during 2500ms pendingIRSlotTarget refuses mic write,
      //     AND different-cab valid select during 2500ms pendingIRSlotTarget confirms cleanly!
      {
        const dupCabObj = JSON.parse(exportedText);
        dupCabObj.preset.name = 'Slot 3 Same Cab';
        dupCabObj.preset.cab.name = '412 V30';
        dupCabObj.preset.cab.slotHint = 3;
        dupCabObj.preset.cab.mic = 'Ribbon 160';
        dupCabObj.preset.cab.position = 4;
        const dupCabFile = path.join(pdir, 'dup-cab-slot3.nano-preset.json');
        fs.writeFileSync(dupCabFile, JSON.stringify(dupCabObj, null, 2));
        nextOpenPath = dupCabFile;

        // Sub-case A: slot 1 AND slot 3 both hold '412 V30'; pedal ignores select of 3 and replies field 12 = 1!
        await js(`(() => {
          state.irNames.set(1, '412 V30');
          state.irNames.set(3, '412 V30');
          __demo.pickIR(1);
          state.cabIR.mic = 'Dynamic 57'; state.cabIR.position = 1;
          __demo.hooks.dropStateReads = true;
          const enc = (s) => Array.from(new TextEncoder().encode(s));
          const varint = (v) => { const o = []; do { let b = v & 0x7f; v >>>= 7; if (v) b |= 0x80; o.push(b); } while (v); return o; };
          const len = (f, b) => [...varint((f << 3) | 2), ...varint(b.length), ...b];
          const num = (f, v) => [...varint(f << 3), ...varint(v)];
          window.__wireResponder = setInterval(() => {
            if (state.stateMode !== 'current') return;
            const irSub = [...num(1, 1), ...len(2, enc('412 V30')), ...len(3, enc('412 V30/Dynamic 57/0'))];
            const body = [
              ...num(3, 175), ...num(4, 150), ...num(5, 140), ...num(6, 130), ...num(7, 150),
              ...num(9, 1), ...num(11, 4), ...num(12, 1), ...num(13, state.selectedPreset - 1),
              ...len(24, enc('2.3.0')), ...len(31, [1, 1, 1, 1, 0]), ...len(33, irSub), ...num(41, 1),
            ];
            const targetLen = 503;
            let pad = targetLen - body.length - 4 - 4; if (pad < 128) pad++;
            const full = [...body, ...len(99, Array(pad).fill(0)), 2, 0, 0, 0];
            const pkt = [targetLen & 0xFF, 0xC0 | ((targetLen >> 8) & 0x3F), ...full];
            window.onC305({ target: { value: { buffer: Uint8Array.from(pkt).buffer } } });
          }, 25);
          render();
        })()`);
        n0 = await mark();
        await click('#importBtn');
        await waitFor('!!document.querySelector(\'[data-fk="import-apply-cab-mic"]\')');
        await click('[data-fk="import-apply-cab-mic"]');
        await click('.modal-bg .modal .row button.primary');
        await waitFor('!!document.querySelector(\'[data-fk="import-report"]\')', 12000);
        const ignoredSlotReport = await js('document.querySelector(\'[data-fk="import-report"]\').textContent');
        await click('.modal-bg .modal .row button.primary');
        await waitFor('!document.querySelector(".modal-bg")');
        await js('clearInterval(window.__wireResponder); __demo.hooks.dropStateReads = false; 0');
        const txIgnored = await txSince(n0);
        check('same-cab slots 1 and 3: ignored select of 3 (raw wire field 12=1 during pendingIRSlotTarget) sends ZERO cab mic writes',
          !txIgnored.some((t) => /Cab mic\/position/.test(t))
          && /cab slot 3 could not be confirmed/i.test(ignoredSlotReport),
          JSON.stringify({ micTx: txIgnored.filter((t) => /Cab mic/.test(t)), report: ignoredSlotReport.slice(0, 260) }));

        // Sub-case B: different cabs (slot 1 = '412 Greenback', slot 3 = '412 V30'); valid wire reply field 12 = 3 confirms EVEN during pendingIRSlotTarget!
        await js(`(() => {
          state.irNames.set(1, '412 Greenback');
          state.irNames.set(3, '412 V30');
          __demo.pickIR(1);
          state.cabIR.mic = 'Dynamic 57'; state.cabIR.position = 1;
          __demo.hooks.dropStateReads = true;
          const enc = (s) => Array.from(new TextEncoder().encode(s));
          const varint = (v) => { const o = []; do { let b = v & 0x7f; v >>>= 7; if (v) b |= 0x80; o.push(b); } while (v); return o; };
          const len = (f, b) => [...varint((f << 3) | 2), ...varint(b.length), ...b];
          const num = (f, v) => [...varint(f << 3), ...varint(v)];
          let micApplied = false;
          const startLogSeq = __ui.logSeq;
          window.__wireResponder = setInterval(() => {
            if (state.stateMode !== 'current') return;
            if (__ui.logs.some(e => e.seq > startLogSeq && e.text.includes('Cab mic/position Ribbon 160 pos 4'))) micApplied = true;
            const fullIr = micApplied ? '412 V30/Ribbon 160/3' : '412 V30/Dynamic 57/0';
            const irSub = [...num(1, 1), ...len(2, enc('412 V30')), ...len(3, enc(fullIr))];
            const body = [
              ...num(3, 175), ...num(4, 150), ...num(5, 140), ...num(6, 130), ...num(7, 150),
              ...num(9, 1), ...num(11, 4), ...num(12, 3), ...num(13, state.selectedPreset - 1),
              ...len(24, enc('2.3.0')), ...len(31, [1, 1, 1, 1, 0]), ...len(33, irSub), ...num(41, 1),
            ];
            const targetLen = 503;
            let pad = targetLen - body.length - 4 - 4; if (pad < 128) pad++;
            const full = [...body, ...len(99, Array(pad).fill(0)), 2, 0, 0, 0];
            const pkt = [targetLen & 0xFF, 0xC0 | ((targetLen >> 8) & 0x3F), ...full];
            window.onC305({ target: { value: { buffer: Uint8Array.from(pkt).buffer } } });
          }, 25);
          render();
        })()`);
        n0 = await mark();
        await click('#importBtn');
        await waitFor('!!document.querySelector(\'[data-fk="import-apply-cab-mic"]\')');
        await click('[data-fk="import-apply-cab-mic"]');
        await click('.modal-bg .modal .row button.primary');
        await waitFor('!__ui.presetIOBusy || !!document.querySelector(\'[data-fk="import-report"]\')', 12000);
        if (await js('!!document.querySelector(".modal-bg")')) {
          await click('.modal-bg .modal .row button.primary');
          await waitFor('!document.querySelector(".modal-bg")');
        }
        await waitFor('!__ui.presetIOBusy', 5000);
        await js('clearInterval(window.__wireResponder); __demo.hooks.dropStateReads = false; 0');
        const txValidDiffCab = await txSince(n0);
        check('different-cab slots 1 and 3: valid raw wire reply (field 12=3, 412 V30) confirms during 2500ms pendingIRSlotTarget and sends cab mic write',
          txValidDiffCab.some((t) => /Cab mic\/position Ribbon 160 pos 4/.test(t)),
          JSON.stringify(txValidDiffCab.filter((t) => /Cab/.test(t))));

        // Restore demo IR names and preset 3
        await js('state.irNames.set(1, "412 V30"); state.irNames.set(3, "212 Blue"); __demo.load(3); state.selectedPreset = 3; NanoLive.presetKnown(); render(); 0');
        await settle();
      }

      // 8c. Real-parser test routed through window.onC305 (accepted 08 06 22 prefix):
      //     (A) truncated 2-float + 4-byte trailer declaring 3 floats (12B) is REJECTED (never stamps 3 fresh);
      //     (B) valid 1-float partial reply stamps ONLY wireIndex 0 fresh and compareReadBack flags incomplete + missing Tone/Level!
      {
        const partialFxRes = await js(`(() => {
          const b = state.blocks.pre1;
          const m = b.models.find((x) => x.name === 'Green 808');
          const resetBlock = () => {
            b.model = m.name;
            b.params = structuredClone(m.params);
            b.on = true;
            b.paramsLoaded = false;
            b.paramsFromCache = false;
            b.paramsFreshAt = 0;
            b.paramsFreshByIndex = null;
          };
          // Case A: truncated reply declaring 12B (3 floats) but carrying only 8B (2 floats) + 4-byte trailer 8A 00 00 00
          resetBlock();
          state.pendingParamBlock = 'pre1';
          const twoFloats = new Uint8Array(new Float32Array([0.5, 0.4]).buffer);
          const truncFrame = Uint8Array.from([16, 0xC0, 0x08, 0x06, 0x22, 0x0C, ...twoFloats, 0x8A, 0x00, 0x00, 0x00]);
          window.onC305({ target: { value: { buffer: truncFrame.buffer } } });
          const truncOut = {
            paramsLoaded: b.paramsLoaded,
            paramsFreshAt: b.paramsFreshAt,
            freshIndices: b.paramsFreshByIndex ? Array.from(b.paramsFreshByIndex.keys()) : null,
          };

          // Case B: valid 1-float (4B before trailer) partial reply routed through window.onC305
          resetBlock();
          const readStartedAt = Date.now();
          state.pendingParamBlock = 'pre1';
          const oneFloat = new Uint8Array(new Float32Array([0.5]).buffer);
          const partialFrame = Uint8Array.from([12, 0xC0, 0x08, 0x06, 0x22, 0x04, ...oneFloat, 0x8A, 0x00, 0x00, 0x00]);
          window.onC305({ target: { value: { buffer: partialFrame.buffer } } });
          const actual = __presetIO.snapshotActualForReadBack({ readStartedAt });
          const planStub = {
            gate: { on: actual.gate.on, raw: actual.gate.raw },
            amp: { ...actual.amp },
            capture: { action: 'bypass', volumeRaw: Math.round((actual.capture.volumeDb + 20) * 255 / 40), volumeDb: actual.capture.volumeDb },
            cab: { action: 'bypass', factory: false, tone: { levelDb: 0, highPassHz: 80, lowPassHz: 9000 } },
            effects: {
              pre1: { action: 'apply', model: 'Green 808', on: true, unread: false, params: b.params.map((p) => ({ name: p.name, value: p.value, isEnum: false, spec: { min: 0, max: 10, step: 0.1 } })) },
              pre2: { action: 'skip-newer' }, post1: { action: 'skip-newer' }, post2: { action: 'skip-newer' }, post3: { action: 'skip-newer' },
            },
            tempo: { action: 'skip' },
            expression: { action: 'skip' },
          };
          const diffs = NanoPresetIO.compareReadBack({ plan: planStub, actual, appliedCapture: false, appliedCab: false });
          return {
            truncOut,
            freshIndices: b.paramsFreshByIndex ? Array.from(b.paramsFreshByIndex.keys()) : [],
            snapParamCount: actual.effects.pre1.params.length,
            totalParams: b.params.length,
            diffs,
          };
        })()`);
        check('onC305 FX param replies: truncated 2-float+trailer (declaring 3 floats) is rejected, and valid 1-float partial stamps ONLY wireIndex 0 fresh',
          partialFxRes.truncOut.paramsLoaded === false
          && partialFxRes.truncOut.paramsFreshAt === 0
          && partialFxRes.truncOut.freshIndices === null
          && JSON.stringify(partialFxRes.freshIndices) === '[0]'
          && partialFxRes.snapParamCount === 1 && partialFxRes.totalParams === 3
          && partialFxRes.diffs.some((d) => /pre1.*incomplete \(1 of 3\)/i.test(d))
          && partialFxRes.diffs.some((d) => /Tone was missing/i.test(d))
          && partialFxRes.diffs.some((d) => /Level was missing/i.test(d)),
          JSON.stringify(partialFxRes));
        await js('__demo.load(3); state.selectedPreset = 3; NanoLive.presetKnown(); render(); 0');
      }

      // 8d. Real-parser test: absent field 33 (IR) and invalid position (9) NEVER carry over prior mic or optimistic position!
      {
        const badIrRes = await js(`(() => {
          const enc = (s) => Array.from(new TextEncoder().encode(s));
          const varint = (v) => { const o = []; do { let b = v & 0x7f; v >>>= 7; if (v) b |= 0x80; o.push(b); } while (v); return o; };
          const len = (f, b) => [...varint((f << 3) | 2), ...varint(b.length), ...b];
          const num = (f, v) => [...varint(f << 3), ...varint(v)];
          const feedDump = (irSub) => {
            state.cabIR.mic = 'Dynamic 57';
            state.cabIR.position = 2;
            state.cabIR.micFromState = true;
            const beforeRawSeq = __presetIO.lastRawStateSeq();
            const readStartedAt = Date.now();
            const body = [
              ...num(3, 175), ...num(4, 150), ...num(5, 140), ...num(6, 130), ...num(7, 150),
              ...num(9, 1), ...num(11, 4), ...num(12, 1), ...num(13, state.selectedPreset - 1),
              ...len(24, enc('2.3.0')), ...len(31, [1, 1, 1, 1, 0]), ...(irSub ? len(33, irSub) : []),
            ];
            state.stateBytes = body.slice();
            window.parseBufferedCurrentState();
            return __presetIO.snapshotActualForReadBack({ readStartedAt, beforeRawSeq });
          };
          const absent = feedDump(null);
          const invalidPos = feedDump([...num(1, 1), ...len(2, enc('412 V30')), ...len(3, enc('412 V30/Ribbon 160/9'))]);
          return {
            absentCab: absent.cab,
            invalidCab: invalidPos.cab,
          };
        })()`);
        check('absent IR (no field 33) and invalid wire position (9) never carry over prior mic/position and set micVerified=false',
          badIrRes.absentCab.name === '' && badIrRes.absentCab.mic === '' && badIrRes.absentCab.position === 0 && badIrRes.absentCab.micVerified === false
          && badIrRes.invalidCab.name === '412 V30' && badIrRes.invalidCab.position === 0 && badIrRes.invalidCab.micVerified === false,
          JSON.stringify(badIrRes));
        await js('__demo.load(3); state.selectedPreset = 3; NanoLive.presetKnown(); render(); 0');
      }

      // 8e. Real UI test: failed FX model select skips dependent param writes
      {
        nextOpenPath = exportedFile;
        await js('__demo.hooks.refuseWrite = "Pre FX 1 model select"; 0');
        n0 = await mark();
        await click('#importBtn');
        await waitFor('!!document.querySelector(\'[data-fk="preset-import-modal"]\')');
        await click('.modal-bg .modal .row button.primary');
        await waitFor('!!document.querySelector(\'[data-fk="import-report"]\')', 12000);
        const failFxReport = await js('document.querySelector(\'[data-fk="import-report"]\').textContent');
        await click('.modal-bg .modal .row button.primary');
        await waitFor('!document.querySelector(".modal-bg")');
        await js('__demo.hooks.refuseWrite = ""; 0');
        const txFailFx = await txSince(n0);
        check('failed FX model select skips ALL dependent Pre FX 1 param writes and enabling, and reports skipped params in import-report',
          txFailFx.some((t) => /^TX Pre FX 1 model select/.test(t))
          && !txFailFx.some((t) => /^TX Pre FX 1 (?!model select|OFF)/.test(t))
          && /pre1: skipped .* parameter/i.test(failFxReport)
          && /pre1: did not switch on/i.test(failFxReport),
          JSON.stringify({ pre1Tx: txFailFx.filter((t) => /Pre FX 1/.test(t)), report: failFxReport.slice(0, 320) }));
        await discardEdits();
      }

      // 8f. Real UI test: preset switch during a failed FX model write NEVER rolls back preset 3 state over preset 4!
      {
        nextOpenPath = exportedFile;
        await js(`(() => {
          const orig = state.c304.writeValueWithResponse;
          window.__origWriteC304 = orig;
          window.__step8fFired = false;
          state.c304.writeValueWithResponse = async (bytes) => {
            const last = (__ui.logs.at(-1) || { text: '' }).text;
            if (!window.__step8fFired && last.startsWith('TX Pre FX 1 model select')) {
              window.__step8fFired = true;
              // Let prior preset-3 demo notify timers (30ms) finish while still on preset 3 before switching to preset 4.
              await new Promise((r) => setTimeout(r, 80));
              // Simulate preset switch to preset 4 while the Pre FX 1 model write is failing/dropped!
              NanoLive.loadStarts();
              state.selectedPreset = 4;
              __demo.load(4);
              NanoLive.presetKnown();
              throw new Error('dropped on preset switch');
            }
            return orig(bytes);
          };
        })()`);
        await click('#importBtn');
        await waitFor('!!document.querySelector(\'[data-fk="preset-import-modal"]\')');
        await click('.modal-bg .modal .row button.primary');
        await waitFor('!!document.querySelector(\'[data-fk="import-aborted"]\')', 10000);
        const p4AfterFailedModelSwitch = await js('({ fired: Boolean(window.__step8fFired), preset: state.selectedPreset, pre1Model: state.blocks.pre1.model, pre1Params: state.blocks.pre1.params.map(p => p.name), dirty: state.presetDirty })');
        await click('.modal-bg .modal .row button.primary');
        await waitFor('!document.querySelector(".modal-bg")');
        await js('if (window.__origWriteC304) { state.c304.writeValueWithResponse = window.__origWriteC304; delete window.__origWriteC304; } delete window.__step8fFired; __demo.load(3); state.selectedPreset = 3; NanoLive.presetKnown(); render(); 0');
        await settle();
        check('preset switch during a failed FX model write does NOT roll back preset 3 model/params over preset 4',
          p4AfterFailedModelSwitch.fired === true
          && p4AfterFailedModelSwitch.preset === 4
          && p4AfterFailedModelSwitch.pre1Model === 'OD250'
          && JSON.stringify(p4AfterFailedModelSwitch.pre1Params) === '["Gain","Volume"]'
          && p4AfterFailedModelSwitch.dirty === false,
          JSON.stringify(p4AfterFailedModelSwitch));
      }

      // 9. Lossy unknown export refused (unknown gate raw & unknown cab tone)
      {
        const lossyFile = path.join(pdir, 'should-not-write.nano-preset.json');
        nextSavePath = lossyFile;
        await js('NanoLive.gate.setRaw(null); 0');
        const pGate = js('__presetIO.exportPreset()');
        await waitFor('!!document.querySelector(".modal-bg")');
        await click('.modal-bg .modal .row button.primary');
        await waitFor('!document.querySelector(".modal-bg")');
        const gateRes = await pGate;
        await js('__demo.load(3); state.cabIR.fromLibrary = true; 0');
        const pCab = js('__presetIO.exportPreset()');
        await waitFor('!!document.querySelector(".modal-bg")');
        await click('.modal-bg .modal .row button.primary');
        await waitFor('!document.querySelector(".modal-bg")');
        const cabRes = await pCab;
        await js('__demo.load(3); render(); 0');
        await settle();
        check('lossy export refused when gate reduction or cab tone is unknown, and no file is written',
          !gateRes.ok && /gate reduction/i.test(gateRes.error || '')
          && !cabRes.ok && /cab level/i.test(cabRes.error || '')
          && !fs.existsSync(lossyFile),
          JSON.stringify({ gateRes, cabRes }));
      }

      // 10. Export refused while syncing or disconnected
      const syncRefusal = await js(`(async () => {
        const b = NanoLive.edits.begin('control:0');
        try { return await __presetIO.exportPreset(); } finally { NanoLive.edits.done('control:0', b); }
      })()`);
      check('export refuses clearly while edits are still syncing', syncRefusal && !syncRefusal.ok && /syncing/i.test(syncRefusal.error || ''));
      await js('__demo.stop()');
      await waitFor('!state.connected');
      await frame();
      const discRefusal = await js('__presetIO.exportPreset()');
      check('disconnected: Export and Import buttons are disabled and export refuses clearly',
        (await js('document.getElementById("exportBtn").disabled && document.getElementById("importBtn").disabled'))
        && discRefusal && !discRefusal.ok && /Connect/i.test(discRefusal.error || ''),
        JSON.stringify(discRefusal));
      await js('__demo.start()');
      await waitFor(BOOTED); await settle();
    } finally {
      pumping = false;
      await pump;
      fs.rmSync(pdir, { recursive: true, force: true });
    }
  }

  // ---------------------------------------------------------------- Phase B: muted 64-preset backup
  {
    const NanoPresetFormat = require('../pro/preset-format');
    const { loadFormat } = require('../src/preset-files');
    const backupChecker = NanoPresetFormat.createChecker(loadFormat(path.join(__dirname, '..', 'format')));

    // Wait for device settings (Mute Guitar Output) to be read after demo boot
    await waitFor('Boolean(__dev && __dev.settings && typeof __dev.settings.muteOutput === "boolean")', 5000);
    await js('__devDemo.store.muteOutput = false; __devDemo.emitSettings(); __backup.setTiming({ muteTimeoutMs: 400, presetTimeoutMs: 3000, demoStepDelayMs: 5, checkpointEvery: 6 }); 0');
    await settle();

    // B1. Pre-flight blocks on dirty edits (zero switches, zero Mute writes)
    {
      const m0 = await mark();
      await js('state.presetDirty = true; render(); 0');
      const pDirty = js('__backup.start()');
      await waitFor('!!document.querySelector(\'[data-fk="backup-blocked-modal"]\')', 5000);
      const dirtyMsg = await js('document.querySelector(\'[data-fk="backup-blocked-modal"]\').textContent');
      await click('.modal-bg .modal .row button.primary');
      await waitFor('!document.querySelector(".modal-bg")');
      const dirtyRes = await pDirty;
      const txDirty = await txSince(m0);
      await js('state.presetDirty = false; render(); 0');
      check('backup pre-flight blocks when preset has unsaved edits (nothing switched or muted)',
        dirtyRes && dirtyRes.blocked && dirtyRes.code === 'dirty'
        && /save or discard/i.test(dirtyMsg)
        && !txDirty.some((t) => /Preset change|Mute Outputs/.test(t)),
        JSON.stringify({ dirtyRes, dirtyMsg, txDirty }));
    }

    // B2. Pre-flight blocks when Mute Guitar Output is unreadable (nothing switched)
    {
      const m0 = await mark();
      await js('__dev.settings = null; 0');
      const pMuteNull = js('__backup.start()');
      await waitFor('!!document.querySelector(\'[data-fk="backup-blocked-modal"]\')', 5000);
      const muteNullMsg = await js('document.querySelector(\'[data-fk="backup-blocked-modal"]\').textContent');
      await click('.modal-bg .modal .row button.primary');
      await waitFor('!document.querySelector(".modal-bg")');
      const muteNullRes = await pMuteNull;
      const txNull = await txSince(m0);
      await js('__devDemo.emitSettings(); 0');
      await waitFor('Boolean(__dev && __dev.settings)', 4000);
      check('backup pre-flight blocks when Mute Guitar Output is unreadable (nothing switched)',
        muteNullRes && muteNullRes.blocked && muteNullRes.code === 'mute_unreadable'
        && /Mute Guitar Output/i.test(muteNullMsg)
        && !txNull.some((t) => /Preset change/.test(t)),
        JSON.stringify({ muteNullRes, muteNullMsg, txNull }));
    }

    // B3. Unconfirmed Mute ON aborts with ZERO switches (after verifying mandatory pre-flight cab-relink warning!)
    {
      const m0 = await mark();
      await js('__demo.hooks.ignoreMuteOutput = true; __devDemo.store.muteOutput = false; __devDemo.emitSettings(); 0');
      await settle();
      const pUnconf = js('__backup.start()');
      await waitFor('!!document.querySelector(\'[data-fk="backup-preflight-modal"]\')', 5000);
      const relinkText = await js('document.querySelector(\'[data-fk="backup-cab-relink-warning"]\')?.textContent || ""');
      await click('.modal-bg .modal .row button.primary');
      await waitFor('!!document.querySelector(\'[data-fk="backup-result-modal"]\')', 8000);
      const resText = await js('document.querySelector(\'[data-fk="backup-result-modal"]\').textContent');
      await click('.modal-bg .modal .row button.primary');
      await waitFor('!document.querySelector(".modal-bg")');
      const unconfRes = await pUnconf;
      const txUnconf = await txSince(m0);
      await js('__demo.hooks.ignoreMuteOutput = false; __devDemo.store.muteOutput = false; __devDemo.emitSettings(); 0');
      await settle();
      check('backup pre-flight modal shows explicit cab-relink warning, and unconfirmed Mute ON aborts with ZERO preset switches',
        /relink that preset's cab slot/i.test(relinkText) && /unlinked -1/i.test(relinkText)
        && unconfRes && !unconfRes.ok && unconfRes.code === 'mute_unconfirmed' && unconfRes.switchedAny === false
        && !txUnconf.some((t) => /Preset change/.test(t))
        && /Could not confirm Mute Guitar Output/i.test(resText),
        JSON.stringify({ unconfRes, txUnconf, relinkText: relinkText.slice(0, 120) }));
    }

    // B3b. Astra P0/P1 UI-layer regressions:
    //      - non-1 nonzero field 16 byte (2) is rejected (reportedMuteOutput === null)
    //      - mid-write stale type-66 report (before writeValueWithResponse resolves) does NOT confirm Mute ON
    //      - dropped post-write readback keeps recovery marker & banner (never cleared by stale pre-write OFF!)
    {
      const wireMuteCheck = await js(`(async () => {
        // 1. Feed real type-66 frame with field 16 = 2 (0x80 0x02): must NOT be treated as ON!
        const nonOneFrame = buildFrame([0x08, 0x01, 0x18, 0x01, 0x80, 0x01, 0x02], 66);
        window.handleTypedMessage(nonOneFrame);
        const nonOne = { raw: __dev.reportedMuteOutputRaw, bool: __dev.reportedMuteOutput };

        // 2. Restore clean OFF, then delay Mute ON write and inject a mid-write type-66 ON report before write resolves
        __devDemo.store.muteOutput = false;
        __devDemo.emitSettings();
        await new Promise((r) => setTimeout(r, 40));
        __demo.hooks.dropDeviceSettings = true;
        const origWrite = state.c304.writeValueWithResponse;
        state.c304.writeValueWithResponse = async (bytes) => {
          const last = (__ui.logs.at(-1) || { text: '' }).text;
          if (/Mute Outputs 1L\\/2R ON/.test(last)) {
            // Emit a stale/mid-write type-66 report with field 16 = 1 BEFORE the write completes!
            const midWriteFrame = buildFrame([0x08, 0x01, 0x18, 0x01, 0x80, 0x01, 0x01], 66);
            window.handleTypedMessage(midWriteFrame);
            await new Promise((r) => setTimeout(r, 40));
          }
          return origWrite(bytes);
        };
        let midRes;
        try {
          midRes = await __backup.setAndConfirmMuteOutput(true, { timeoutMs: 250, retries: 0 });
        } finally {
          state.c304.writeValueWithResponse = origWrite;
          __demo.hooks.dropDeviceSettings = false;
          __devDemo.store.muteOutput = false;
          __devDemo.emitSettings();
        }
        return { nonOne, midRes };
      })()`);
      await settle();

      // 3. Dropped post-write readback during backup aborts with ZERO switches and KEEPS recovery banner/marker!
      await js('__devDemo.store.muteOutput = false; __devDemo.emitSettings(); 0');
      await settle();
      await js('__demo.hooks.dropDeviceSettings = true; 0');
      const mDrop = await mark();
      const pDrop = js('__backup.start()');
      await waitFor('!!document.querySelector(\'[data-fk="backup-preflight-modal"]\')', 5000);
      await click('.modal-bg .modal .row button.primary');
      await waitFor('!!document.querySelector(\'[data-fk="backup-result-modal"]\')', 8000);
      await click('.modal-bg .modal .row button.primary');
      await waitFor('!document.querySelector(".modal-bg")');
      const dropRes = await pDrop;
      const txDrop = await txSince(mDrop);
      const dropBannerHidden = await js('document.getElementById("backupRecoveryNotice").hidden');
      const dropMarkerExists = fs.existsSync(path.join(agentT.libraryDir, 'backups', 'interrupted-backup.json'));
      // Clean up recovery banner & restore demo state
      await js('__demo.hooks.dropDeviceSettings = false; __devDemo.store.muteOutput = false; __devDemo.emitSettings(); 0');
      await settle();
      await click('[data-fk="backup-recovery-dismiss"]');
      await waitFor('document.getElementById("backupRecoveryNotice").hidden === true', 4000);

      check('Astra P0/P1 UI regressions: non-1 field 16 rejected, mid-write stale reply ignored, dropped post-write readback keeps recovery banner',
        wireMuteCheck.nonOne.raw === 2 && wireMuteCheck.nonOne.bool === null
        && wireMuteCheck.midRes && wireMuteCheck.midRes.confirmed === false && wireMuteCheck.midRes.fresh === false
        && wireMuteCheck.midRes.reportedMuteOutput === null
        && dropRes && !dropRes.ok && dropRes.code === 'mute_unconfirmed' && dropRes.switchedAny === false
        && !txDrop.some((t) => /Preset change/.test(t))
        && dropBannerHidden === false && dropMarkerExists === true,
        JSON.stringify({ wireMuteCheck, dropRes, dropBannerHidden, dropMarkerExists }));

      // B3c. Astra Round-2 timing regressions (P0 delayed pre-write type-66 ON before post-write type-65;
      //      P1 retry ON applies with dropped replies after attempt-1 OFF MUST NOT clear recovery marker!)
      const round2Timing = await js(`(async () => {
        // 1. P0: delayed pre-write type-66 ON arrives AFTER write completion, BEFORE post-write type-65 finishes sending.
        //    Post-write type-65 replies are dropped: setAndConfirmMuteOutput MUST ignore the delayed pre-write ON!
        __devDemo.store.muteOutput = false;
        __devDemo.emitSettings();
        await new Promise((r) => setTimeout(r, 40));
        __demo.hooks.dropDeviceSettings = true;
        const origWrite = state.c304.writeValueWithResponse;
        let injectedBeforeReq = false;
        state.c304.writeValueWithResponse = async (bytes) => {
          const last = (__ui.logs.at(-1) || { text: '' }).text;
          if (!injectedBeforeReq && /Read device settings/.test(last)) {
            injectedBeforeReq = true;
            // Delayed pre-write type-66 ON arriving between write completion and post-write type-65 being sent!
            const delayedPreWriteOn = buildFrame([0x08, 0x01, 0x18, 0x01, 0x80, 0x01, 0x01], 66);
            window.handleTypedMessage(delayedPreWriteOn);
          }
          return origWrite(bytes);
        };
        let delayedOnRes;
        try {
          delayedOnRes = await __backup.setAndConfirmMuteOutput(true, { timeoutMs: 250, retries: 0 });
        } finally {
          state.c304.writeValueWithResponse = origWrite;
          __demo.hooks.dropDeviceSettings = false;
        }

        // 2. P1: Attempt 1 gets fresh OFF readback; Attempt 2 (retry) APPLIES Mute ON, but all Attempt-2 replies drop!
        //    setAndConfirmMuteOutput MUST invalidate Attempt-1's OFF and return fresh:false, reportedMuteOutput:null!
        __devDemo.store.muteOutput = false;
        __devDemo.emitSettings();
        await new Promise((r) => setTimeout(r, 40));
        __demo.hooks.ignoreMuteOutput = true;   // Attempt 1 write ignored -> post-write type-66 reports OFF!
        let writeCount = 0;
        state.c304.writeValueWithResponse = async (bytes) => {
          const last = (__ui.logs.at(-1) || { text: '' }).text;
          if (/Mute Outputs 1L\\/2R ON/.test(last)) {
            writeCount++;
            if (writeCount === 2) {
              // Attempt 2 actually turns Mute ON on the pedal, but its type-66 replies drop!
              __demo.hooks.ignoreMuteOutput = false;
              __demo.hooks.dropDeviceSettings = true;
            }
          }
          return origWrite(bytes);
        };
        let retryDropRes, retryPedalMute;
        try {
          retryDropRes = await __backup.setAndConfirmMuteOutput(true, { timeoutMs: 250, retries: 1 });
          retryPedalMute = __devDemo.store.muteOutput;
        } finally {
          state.c304.writeValueWithResponse = origWrite;
          __demo.hooks.ignoreMuteOutput = false;
          __demo.hooks.dropDeviceSettings = false;
          __devDemo.store.muteOutput = false;
          __devDemo.emitSettings();
        }
        return { injectedBeforeReq, delayedOnRes, writeCount, retryDropRes, retryPedalMute };
      })()`);
      await settle();

      // Verify full doBackupPedal with Attempt-1 OFF -> Attempt-2 ON + dropped replies KEEPS recovery banner/marker!
      await js(`(() => {
        __devDemo.store.muteOutput = false;
        __devDemo.emitSettings();
        __demo.hooks.ignoreMuteOutput = true;
        window.__r2OrigWrite = state.c304.writeValueWithResponse;
        window.__r2Writes = 0;
        state.c304.writeValueWithResponse = async (bytes) => {
          const last = (__ui.logs.at(-1) || { text: '' }).text;
          if (/Mute Outputs 1L\\/2R ON/.test(last)) {
            window.__r2Writes++;
            if (window.__r2Writes === 2) {
              __demo.hooks.ignoreMuteOutput = false;
              __demo.hooks.dropDeviceSettings = true;
            }
          }
          return window.__r2OrigWrite(bytes);
        };
      })()`);
      await settle();
      const pRetryDrop = js('__backup.start()');
      await waitFor('!!document.querySelector(\'[data-fk="backup-preflight-modal"]\')', 5000);
      await click('.modal-bg .modal .row button.primary');
      await waitFor('!!document.querySelector(\'[data-fk="backup-result-modal"]\')', 8000);
      await click('.modal-bg .modal .row button.primary');
      await waitFor('!document.querySelector(".modal-bg")');
      const r2BackupRes = await pRetryDrop;
      const r2BannerHidden = await js('document.getElementById("backupRecoveryNotice").hidden');
      const r2MarkerExists = fs.existsSync(path.join(agentT.libraryDir, 'backups', 'interrupted-backup.json'));
      const r2PedalMuted = await js('__devDemo.store.muteOutput');
      await js('if (window.__r2OrigWrite) { state.c304.writeValueWithResponse = window.__r2OrigWrite; delete window.__r2OrigWrite; } delete window.__r2Writes; __demo.hooks.ignoreMuteOutput = false; __demo.hooks.dropDeviceSettings = false; __devDemo.store.muteOutput = false; __devDemo.emitSettings(); 0');
      await settle();
      await click('[data-fk="backup-recovery-dismiss"]');
      await waitFor('document.getElementById("backupRecoveryNotice").hidden === true', 4000);

      check('Astra Round-2 timing regressions: delayed pre-write type-66 ON before type-65 ignored; retry ON with dropped replies keeps recovery banner',
        round2Timing.injectedBeforeReq === true
        && round2Timing.delayedOnRes.confirmed === false && round2Timing.delayedOnRes.fresh === false
        && round2Timing.writeCount === 2 && round2Timing.retryPedalMute === true
        && round2Timing.retryDropRes.confirmed === false && round2Timing.retryDropRes.fresh === false
        && round2Timing.retryDropRes.reportedMuteOutput === null
        && r2BackupRes && !r2BackupRes.ok && r2BackupRes.code === 'mute_unconfirmed' && r2BackupRes.switchedAny === false
        && r2PedalMuted === true && r2BannerHidden === false && r2MarkerExists === true,
        JSON.stringify({ round2Timing, r2BackupRes, r2PedalMuted, r2BannerHidden, r2MarkerExists }));
    }

    // B4. Full happy-path muted 64-preset backup:
    //     - preset #3 literally named "Empty" via real FE wire bytes (non-empty entry!) IS backed up
    //     - empty slot #26 has hidden leftovers planted (__demo.store(26)) and its list entry still names the old capture and
    //       cab, as a deleted preset's does on 2.3.0, yet is NEVER loaded and recorded empty
    //     - switched-off FX marked unread:true with ZERO type-137 reads (__demo.fx.bad empty) AND still status:"ok"
    //     - returns to origin preset, restores Mute OFF, passes schema check, zero serials/captures, complete:true!
    {
      await js('__demo.hooks.presetEntries = { 3: [0x0A, 0x05, 0x45, 0x6D, 0x70, 0x74, 0x79],'
        + ' 26: [0x0A, 0x00, 0x22, 0x04, 0x0A, 0x00, 0x12, 0x00, 0x3A, 0x03, 0x41, 0x6D, 0x70, 0x4A, 0x03, 0x43, 0x61, 0x62] }; __demo.store(26); selectPreset(2).then(() => __demo.load(2)); NanoLive.presetKnown(); state.presetDirty = false; __demo.fx.reads.length = 0; __demo.fx.bad.length = 0; __devDemo.store.muteOutput = false; __devDemo.emitSettings(); render(); 0');
      await settle();

      const m0 = await mark();
      const pFull = js('__backup.start()');
      await waitFor('!!document.querySelector(\'[data-fk="backup-preflight-modal"]\')', 5000);
      await click('.modal-bg .modal .row button.primary');
      await waitFor('!!document.querySelector(\'[data-fk="backup-result-modal"]\')', 25000);
      const resStateAttr = await js('document.querySelector(\'[data-fk="backup-result-modal"]\')?.dataset.state');
      await click('.modal-bg .modal .row button.primary');
      await waitFor('!document.querySelector(".modal-bg")');
      const fullRes = await pFull;
      const txFull = await txSince(m0);
      const fxBad = await js('__demo.fx.bad.slice()');
      const afterState = await js('({ preset: state.selectedPreset, muteStore: __devDemo.store.muteOutput, muteUi: __dev.settings && __dev.settings.muteOutput, bannerHidden: document.getElementById("backupRecoveryNotice").hidden })');

      const backupDir = path.join(agentT.libraryDir, 'backups', fullRes.backupId || '');
      const backupRaw = fs.readFileSync(path.join(backupDir, 'backup.nano-backup.json'), 'utf8');
      const manifestRaw = JSON.parse(fs.readFileSync(path.join(backupDir, 'manifest.json'), 'utf8'));
      const schemaChecked = backupChecker.check(backupRaw);
      const doc = schemaChecked.data;
      const p1 = doc && doc.presets.find((p) => p.number === 1);
      const p3 = doc && doc.presets.find((p) => p.number === 3);
      const p26 = doc && doc.presets.find((p) => p.number === 26);

      const idxList = txFull.findIndex((t) => /FE metadata request/.test(t));
      const idxMuteOn = txFull.findIndex((t) => /Mute Outputs 1L\/2R ON/.test(t));
      const idxFirstSwitch = txFull.findIndex((t) => /Preset change /.test(t));
      const idxMuteOff = txFull.findIndex((t) => /Mute Outputs 1L\/2R OFF/.test(t));
      const switchedEmpty = txFull.some((t) => /Preset change (2[5-9]|[3-5]\d|6[0-4])\b/.test(t));

      check('full muted backup: exact order (list -> Mute ON -> non-empty switches -> origin -> Mute OFF), zero empty slots switched, zero off-FX type-137 reads',
        fullRes && fullRes.ok && fullRes.state === 'DONE' && resStateAttr === 'DONE'
        && idxList >= 0 && idxMuteOn > idxList && idxFirstSwitch > idxMuteOn && idxMuteOff > idxFirstSwitch
        && !switchedEmpty
        && fxBad.length === 0
        && afterState.preset === 2 && afterState.muteStore === false && afterState.muteUi === false && afterState.bannerHidden === true,
        JSON.stringify({ idxList, idxMuteOn, idxFirstSwitch, idxMuteOff, switchedEmpty, fxBad, afterState, state: fullRes && fullRes.state }));

      check('full muted backup: schema-valid, complete:true, "Empty"-named #3 backed up, empty #26 skipped, switched-off FX unread marked ok, zero serials/captures',
        schemaChecked.ok && schemaChecked.errors.length === 0
        && doc.complete === true && doc.presets.length === 64
        && p3 && p3.status === 'ok' && p3.preset.name === 'Empty'
        && p3.preset.effects.pre1.on === false && p3.preset.effects.pre1.unread === true && p3.preset.effects.pre1.params === undefined
        && p1 && p1.status === 'ok' && p1.preset.effects.post2.on === false && p1.preset.effects.post2.unread === true
        && p26 && p26.status === 'empty' && p26.preset === null
        && !/NP00XXXXXX|serialNumber|pedalName|\.cns/i.test(backupRaw)
        && manifestRaw.relinkedWarningShown === true && manifestRaw.muteConfirmed === true && manifestRaw.muteRestored === true && manifestRaw.interrupted === false
        && manifestRaw.counts.ok === 24 && manifestRaw.counts.empty === 40 && manifestRaw.counts.partial === 0 && manifestRaw.counts.failed === 0,
        JSON.stringify({ errors: schemaChecked.errors, complete: doc && doc.complete, p3: p3 && { status: p3.status, name: p3.preset && p3.preset.name, pre1: p3.preset && p3.preset.effects.pre1 }, p26, counts: manifestRaw.counts }));
    }

    // B4b. NanOS 2.3.0 refuses a preset change with field 9 = 2 or 3 (preset 8 on IIA, 16 on IIB, 2026-12-22)
    {
      const slotsBefore = await js('({ ...state.presetSlots })');
      await js(`__nanoAgentUI.assignFootswitch('a2', 7).then(() => __nanoAgentUI.assignFootswitch('b2', 15)).then(() => 0)`);
      await settle();

      const demoRefuses = await js(`(async () => {
        const out = [];
        for (const nine of [2, 3]) {
          const n0 = __ui.logSeq;
          await writeC304('Probe', buildFrame([0x18, 0x00, 0x20, 7, 0x28, ...encodeInt32(-1), 0x30, ...encodeInt32(-1), 0x38, ...encodeInt32(-1), 0x40, ...encodeInt32(-1), 0x48, nine], MSG.SetPresetSlotsRequest));
          await new Promise((r) => setTimeout(r, 120));
          out.push(__ui.logs.some((l) => l.seq > n0 && l.text === 'Preset change FAILED: 06 C0 08 01 1E 00 00 00'));
        }
        return out;
      })()`);
      check('(demo) the pedal refuses field 9 = 2 and 3 with its recorded bytes', demoRefuses.join() === 'true,true', JSON.stringify(demoRefuses));

      for (const [key, n] of [['fs-a2', 8], ['fs-b2', 16]]) {
        const n0 = await mark();
        await click('[data-fk="' + key + '"]');
        const tx = (await txWait(n0, (t) => t.some((x) => /^TX Preset change/.test(x)))).filter((x) => /^TX Preset change/.test(x));
        await checkSoon('footswitch preset ' + n + ' loads with field 9 = 4', async () => tx.length === 1 && new RegExp('^TX Preset change ' + n + ': .* 48 04 1D 00 00 00$').test(tx[0]) && (await js('state.selectedPreset')) === n, () => Promise.resolve(JSON.stringify(tx)));
        await settle();
      }

      const backup = async (refuse) => {
        await js(`__demo.hooks.refusePreset = null; selectPreset(2).then(() => __demo.load(2)).then(() => { NanoLive.presetKnown(); state.presetDirty = false; __devDemo.store.muteOutput = false; __devDemo.emitSettings(); render(); })`);
        await settle();
        await js(`__demo.hooks.refusePreset = ${JSON.stringify(refuse)}; 0`);
        const m0 = await mark(), seq = await js('__ui.logSeq');
        const pending = js('__backup.start()');
        await waitFor('!!document.querySelector(\'[data-fk="backup-preflight-modal"]\')', 5000);
        await click('.modal-bg .modal .row button.primary');
        await waitFor('!!document.querySelector(\'[data-fk="backup-result-modal"]\')', 25000);
        const text = await js('document.querySelector(\'[data-fk="backup-result-modal"]\').textContent');
        await click('.modal-bg .modal .row button.primary');
        await waitFor('!document.querySelector(".modal-bg")');
        const res = await pending;
        await js('__demo.hooks.refusePreset = null; 0');
        const manifest = JSON.parse(fs.readFileSync(path.join(agentT.libraryDir, 'backups', res.backupId || '', 'manifest.json'), 'utf8'));
        const logs = await js(`__ui.logs.filter((l) => l.seq > ${seq} && /refused/.test(l.text)).map((l) => l.text)`);
        const after = await js('({ preset: state.selectedPreset, muted: __devDemo.store.muteOutput })');
        return { res, text, manifest, logs, after, tx: (await txSince(m0)).filter((x) => /^TX Preset change/.test(x)) };
      };

      const clean = await backup(null);
      const slotByte = (r, n) => r.tx.filter((x) => x.startsWith('TX Preset change ' + n + ':')).map((x) => x.slice(-14, -12));
      check('backup reads presets 8 (IIA) and 16 (IIB) with field 9 = 4, returns home and unmutes', clean.res.state === 'DONE' && clean.manifest.counts.failed === 0 && slotByte(clean, 8).join() === '04' && slotByte(clean, 16).join() === '04' && clean.after.preset === 2 && clean.after.muted === false, JSON.stringify([clean.res.state, clean.manifest.counts, slotByte(clean, 8), slotByte(clean, 16), clean.after]));

      const refused = await backup([8]);
      const errs = refused.manifest.errors;
      check('a refused switch fails that preset at once with the refusal (no timeout text, not asked again), and the backup still returns home and unmutes',
        refused.manifest.counts.failed === 1 && errs.length === 1 && errs[0].preset === 8 && /^The pedal refused to switch to preset 8; it is on preset \d+\.$/.test(errs[0].message) && !/in time/.test(errs[0].message)
        && slotByte(refused, 8).length === 1 && refused.after.preset === 2 && refused.after.muted === false,
        JSON.stringify([refused.manifest.counts, errs, slotByte(refused, 8), refused.after]));
      check('… and the log names the requested and the reported preset', refused.logs.some((l) => /requested preset 8, pedal reports preset \d+$/.test(l)), JSON.stringify(refused.logs));

      const home = await backup([2]);
      check('a refused return home says so and keeps Mute Guitar Output on', home.after.muted === true && /Could not return to origin Preset 2.*The pedal refused to switch to preset 2; it is on preset \d+\./.test(home.text), JSON.stringify([home.after, home.text]));

      // Unsaved edits after a refused switch stop the run, also when a later report says the preset is clean.
      await js('__demo.hooks.dirtyOnRefuse = true; 0');
      const unsaved = await backup([8]);
      check('a refused switch that leaves unsaved edits stops the backup: no other preset, no return home, Mute stays ON',
        unsaved.res.state !== 'DONE' && unsaved.after.muted === true && slotByte(unsaved, 8).length === 1
        && /^TX Preset change 8:/.test(unsaved.tx.at(-1) || ''),
        JSON.stringify([unsaved.res.state, unsaved.after, unsaved.tx.slice(-3)]));
      await js(`__devDemo.store.muteOutput = false; __devDemo.emitSettings(); __demo.hooks.refusePreset = null; selectPreset(2).then(() => __demo.load(2)).then(() => { NanoLive.presetKnown(); state.presetDirty = false; render(); })`);
      await settle();
      await js('__demo.hooks.refusePreset = [8]; 0');
      const scanFrom = await mark();
      await js('__scanUsage()');
      const scanned = (await txSince(scanFrom)).filter((x) => /^TX Preset change/.test(x));
      check('… and the slot usage scan stops there instead of switching back', /^TX Preset change 8:/.test(scanned.at(-1) || ''), JSON.stringify(scanned.slice(-3)));
      await js('__demo.hooks.refusePreset = null; __demo.hooks.dirtyOnRefuse = false; 0');

      await js(`selectPreset(2).then(() => NanoLive.presetChange.result).then(() => { __demo.load(2); NanoLive.presetKnown(); state.presetDirty = false; render(); })`);
      await js('NanoLive.hooks.answerMs = 300; __demo.hooks.dropPresetAnswer = [8]; 0');
      const lostRun = await backup(null);
      check('a switch the pedal never answers stops the backup unconfirmed: nothing more switched, Mute stays ON',
        lostRun.res.state !== 'DONE' && lostRun.after.muted === true && /^TX Preset change 8:/.test(lostRun.tx.at(-1) || ''),
        JSON.stringify([lostRun.res.state, lostRun.after, lostRun.tx.slice(-2).map((x) => x.slice(0, 30))]));
      await js('NanoLive.hooks.answerMs = 3000; __demo.hooks.dropPresetAnswer = null; 0');
      await waitFor('!NanoLive.desynced', 5000);

      await js('__devDemo.store.muteOutput = false; __devDemo.emitSettings(); 0');
      await settle();
      // Each of the runs that kept Mute on left its own recovery marker: dismiss them all.
      for (let i = 0; i < 5; i++) {
        await js('__backup.refreshRecoveryBanner()');
        if (await js('document.getElementById("backupRecoveryNotice").hidden')) break;
        await click('[data-fk="backup-recovery-dismiss"]');
        await settle();
      }
      await js(`selectPreset(2).then(() => __demo.load(2)).then(() => __nanoAgentUI.assignFootswitch('a2', ${slotsBefore.a2})).then(() => __nanoAgentUI.assignFootswitch('b2', ${slotsBefore.b2})).then(() => { state.presetDirty = false; render(); })`);
      await settle();
    }

    // B5. Cancel mid-backup returns to origin preset, restores Mute OFF, marks partial backup cancelled/incomplete
    {
      await js('__backup.setTiming({ muteTimeoutMs: 400, presetTimeoutMs: 3000, demoStepDelayMs: 60, checkpointEvery: 10 }); 0');
      const pCancel = js('__backup.start()');
      await waitFor('!!document.querySelector(\'[data-fk="backup-preflight-modal"]\')', 5000);
      await click('.modal-bg .modal .row button.primary');
      await waitFor('!!document.querySelector(\'[data-fk="backup-cancel-btn"]\')', 5000);
      await waitFor('(() => { const el = document.querySelector(\'[data-fk="backup-progress-count"]\'); return el && /^([2-9]|1\\d) \\//.test(el.textContent || ""); })()', 5000);
      await click('[data-fk="backup-cancel-btn"]');
      await waitFor('!!document.querySelector(\'[data-fk="backup-result-modal"]\')', 10000);
      await click('.modal-bg .modal .row button.primary');
      await waitFor('!document.querySelector(".modal-bg")');
      const cancelRes = await pCancel;
      const cancelDir = path.join(agentT.libraryDir, 'backups', cancelRes.backupId || '');
      const cancelDoc = JSON.parse(fs.readFileSync(path.join(cancelDir, 'backup.nano-backup.json'), 'utf8'));
      const cancelManifest = JSON.parse(fs.readFileSync(path.join(cancelDir, 'manifest.json'), 'utf8'));
      const cancelCheck = backupChecker.check(JSON.stringify(cancelDoc));
      const cancelAfter = await js('({ preset: state.selectedPreset, muteStore: __devDemo.store.muteOutput, bannerHidden: document.getElementById("backupRecoveryNotice").hidden })');
      check('cancel mid-backup returns to origin preset, restores Mute OFF, keeps schema-valid incomplete/cancelled backup, no recovery banner',
        cancelRes && cancelRes.state === 'CANCELLED' && cancelRes.complete === false
        && cancelCheck.ok && cancelDoc.complete === false
        && cancelManifest.state === 'cancelled' && cancelManifest.interrupted === true && cancelManifest.incomplete === true && cancelManifest.muteRestored === true
        && cancelAfter.preset === 2 && cancelAfter.muteStore === false && cancelAfter.bannerHidden === true,
        JSON.stringify({ state: cancelRes && cancelRes.state, cancelManifest, cancelAfter, checkErrs: cancelCheck.errors }));
    }

    // B6. Disconnect mid-backup triggers recovery banner, remembers originalMuteOutput, does NOT silently unmute on reconnect, and Restore button unmutes cleanly!
    {
      await js('__backup.setTiming({ muteTimeoutMs: 400, presetTimeoutMs: 3000, demoStepDelayMs: 60, checkpointEvery: 10 }); __devDemo.store.muteOutput = false; __devDemo.emitSettings(); 0');
      await settle();
      const pDisc = js('__backup.start()');
      await waitFor('!!document.querySelector(\'[data-fk="backup-preflight-modal"]\')', 5000);
      await click('.modal-bg .modal .row button.primary');
      await waitFor('(() => { const el = document.querySelector(\'[data-fk="backup-progress-count"]\'); return el && /^([2-9]|1\\d) \\//.test(el.textContent || ""); })()', 5000);
      // Simulate mid-backup BLE disconnect while Mute Output is ON!
      await js('__demo.stop(); 0');
      await waitFor('!!document.querySelector(\'[data-fk="backup-result-modal"]\')', 8000);
      await click('.modal-bg .modal .row button.primary');
      await waitFor('!document.querySelector(".modal-bg")');
      const discRes = await pDisc;

      const bannerDisc = await js('({ hidden: document.getElementById("backupRecoveryNotice").hidden, text: document.querySelector(\'[data-fk="backup-recovery-text"]\').textContent, restoreDisabled: document.getElementById("backupRecoveryRestore").disabled })');
      const markerOnDisk = JSON.parse(fs.readFileSync(path.join(agentT.libraryDir, 'backups', 'interrupted-backup.json'), 'utf8'));

      // Reconnect while pedal STILL has Mute Guitar Output ON — editor must NOT silently unmute!
      await js('__devDemo.store.muteOutput = true; __demo.start(); 0');
      await waitFor(BOOTED);
      await waitFor('Boolean(__dev && __dev.settings && __dev.settings.muteOutput === true)', 5000);
      await settle();
      const bannerReconnect = await js('({ hidden: document.getElementById("backupRecoveryNotice").hidden, muteStillOn: __devDemo.store.muteOutput, restoreDisabled: document.getElementById("backupRecoveryRestore").disabled })');

      // Click Restore Mute Output button on recovery banner -> confirms Mute OFF and clears banner & marker!
      await click('[data-fk="backup-recovery-restore"]');
      await waitFor('document.getElementById("backupRecoveryNotice").hidden === true', 5000);
      const afterRestore = await js('({ muteStore: __devDemo.store.muteOutput, muteUi: __dev.settings && __dev.settings.muteOutput, bannerHidden: document.getElementById("backupRecoveryNotice").hidden })');
      const markerGone = !fs.existsSync(path.join(agentT.libraryDir, 'backups', 'interrupted-backup.json'));

      check('disconnect mid-backup persists interrupted marker & shows recovery banner; reconnect does NOT silently unmute; Restore Mute button restores OFF and clears banner',
        discRes && discRes.state === 'INTERRUPTED' && discRes.muteWasForcedOn === true && discRes.muteRestored === false
        && bannerDisc.hidden === false && /A backup was interrupted.*Mute Guitar Output may still be ON/i.test(bannerDisc.text) && bannerDisc.restoreDisabled === true
        && markerOnDisk.originalMuteOutput === false && markerOnDisk.muteWasForcedOn === true && markerOnDisk.originPreset === 2
        && bannerReconnect.hidden === false && bannerReconnect.muteStillOn === true && bannerReconnect.restoreDisabled === false
        && afterRestore.muteStore === false && afterRestore.muteUi === false && afterRestore.bannerHidden === true && markerGone === true,
        JSON.stringify({ discState: discRes && discRes.state, bannerDisc, markerOnDisk, bannerReconnect, afterRestore, markerGone }));

      // Restore preset #3 wire hook & timing defaults for clean exit
      await js('__demo.hooks.presetEntries = null; __backup.setTiming({}); __demo.forget(26); 0');

      // B7. Astra Round-3 P1 UI regression: invalid {} manifest produces NO recovery banner, and a recovery marker
      //     with unknown originalMuteOutput (null) disables Restore and sends ZERO Mute writes even if clicked!
      {
        const bogusDir = path.join(agentT.libraryDir, 'backups', '2099-12-31-235959');
        fs.mkdirSync(bogusDir, { recursive: true });
        fs.writeFileSync(path.join(bogusDir, 'manifest.json'), '{}\n', 'utf8');
        await js('__devDemo.store.muteOutput = true; __devDemo.emitSettings(); 0');
        await settle();
        await js('__backup.refreshRecoveryBanner()');
        const bogusBannerHidden = await js('document.getElementById("backupRecoveryNotice").hidden');
        fs.rmSync(bogusDir, { recursive: true, force: true });

        // Now write a marker with unknown originalMuteOutput: null while pedal is intentionally muted ON!
        const unknownMarkerPath = path.join(agentT.libraryDir, 'backups', 'interrupted-backup.json');
        fs.writeFileSync(unknownMarkerPath, JSON.stringify({
          schemaVersion: 1,
          backupId: '2099-12-31-235958',
          state: 'interrupted',
          startedAt: '2099-12-31T23:59:58Z',
          updatedAt: '2099-12-31T23:59:58Z',
          originPreset: 2,
          originalMuteOutput: null,
          muteConfirmed: false,
          muteWasForcedOn: true,
          muteRestored: false,
          lastCompletedPreset: null,
          reason: 'Unknown original mute state',
        }) + '\n', 'utf8');
        const mUnk = await mark();
        await js('__backup.refreshRecoveryBanner()');
        const unkState = await js(`(() => {
          const btn = document.getElementById('backupRecoveryRestore');
          const beforeDisabled = btn.disabled;
          // Attempt forced dispatch even if disabled to prove handler guard fails closed!
          btn.disabled = false;
          btn.click();
          return {
            bannerHidden: document.getElementById('backupRecoveryNotice').hidden,
            beforeDisabled,
            pedalMute: __devDemo.store.muteOutput,
          };
        })()`);
        await settle();
        const txUnk = await txSince(mUnk);
        await click('[data-fk="backup-recovery-dismiss"]');
        await waitFor('document.getElementById("backupRecoveryNotice").hidden === true', 4000);
        await js('__devDemo.store.muteOutput = false; __devDemo.emitSettings(); 0');
        await settle();

        check('Astra Round-3 P1: {} manifest triggers no recovery banner; unknown originalMuteOutput disables Restore and sends ZERO Mute writes',
          bogusBannerHidden === true
          && unkState.bannerHidden === false
          && unkState.beforeDisabled === true
          && unkState.pedalMute === true
          && !txUnk.some((t) => /Mute Outputs/.test(t)),
          JSON.stringify({ bogusBannerHidden, unkState, txUnk }));
      }
    }
  }

  // ---------------------------------------------------------------- Phase C: Offline Local Library UI
  {
    const cryptoMod = require('crypto');
    const examplePreset = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'format', 'examples', 'blues-club.nano-preset.json'), 'utf8'));
    const exampleBackup = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'format', 'examples', 'whole-pedal.nano-backup.json'), 'utf8'));

    // Prepare a preset with XSS characters in its name, a valid Cortex Cloud UUID, AND a factory cab matching
    // demo slot 1 ("412 V30") with a DIFFERENT mic/position ("Ribbon 160" pos 4 vs demo slot 1 "Dynamic 57")
    // so Send to Pedal genuinely exercises shared cab-mic checkbox suppression (Astra Round-2 P2 (3))!
    const xssPreset = structuredClone(examplePreset);
    xssPreset.preset.name = '<img src=x onerror=alert(1)> Club';
    xssPreset.preset.capture.cloudId = '12345678-abcd-4321-8765-abcdef012345';
    xssPreset.preset.capture.source = 'cloud';
    xssPreset.preset.cab = {
      ...xssPreset.preset.cab,
      source: 'factory',
      name: '412 V30',
      slotHint: 1,
      mic: 'Ribbon 160',
      position: 4,
    };
    xssPreset.preset.amp.level = { value: 9.5, raw: 242 }; // triggers loudness warning on Send to Pedal!

    const wavHeader = Buffer.alloc(44);
    wavHeader.write('RIFF', 0, 'ascii');
    wavHeader.writeUInt32LE(36 + 32, 4);
    wavHeader.write('WAVE', 8, 'ascii');
    wavHeader.write('fmt ', 12, 'ascii');
    wavHeader.writeUInt32LE(16, 16);
    wavHeader.writeUInt16LE(1, 20);
    wavHeader.writeUInt16LE(1, 22);
    wavHeader.writeUInt32LE(48000, 24);
    wavHeader.writeUInt32LE(96000, 28);
    wavHeader.writeUInt16LE(2, 32);
    wavHeader.writeUInt16LE(16, 34);
    wavHeader.write('data', 36, 'ascii');
    wavHeader.writeUInt32LE(32, 40);
    const sampleWav = Buffer.concat([wavHeader, Buffer.alloc(32, 0x22)]);
    const sampleWavMd5 = cryptoMod.createHash('md5').update(sampleWav).digest('hex');

    const irPreset = structuredClone(examplePreset);
    irPreset.preset.name = 'Cloud IR Stage';
    irPreset.preset.tempo.value = 132;
    irPreset.preset.cab = {
      ...irPreset.preset.cab,
      source: 'cloud',
      cloudId: 'abcdef01-2345-4678-9abc-def012345678',
      mic: null,
      position: null,
      wav: { file: 'irs/stage-cab.wav', md5: sampleWavMd5 },
    };

    const seedRes = await agentT.library.save({ preset: xssPreset, tags: ['blues'], folder: 'Live Set', notes: 'Initial offline note' });
    const seedIndexBefore = JSON.parse(fs.readFileSync(path.join(agentT.libraryDir, 'index.json'), 'utf8'));
    const origPresetPath = path.join(agentT.libraryDir, seedIndexBefore.entries[seedRes.id].file);
    const origPresetBytes = fs.readFileSync(origPresetPath);
    const origPresetSha = seedIndexBefore.entries[seedRes.id].sha256;

    // C1. Disconnected-first: stop demo pedal so #veil (ConnectCard) is active, then open Library tab offline!
    await js('__demo.stop(); 0');
    await waitFor('!state.connected && !document.getElementById("veil").hidden', 5000);
    await click('[data-fk="library-tab-btn"]');
    await waitFor('!document.getElementById("libraryView").hidden && !!document.querySelector(\'[data-fk="lib-row"]\')', 5000);
    await settle();

    const offlineCheck = await js(`(() => {
      const lv = document.getElementById('libraryView');
      const veil = document.getElementById('veil');
      const lvRect = lv.getBoundingClientRect();
      const veilDisplay = getComputedStyle(veil.parentElement).display;
      const injected = document.querySelectorAll('#libraryView img, #libraryView script').length;
      return {
        connected: state.connected,
        lvVisible: !lv.hidden && lvRect.width > 800 && lvRect.height > 400,
        mainHidden: veilDisplay === 'none',
        injected,
      };
    })()`);
    check('Phase C offline browsing: Library opens completely offline with ConnectCard hidden and zero XSS DOM injection',
      offlineCheck.connected === false && offlineCheck.lvVisible === true && offlineCheck.mainHidden === true && offlineCheck.injected === 0,
      JSON.stringify(offlineCheck));

    // Select the XSS-named preset offline -> inspect blocks, verify Send to Pedal is disabled while disconnected!
    await click('[data-fk="lib-row"][data-id="' + seedRes.id + '"]');
    await waitFor('!!document.querySelector(\'[data-fk="lib-preset-inspector"]\')', 5000);
    await click('[data-fk="lib-chain-block-cab"]');
    await settle();
    const inspOffline = await js(`(() => {
      const name = document.querySelector('[data-fk="lib-insp-name"]')?.textContent || '';
      const sendDisabled = document.querySelector('[data-fk="lib-send-btn"]')?.disabled;
      const blockText = document.querySelector('[data-fk="lib-block-details"]')?.textContent || '';
      const chainCount = document.querySelectorAll('[data-fk^="lib-chain-block-"]').length;
      const hasIncomplete = /Incomplete: irPhase/.test(document.querySelector('[data-fk="lib-preset-inspector"]')?.textContent || '');
      return { name, sendDisabled, blockText, chainCount, hasIncomplete };
    })()`);
    check('Phase C offline inspector: shows 8-stage chain, cab HPF/LPF/raw details, incomplete badges, escaped name, and disables Send to Pedal offline',
      inspOffline.name === '<img src=x onerror=alert(1)> Club'
      && inspOffline.sendDisabled === true
      && inspOffline.chainCount === 8
      && /High Pass/.test(inspOffline.blockText) && /Low Pass/.test(inspOffline.blockText) && /raw/.test(inspOffline.blockText)
      && inspOffline.hasIncomplete === true,
      JSON.stringify(inspOffline));

    // Switch List <-> Grid toggle & Astra P2 (6): verify Grid card Send button disabled state tracks offline -> online -> offline!
    await click('[data-fk="lib-view-grid"]');
    await waitFor('!!document.querySelector(\'[data-fk="lib-grid"]\')', 3000);
    const gridOfflineDisabled = await js('document.querySelector(\'[data-fk="lib-card-send-btn"][data-id="' + seedRes.id + '"]\')?.disabled');
    await click('[data-fk="lib-view-list"]');
    await waitFor('!!document.querySelector(\'[data-fk="lib-list"]\')', 3000);
    check('Phase C List/Grid toggle switches cleanly and Grid Send button is disabled offline', gridOfflineDisabled === true);

    // C2. Folder / Tag / Favorite / Note persistence (NEVER mutates original .nano-preset.json!) + Astra P2 (7) rapid consecutive tag adds!
    await click('[data-fk="lib-folder-new"]');
    await waitFor('!!document.querySelector(\'[data-fk="lib-folder-name-input"]\')', 4000);
    await js('(() => { const i = document.querySelector(\'[data-fk="lib-folder-name-input"]\'); i.value = "Tour Rig"; i.dispatchEvent(new Event("input", { bubbles: true })); })()');
    await click('.modal-bg .modal .row button.primary');
    await waitFor('!document.querySelector(".modal-bg")', 4000);
    await waitFor('!!document.querySelector(\'[data-fk="lib-folder-row"][data-folder="Tour Rig"]\')', 4000);

    // Toggle favorite, assign folder "Tour Rig", add TWO tags back-to-back rapidly ("live", "gig"), edit notes -> blur to save!
    await click('[data-fk="lib-meta-fav"]');
    await waitFor('document.querySelector(\'[data-fk="lib-meta-fav"]\')?.getAttribute("aria-pressed") === "true"', 4000);
    await js('(() => { const s = document.querySelector(\'[data-fk="lib-meta-folder"]\'); s.value = "Tour Rig"; s.dispatchEvent(new Event("change", { bubbles: true })); })()');
    await waitFor('document.querySelector(\'[data-fk="lib-meta-folder"]\')?.value === "Tour Rig"', 4000);
    await js(`(() => {
      const i = document.querySelector('[data-fk="lib-meta-tag-input"]');
      i.value = 'live';
      i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      i.value = 'gig';
      i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    })()`);
    await waitFor('/live/.test(document.querySelector(\'[data-fk="lib-meta-tags"]\')?.textContent || "") && /gig/.test(document.querySelector(\'[data-fk="lib-meta-tags"]\')?.textContent || "")', 5000);
    await js('(() => { const t = document.querySelector(\'[data-fk="lib-meta-notes"]\'); t.value = "Strat neck pickup <b>test</b>"; t.dispatchEvent(new Event("blur", { bubbles: true })); })()');
    await settle();
    await waitFor('__libraryUI.state.presets.find(p => p.id === "' + seedRes.id + '")?.notes === "Strat neck pickup <b>test</b>"', 4000);

    const afterIndexC = JSON.parse(fs.readFileSync(path.join(agentT.libraryDir, 'index.json'), 'utf8'));
    const savedEntryC = afterIndexC.entries[seedRes.id];
    const origBytesAfterMeta = fs.readFileSync(origPresetPath);
    check('Phase C metadata persistence + Astra P2 (7): rapid consecutive tags, favorite/folder/notes persist in index.json and NEVER mutate original .nano-preset.json',
      savedEntryC.favorite === true
      && savedEntryC.folder === 'Tour Rig'
      && savedEntryC.tags.includes('blues') && savedEntryC.tags.includes('live') && savedEntryC.tags.includes('gig')
      && savedEntryC.notes === 'Strat neck pickup <b>test</b>'
      && origPresetBytes.equals(origBytesAfterMeta)
      && savedEntryC.sha256 === origPresetSha,
      JSON.stringify(savedEntryC));

    // Astra P1 (5) + Round-2 P1 (1): collectDroppedPayloads skips unreferenced WAVs, deduplicates shared WAVs (read ONCE), and caps cumulative WAV bytes at 32 MiB!
    const dropWavCapRes = await js(`(async () => {
      let unrefReads = 0;
      const presetNoWav = ${JSON.stringify(JSON.stringify(examplePreset))};
      const fakeJsonNoWav = { name: 'no-wav.nano-preset.json', size: presetNoWav.length, webkitRelativePath: 'f0/no-wav.nano-preset.json', arrayBuffer: async () => new TextEncoder().encode(presetNoWav).buffer };
      const fakeUnrefWav = { name: 'unreferenced.wav', size: 10 * 1024 * 1024, webkitRelativePath: 'f0/irs/unreferenced.wav', arrayBuffer: async () => { unrefReads++; throw new Error('Should never read unreferenced WAV'); } };
      const b0 = await __libraryUI.collectDroppedPayloads({ items: [], files: [fakeJsonNoWav, fakeUnrefWav] });

      // 4 JSONs referencing the SAME 10 MiB WAV -> read ONCE into 1 deduplicated irAssets entry!
      let sharedReads = 0;
      const pRef = ${JSON.stringify(JSON.stringify(irPreset))};
      const sharedJsons = [1, 2, 3, 4].map((i) => ({ name: 'p' + i + '.nano-preset.json', size: pRef.length, webkitRelativePath: 'f1/p' + i + '.nano-preset.json', arrayBuffer: async () => new TextEncoder().encode(pRef).buffer }));
      const sharedWavFile = { name: 'stage-cab.wav', size: 10 * 1024 * 1024, webkitRelativePath: 'f1/irs/stage-cab.wav', arrayBuffer: async () => { sharedReads++; return new Uint8Array([1, 2, 3, 4]).buffer; } };
      const b1 = await __libraryUI.collectDroppedPayloads({ items: [], files: [...sharedJsons, sharedWavFile] });

      // 4 JSONs referencing 4 DISTINCT 10 MiB WAVs (40 MiB > 32 MiB cap) -> caps at 3 reads, 4th marked tooLarge without reading!
      let distinctReads = 0;
      const distinctFiles = [];
      for (let i = 1; i <= 4; i++) {
        const doc = JSON.parse(pRef);
        doc.preset.cab.wav.file = 'irs/cab-' + i + '.wav';
        const txt = JSON.stringify(doc);
        distinctFiles.push({ name: 'd' + i + '.nano-preset.json', size: txt.length, webkitRelativePath: 'f2/d' + i + '.nano-preset.json', arrayBuffer: async () => new TextEncoder().encode(txt).buffer });
        distinctFiles.push({ name: 'cab-' + i + '.wav', size: 10 * 1024 * 1024, webkitRelativePath: 'f2/irs/cab-' + i + '.wav', arrayBuffer: async () => { distinctReads++; return new Uint8Array([i]).buffer; } });
      }
      const b2 = await __libraryUI.collectDroppedPayloads({ items: [], files: distinctFiles });
      return {
        unrefReads,
        b0IrRefs: b0.files[0] && b0.files[0].irRefs ? b0.files[0].irRefs.length : -1,
        sharedReads,
        sharedAssetCount: Object.keys(b1.irAssets || {}).length,
        sharedFilesCount: b1.files.length,
        distinctReads,
        fourthTooLarge: Boolean(b2.files[3] && b2.files[3].irRefs && b2.files[3].irRefs[0] && b2.files[3].irRefs[0].tooLarge),
      };
    })()`);
    check('Astra P1 (5) + Round-2 P1 (1): collectDroppedPayloads skips unreferenced WAVs, deduplicates shared WAVs (1 read), and caps cumulative WAV reads at 32 MiB',
      dropWavCapRes.unrefReads === 0 && dropWavCapRes.b0IrRefs === 0
      && dropWavCapRes.sharedReads === 1 && dropWavCapRes.sharedAssetCount === 1 && dropWavCapRes.sharedFilesCount === 4
      && dropWavCapRes.distinctReads === 3 && dropWavCapRes.fourthTooLarge === true,
      JSON.stringify(dropWavCapRes));

    // C3. Drag-and-drop safety: reject .cns/.nam/.bin with inline alert and ZERO pedal writes!
    const dropRejectRes = await js(`(async () => {
      const lv = document.getElementById('libraryView');
      const countBefore = __libraryUI.state.presets.length;
      const dt = new DataTransfer();
      dt.items.add(new File([new Uint8Array([1, 2, 3])], 'evil-amp.cns'));
      dt.items.add(new File([new Uint8Array([4, 5, 6])], 'rig.nam'));
      dt.items.add(new File([new Uint8Array([7, 8, 9])], 'weights.bin'));
      lv.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
      await new Promise((r) => setTimeout(r, 150));
      const alertEl = document.querySelector('[data-fk="lib-drop-alert"]');
      return { text: alertEl ? alertEl.textContent : '', countBefore, countAfter: __libraryUI.state.presets.length };
    })()`);
    check('Phase C drag-and-drop rejects .cns/.nam/.bin with clear inline message and adds zero files',
      /Capture files can’t be stored in the preset library/i.test(dropRejectRes.text) && dropRejectRes.countAfter === dropRejectRes.countBefore,
      JSON.stringify(dropRejectRes));

    // C4. Import folder payload (preset + irs/*.wav) and test Export JSON with IR checkbox OFF by default!
    const irImportRes = await js(`__libraryUI.handleDroppedPayloads([{
      name: 'cloud-ir-stage.nano-preset.json',
      bytes: new TextEncoder().encode(${JSON.stringify(JSON.stringify(irPreset))}),
      irFiles: [{ relPath: 'irs/stage-cab.wav', bytes: new Uint8Array(${JSON.stringify([...sampleWav])}) }],
    }])`);
    const irId = irImportRes && irImportRes.results && irImportRes.results[0] && irImportRes.results[0].id;
    await waitFor('!!document.querySelector(\'[data-fk="lib-row"][data-id="' + irId + '"]\')', 5000);
    await click('[data-fk="lib-row"][data-id="' + irId + '"]');
    await waitFor('document.querySelector(\'[data-fk="lib-insp-name"]\')?.textContent === "Cloud IR Stage"', 5000);

    // Open Export JSON… modal -> check IR WAV checkbox is OFF by default and NO capture export option exists!
    const exportsBefore = agentT.exports.length;
    agentT.nextExportFilename = 'stage-no-ir.nano-preset.json';
    await click('[data-fk="lib-export-btn"]');
    await waitFor('!!document.querySelector(\'[data-fk="lib-export-modal"]\')', 4000);
    const exportModalState = await js(`(() => {
      const cb = document.querySelector('[data-fk="lib-export-include-ir"]');
      const txt = document.querySelector('[data-fk="lib-export-modal"]')?.textContent || '';
      return { exists: !!cb, checked: cb ? cb.checked : null, disabled: cb ? cb.disabled : null, mentionsCaptureExport: /include capture/i.test(txt) };
    })()`);
    await click('.modal-bg .modal .row button.primary');
    await waitFor('!document.querySelector(".modal-bg")', 5000);
    const expOffRec = await agentT.waitForExport(exportsBefore, 'preset', 10000);
    const expOffDir = expOffRec.subDir;
    const expOffJson = JSON.parse(fs.readFileSync(expOffRec.targetPath, 'utf8'));
    check('Phase C Export JSON: IR WAV checkbox is OFF by default, no capture export offered, exported JSON omits cab.wav',
      exportModalState.exists === true && exportModalState.checked === false && exportModalState.disabled === false
      && exportModalState.mentionsCaptureExport === false
      && expOffRec.res && expOffRec.res.ok && path.basename(expOffRec.targetPath) === 'stage-no-ir.nano-preset.json'
      && !expOffJson.preset.cab.wav && !fs.existsSync(path.join(expOffDir, 'irs')),
      JSON.stringify({ exportModalState, exportRes: expOffRec.res, hasWav: Boolean(expOffJson.preset.cab.wav) }));

    // Also test dropping a .nano-backup.json -> offers Add to Backups / Extract modal -> Add to Backups!
    const backupDropPromise = js(`__libraryUI.handleDroppedPayloads([{
      name: 'whole-pedal.nano-backup.json',
      bytes: new TextEncoder().encode(${JSON.stringify(JSON.stringify(exampleBackup))}),
    }])`);
    await waitFor('!!document.querySelector(\'[data-fk="lib-backup-drop-modal"]\')', 5000);
    const bkButtons = await js('[...document.querySelectorAll(".modal-bg .modal .row button")].map(b => b.textContent)');
    await js('[...document.querySelectorAll(".modal-bg .modal .row button")].find(b => /Add to Backups/.test(b.textContent)).click()');
    await waitFor('!document.querySelector(".modal-bg")', 5000);
    await backupDropPromise;
    check('Phase C .nano-backup.json drop offers Add to Backups and Extract Presets to Library',
      bkButtons.some((b) => /Add to Backups/.test(b)) && bkButtons.some((b) => /Extract \d+ Presets/.test(b)),
      JSON.stringify(bkButtons));

    // C5. Send to Pedal: reconnect demo pedal -> verify Grid Send button live-sync (P2-6), delayed lookup pin abort (P1-1),
    //     no persistent cab-mic checkbox (P1-1), loudness warning, and ZERO type-3 Save wire frames (P2-8)!
    await click('[data-fk="lib-view-grid"]');
    await waitFor('document.querySelector(\'[data-fk="lib-card-send-btn"][data-id="' + seedRes.id + '"]\')?.disabled === true', 3000);
    await js('__demo.start(); 0');
    await waitFor(BOOTED);
    await settle();
    await waitFor('document.querySelector(\'[data-fk="lib-card-send-btn"][data-id="' + seedRes.id + '"]\')?.disabled === false', 5000);
    const gridReconnectedEnabled = await js('document.querySelector(\'[data-fk="lib-card-send-btn"][data-id="' + seedRes.id + '"]\')?.disabled === false');
    check('Astra P2 (6): Grid card Send button refreshes disabled state live on reconnect', gridReconnectedEnabled === true);

    // Astra P1 (1) delayed lookup regression: clear selectedPresetDetail and switch presets while bridge.get() is in flight!
    agentT.onLibraryGet = async () => {
      await js('selectPreset(2).then(() => __demo.load(2)); NanoLive.presetKnown(); 0');
      await new Promise((r) => setTimeout(r, 80));
    };
    const delayedSendRes = await js(`(async () => {
      __libraryUI.state.selectedPresetDetail = null;
      const r = await __libraryUI.handleSendToPedal(${JSON.stringify(seedRes.id)});
      return { res: r, modalOpen: !!document.querySelector('.modal-bg'), preset: state.selectedPreset, dirty: state.presetDirty };
    })()`);
    check('Astra P1 (1): Send to Pedal pins target BEFORE library lookup and aborts cleanly if preset switches mid-lookup',
      delayedSendRes.res && !delayedSendRes.res.ok && /switched to another preset/i.test(delayedSendRes.res.error || '')
      && delayedSendRes.modalOpen === false && delayedSendRes.preset === 2 && delayedSendRes.dirty === false,
      JSON.stringify(delayedSendRes));

    // Switch back to preset 1 and test full Send to Pedal with raw wire-frame capture!
    await js('selectPreset(1).then(() => __demo.load(1)); NanoLive.presetKnown(); state.presetDirty = false; 0');
    await settle();
    await click('[data-fk="lib-view-list"]');
    await waitFor('!!document.querySelector(\'[data-fk="lib-row"][data-id="' + seedRes.id + '"]\')', 4000);
    await click('[data-fk="lib-row"][data-id="' + seedRes.id + '"]');
    await waitFor('document.querySelector(\'[data-fk="lib-send-btn"]\')?.disabled === false', 5000);

    // Spy raw wire frames on state.c304.writeValueWithResponse for P2 (8) exact type-3 frame check!
    await js(`(() => {
      window.__phaseCRawTypes = [];
      window.__phaseCOrigWrite = state.c304.writeValueWithResponse;
      state.c304.writeValueWithResponse = async (bytes) => {
        const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
        if (u8.length >= 6 && u8[1] === 0xC0) {
          const dv = new DataView(u8.buffer, u8.byteOffset + u8.byteLength - 4, 4);
          window.__phaseCRawTypes.push(dv.getUint32(0, true));
        }
        return window.__phaseCOrigWrite(bytes);
      };
    })()`);

    await click('[data-fk="lib-send-btn"]');
    await waitFor('!!document.querySelector(\'[data-fk="preset-import-modal"]\')', 5000);
    const sendModal = await js(`(() => ({
      title: document.querySelector('.modal-bg .modal h2')?.textContent || '',
      hasLoudness: !!document.querySelector('[data-fk="import-loudness"]'),
      hasCabMicCheckbox: !!document.querySelector('[data-fk="import-apply-cab-mic"]'),
      body: document.querySelector('[data-fk="preset-import-modal"]')?.textContent || '',
    }))()`);
    await click('.modal-bg .modal .row button.primary');
    await waitFor('!document.querySelector(".modal-bg")', 10000);
    await settle();
    // Dismiss import report modal if present (missing capture/cab notes)
    if (await js('!!document.querySelector(\'[data-fk="import-report"]\')')) {
      await click('.modal-bg .modal .row button.primary');
      await waitFor('!document.querySelector(".modal-bg")', 4000);
    }
    const afterSend = await js(`(() => {
      const types = (window.__phaseCRawTypes || []).slice();
      if (window.__phaseCOrigWrite) { state.c304.writeValueWithResponse = window.__phaseCOrigWrite; delete window.__phaseCOrigWrite; }
      delete window.__phaseCRawTypes;
      return { viewTab: __nanoAgentUI.getViewTab(), dirty: state.presetDirty, ampLevel: state.amp.level, wireTypes: types };
    })()`);
    const sentType3SaveWireFrame = afterSend.wireTypes.includes(3);
    check('Phase C Send to Pedal + Astra P1 (1) / P2 (3,8): shared confirmation dialog (loudness warning, real demo cab-slot mic checkbox suppressed with note) applies unsaved live edits ONLY with ZERO type-3 wire frames',
      /Nothing is saved on the pedal until you click Save/i.test(sendModal.body)
      && /Shared cab slot 1 microphone will NOT be changed by Send to Pedal/i.test(sendModal.body)
      && sendModal.hasLoudness === true
      && sendModal.hasCabMicCheckbox === false
      && afterSend.viewTab === 'editor'
      && afterSend.dirty === true
      && afterSend.ampLevel === 242
      && afterSend.wireTypes.length > 0
      && sentType3SaveWireFrame === false,
      JSON.stringify({ sendModal: { title: sendModal.title, hasLoudness: sendModal.hasLoudness, hasCabMicCheckbox: sendModal.hasCabMicCheckbox, body: sendModal.body.slice(0, 300) }, afterSend, sentType3SaveWireFrame }));

    // Discard unsaved live edits cleanly before Phase D
    await js('__nanoAgentUI.discardNow()');
    await settle();

    // A backup that finishes shows up in the Library, open the whole time or opened afterwards
    {
      const shown = () => js(`({ count: document.querySelector('[data-fk="lib-view-backups"] .cnt')?.textContent, ids: __libraryUI.state.backups.map((b) => b.backupId), tab: __nanoAgentUI.getViewTab() })`);
      const backUp = async () => {
        const p = js('__backup.start()');
        await waitFor('!!document.querySelector(\'[data-fk="backup-preflight-modal"]\')', 5000);
        await click('.modal-bg .modal .row button.primary');
        await waitFor('!!document.querySelector(\'[data-fk="backup-result-modal"]\')', 25000);
        await click('.modal-bg .modal .row button.primary');
        return p;
      };
      const before = await js('window.nanoLibrary.backupList().then((r) => r.backups.length)');
      await js('__libraryUI.open(); 0');
      await waitFor(async () => (await shown()).ids.length === before, 5000);
      const openRes = await backUp();
      await waitFor(async () => (await shown()).ids.length === before + 1, 5000);
      const whileOpen = await shown();
      check('Library open while a backup runs: the new backup is listed when it finishes',
        openRes && openRes.ok && whileOpen.tab === 'library' && whileOpen.ids.includes(openRes.backupId) && whileOpen.count === String(before + 1), JSON.stringify({ before, whileOpen, id: openRes && openRes.backupId }));
      await js('__libraryUI.close(); 0');
      const closedRes = await backUp();
      await js('__libraryUI.open(); 0');
      await waitFor(async () => (await shown()).ids.length === before + 2, 5000);
      const reopened = await shown();
      check('… and one made in the editor is listed when the Library is opened',
        closedRes && closedRes.ok && reopened.ids.includes(closedRes.backupId) && reopened.count === String(before + 2), JSON.stringify({ before, reopened, id: closedRes && closedRes.backupId }));
      await js('__libraryUI.close(); 0');
      await settle();
    }
  }

  // ---------------------------------------------------------------- Phase D: Full & Selected-Preset Restore
  {
    console.log('\n--- Phase D: Full & Selected-Preset Restore ---');
    await js('for (const k of Object.keys(__demo.hooks)) delete __demo.hooks[k]; __restore.setTiming({ demoStepDelayMs: 15, muteTimeoutMs: 600, presetTimeoutMs: 2000, listTimeoutMs: 3000 }); __devDemo.store.muteOutput = false; __devDemo.emitSettings(); 0');
    await js('selectPreset(2).then(() => __demo.load(2)); NanoLive.presetKnown(); state.presetDirty = false; 0');
    await settle();

    // Seed a clean, verified backup containing presets 1 (unlinked cabSlotHint:null), 2, 3 (empty -> should delete used slot 3!), 4, 5
    const basePreset = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'format', 'examples', 'blues-club.nano-preset.json'), 'utf8')).preset;
    const fxTableD = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'format', 'effects.json'), 'utf8'));
    const IO_D = require('../pro/preset-io');
    const fxRaw = (modelName, paramName, val) => {
      const def = fxTableD.effects.find((e) => e.name === modelName);
      const spec = def.params.find((q) => q.name === paramName);
      return IO_D.paramValueToRaw(spec, val);
    };
    const mkRestPreset = (name, extra = {}) => {
      const p = structuredClone(basePreset);
      p.name = name;
      p.tempo = { value: extra.tempo || 112, unit: 'BPM' };
      p.gate = { on: true, reduction: { value: 30, unit: '%', raw: 138 } };
      p.amp = {
        gain: { value: 5.5, raw: extra.gainRaw || 140 },
        bass: { value: 5.0, raw: 128 },
        mid: { value: 5.2, raw: 133 },
        treble: { value: 6.0, raw: 153 },
        level: { value: 5.0, raw: 128 },
      };
      p.capture = {
        on: true, source: 'factory', name: 'Silver Jubilee Ch1', hash: null, cloudId: null, author: 'Neural DSP',
        slotHint: 1, fromLibrary: false, volume: { value: 0, unit: 'dB', raw: 128 },
      };
      p.cab = {
        on: true, source: 'factory', name: '412 V30', cloudId: null,
        slotHint: extra.cabSlotHint !== undefined ? extra.cabSlotHint : 1,
        fromLibrary: false, mic: 'Dynamic 57', position: 3,
        level: { value: 0, unit: 'dB', raw: IO_D.cabLevelDbToRaw(0) },
        highPass: { value: 80, unit: 'Hz', raw: IO_D.cabFilterHzToRaw(80, 20, 800) },
        lowPass: { value: 9000, unit: 'Hz', raw: IO_D.cabFilterHzToRaw(9000, 1000, 20000) },
      };
      p.effects = {
        pre1: { model: 'Green 808', id: 27, on: true, params: { Overdrive: { value: 4.0, raw: fxRaw('Green 808', 'Overdrive', 4.0) }, Tone: { value: 6.0, raw: fxRaw('Green 808', 'Tone', 6.0) }, Level: { value: 50, unit: '%', raw: fxRaw('Green 808', 'Level', 50) } } },
        pre2: null,
        // Bypassed FX: must NEVER trigger type-137 reads!
        post1: { model: 'Chorus 229T', id: 7023, on: false, unread: true },
        post2: null,
        post3: { model: 'Hall', id: 8003, on: true, params: { Mix: { value: 25, unit: '%', raw: fxRaw('Hall', 'Mix', 25) }, Decay: { value: 2.5, unit: 's', raw: fxRaw('Hall', 'Decay', 2.5) }, 'Pre Delay': { value: 20, unit: 'ms', raw: fxRaw('Hall', 'Pre Delay', 20) }, 'High Pass': { value: 410, unit: 'Hz', raw: fxRaw('Hall', 'High Pass', 410) }, 'Low Pass': { value: 6400, unit: 'Hz', raw: fxRaw('Hall', 'Low Pass', 6400) } } },
      };
      return p;
    };
    const restoreBackupDoc = {
      format: 'nano-backup',
      formatVersion: '1.0',
      origin: { app: 'Nano Cortex Editor', appVersion: '1.3.1', firmware: '2.3.0', exportedAt: '2026-12-21T17:15:00Z' },
      complete: true,
      pedal: {
        footswitches: { IA: 1, IB: 2, IIA: 4, IIB: 5 },
        captureSlots: [{ slot: 1, source: 'factory', name: 'Silver Jubilee Ch1', hash: null, cloudId: null, author: 'Neural DSP' }],
        cabSlots: [{ slot: 1, source: 'factory', name: '412 V30', cloudId: null, mic: 'Dynamic 57', position: 3 }],
      },
      presets: Array.from({ length: 64 }, (_, i) => {
        const n = i + 1;
        if (n === 1) return { number: 1, status: 'ok', preset: mkRestPreset('Restored One', { cabSlotHint: null, gainRaw: 145 }) };
        if (n === 2) return { number: 2, status: 'ok', preset: mkRestPreset('Restored Two', { gainRaw: 160 }) };
        if (n === 3) return { number: 3, status: 'empty', preset: null };
        if (n === 4) return { number: 4, status: 'ok', preset: mkRestPreset('Restored Four', { gainRaw: 150 }) };
        if (n === 5) return { number: 5, status: 'ok', preset: mkRestPreset('Restored Five', { gainRaw: 155 }) };
        return { number: n, status: 'empty', preset: null };
      }),
    };
    const seededBk = await agentT.library.importBackup({ backup: restoreBackupDoc, mode: 'add-backup' });

    // D1. Pre-flight blocks invalid-digest / in_progress null-digest, dirty, and unreadable Mute
    {
      // Create an in_progress backup with null digest on disk
      const badBk = await agentT.library.backupCreate({ startedAt: '2026-12-21T17:20:00Z', manifest: { state: 'in_progress', inProgress: true, originPreset: 2 } });
      fs.writeFileSync(path.join(agentT.libraryDir, 'backups', badBk.backupId, 'backup.nano-backup.json'), JSON.stringify(restoreBackupDoc, null, 2) + '\n', 'utf8');

      // Open Library -> Pedal Backups -> verify Restore button exists and is disabled for unverified backup!
      await click('[data-fk="library-tab-btn"]');
      await waitFor('!document.getElementById("libraryView").hidden', 4000);
      await click('[data-fk="lib-view-backups"]');
      await waitFor('!!document.querySelector(\'[data-fk="lib-backup-row"][data-backup-id="' + badBk.backupId + '"]\')', 5000);
      await click('[data-fk="lib-backup-row"][data-backup-id="' + badBk.backupId + '"]');
      await waitFor('!!document.querySelector(\'[data-fk="lib-backup-restore"]\')', 4000);
      const badRestoreBtnDisabled = await js('document.querySelector(\'[data-fk="lib-backup-restore"]\')?.disabled === true');

      // Direct invocation on in_progress null-digest backup MUST fail closed with blocked modal!
      const badPromise = js(`__restore.start(${JSON.stringify(badBk.backupId)})`);
      await waitFor('!!document.querySelector(\'[data-fk="restore-blocked-modal"]\')', 4000);
      await click('.modal-bg .modal .row button.primary');
      const badRes = await badPromise;

      // Dirty preset MUST be blocked!
      await js('state.presetDirty = true; 0');
      const dirtyPromise = js(`__restore.start(${JSON.stringify(seededBk.backupId)})`);
      await waitFor('!!document.querySelector(\'[data-fk="restore-blocked-modal"]\')', 4000);
      await click('.modal-bg .modal .row button.primary');
      const dirtyRes = await dirtyPromise;
      await js('state.presetDirty = false; 0');

      // Unreadable fresh Mute (dropDeviceSettings) AND nonzero raw !== 1 (muteRawValue = 2) MUST abort with ZERO switches/writes!
      await js('__demo.hooks.dropDeviceSettings = true; 0');
      const unreadMuteRes = await js(`__restore.runDirect(${JSON.stringify(seededBk.backupId)}, { mode: 'selected', selectedSlots: [1] })`);
      await js('__demo.hooks.dropDeviceSettings = false; __demo.hooks.muteRawValue = 2; 0');
      const badRawMuteRes = await js(`__restore.runDirect(${JSON.stringify(seededBk.backupId)}, { mode: 'selected', selectedSlots: [1] })`);
      await js('delete __demo.hooks.muteRawValue; 0');

      check('Phase D1: pre-flight blocks in_progress null-digest, dirty, unreadable Mute, and non-1 Mute raw with zero writes',
        badRestoreBtnDisabled === true
        && badRes && badRes.blocked === true && badRes.code === 'backup_in_progress'
        && dirtyRes && dirtyRes.blocked === true && dirtyRes.code === 'dirty'
        && unreadMuteRes && !unreadMuteRes.ok && unreadMuteRes.code === 'mute_unreadable'
        && badRawMuteRes && !badRawMuteRes.ok && badRawMuteRes.code === 'mute_unreadable',
        JSON.stringify({ badRestoreBtnDisabled, badRes, dirtyRes, unreadMuteRes, badRawMuteRes }));
    }

    // D2. Pre-flight Review Modal (cab-relink warning, shared-slot OFF, expression OFF, safety checkbox gating Full Restore, Selected mode)
    //     + Preset 1 omitted field-3 type-112 save confirm + cabSlot -1->1 warning + empty slot 3 delete + mismatch retry once + zero bypassed type-137 + delayed pre-write type-66 ignored!
    {
      await click('[data-fk="lib-backup-row"][data-backup-id="' + seededBk.backupId + '"]');
      await waitFor('document.querySelector(\'[data-fk="lib-backup-restore"]\')?.disabled === false', 4000);

      await js(`(() => {
        __demo.fx.bad.length = 0;
        __demo.hooks.saveReplyType112Preset1OmitField3 = true;
        __demo.hooks.simulateCabRelink = 1;
        __demo.hooks.restoreMismatchOnce = { slot: 2, field: 'amp.gain', delta: 14 };
        __demo.hooks.delayedPreWriteMute66 = 'on';
      })()`);

      // P2 (10) + R2 P2 (7): Capture unified TX + RX wire timeline to verify exact RX/TX ordering & counts!
      await js(`(() => {
        window.__phaseD2Wire = [];
        window.__phaseD2OrigWrite = state.c304.writeValueWithResponse;
        window.__phaseD2OrigC305 = window.onC305;
        window.__phaseD2OrigTyped = window.handleTypedMessage;
        const frameTypeOf = (u8) => (u8 && u8.length >= 6 && (u8[1] & 0xC0) === 0xC0
          ? (u8[u8.length - 4] | (u8[u8.length - 3] << 8) | (u8[u8.length - 2] << 16) | (u8[u8.length - 1] << 24))
          : -1);
        state.c304.writeValueWithResponse = async (bytes) => {
          const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
          const type = frameTypeOf(u8);
          let detail = '';
          if (type === 67 && u8.includes(0x68)) detail = u8[u8.indexOf(0x68) + 1] === 1 ? 'mute-on' : 'mute-off';
          else if (type === 1 && u8.length === 8 && u8[3] === 0x03) detail = 'fe-list';
          else if (type === 29) detail = 'switch';
          window.__phaseD2Wire.push({ dir: 'tx', type, detail });
          return window.__phaseD2OrigWrite(bytes);
        };
        window.onC305 = function (event, ...rest) {
          try {
            const v = event && event.target && event.target.value;
            const d = v && v.buffer ? new Uint8Array(v.buffer, v.byteOffset || 0, v.byteLength || v.buffer.byteLength) : null;
            const type = frameTypeOf(d);
            if (type === 4 || type === 112) window.__phaseD2Wire.push({ dir: 'rx', type, detail: 'save-ack' });
            else if (type === 51) window.__phaseD2Wire.push({ dir: 'rx', type, detail: 'delete-ack' });
          } catch { /* ignore */ }
          return window.__phaseD2OrigC305.call(this, event, ...rest);
        };
        window.handleTypedMessage = function (frame, ...rest) {
          try {
            const u8 = frame instanceof Uint8Array ? frame : new Uint8Array(frame);
            const type = frameTypeOf(u8);
            if (type === 66) {
              const fields = parseProtoFields(u8.slice(2, u8.length - 4));
              const rawMute = fields[16] && fields[16][0] ? fields[16][0].value : 0;
              window.__phaseD2Wire.push({ dir: 'rx', type: 66, detail: rawMute === 1 ? 'mute-66-on' : (rawMute === 0 ? 'mute-66-off' : 'mute-66-bad') });
            }
          } catch { /* ignore */ }
          return window.__phaseD2OrigTyped.call(this, frame, ...rest);
        };
      })()`);

      // Click Restore… button in Library Backups view
      await click('[data-fk="lib-backup-restore"]');
      await waitFor('!!document.querySelector(\'[data-fk="restore-review-modal"]\')', 5000);
      const modalChecks = await js(`(() => ({
        hasRelinkWarn: /cabSlot -1/i.test(document.querySelector('[data-fk="restore-cab-relink-warning"]')?.textContent || ''),
        slotsOff: document.querySelector('[data-fk="restore-slots-opt"]')?.checked === false,
        expOff: document.querySelector('[data-fk="restore-expression-opt"]')?.checked === false,
        hasBackupFirstBtn: !!document.querySelector('[data-fk="restore-backup-first-btn"]'),
        fullStartDisabledBeforeAck: document.querySelector('[data-fk="restore-start-btn"]')?.disabled === true,
      }))()`);

      // Switch to Selected Presets Only, pick slots 1, 2, 3 (3 is empty in backup -> deletes used slot 3 on pedal!)
      // Re-query each checkbox by data-fk because each click triggers renderReview() and replaces the DOM nodes!
      await click('[data-fk="restore-mode-selected"]');
      await waitFor('!!document.querySelector(\'[data-fk="restore-slot-picker"]\')', 3000);
      await js(`(() => {
        const wantSet = new Set([1, 2, 3]);
        for (let n = 1; n <= 64; n++) {
          const cb = document.querySelector('[data-fk="restore-slot-cb-' + n + '"]');
          if (cb && cb.checked !== wantSet.has(n)) cb.click();
        }
      })()`);
      // P1 (5): Selected mode MUST STILL require explicit overwrite acknowledgement checkbox!
      const selectedDisabledBeforeAck = await js('document.querySelector(\'[data-fk="restore-start-btn"]\')?.disabled === true && !!document.querySelector(\'[data-fk="restore-safety-confirm"]\')');
      await click('[data-fk="restore-safety-confirm"]');
      await waitFor('document.querySelector(\'[data-fk="restore-start-btn"]\')?.disabled === false', 3000);

      // Run restore!
      await click('[data-fk="restore-start-btn"]');
      await waitFor('!!document.querySelector(\'[data-fk="restore-report-modal"]\')', 20000);

      const reportInfo = await js(`(() => {
        const wire = (window.__phaseD2Wire || []).slice();
        if (window.__phaseD2OrigWrite) { state.c304.writeValueWithResponse = window.__phaseD2OrigWrite; delete window.__phaseD2OrigWrite; }
        if (window.__phaseD2OrigC305) { window.onC305 = window.__phaseD2OrigC305; delete window.__phaseD2OrigC305; }
        if (window.__phaseD2OrigTyped) { window.handleTypedMessage = window.__phaseD2OrigTyped; delete window.__phaseD2OrigTyped; }
        delete window.__phaseD2Wire;
        return {
          state: document.querySelector('[data-fk="restore-report-modal"]')?.dataset.state,
          slot1Status: document.querySelector('[data-fk="restore-report-slot-1"]')?.dataset.status,
          text: document.querySelector('[data-fk="restore-report-modal"]')?.textContent || '',
          badFx: __demo.fx.bad.slice(),
          slot3Empty: state.emptyPresets.has(3),
          preset1Name: state.presetNames.get(1),
          preset2Name: state.presetNames.get(2),
          curPreset: state.selectedPreset,
          muteOff: __devDemo.store.muteOutput === false,
          wire,
        };
      })()`);

      // Test Export Report (.txt)… button
      const reportsBefore = agentT.exports.length;
      await click('[data-fk="restore-export-report-btn"]');
      await agentT.waitForExport(reportsBefore, 'restore-report', 10000);
      await click('.modal-bg .modal .row button.primary');
      await waitFor('!document.querySelector(".modal-bg")', 4000);

      const exportedReports = fs.readdirSync(agentT.libraryExportsDir).filter((d) => d.startsWith('rr-'));
      const jAfterD2 = await agentT.library.restoreJournalGet();
      await js('delete __demo.hooks.saveReplyType112Preset1OmitField3; delete __demo.hooks.simulateCabRelink; delete __demo.hooks.restoreMismatchOnce; delete __demo.hooks.delayedPreWriteMute66; 0');

      const w = reportInfo.wire || [];
      const idxList = w.findIndex((x) => x.dir === 'tx' && x.detail === 'fe-list');
      const idxLib = w.findIndex((x) => x.dir === 'tx' && x.type === 76);
      const idxMuteOn = w.findIndex((x) => x.dir === 'tx' && x.detail === 'mute-on');
      const idxPostOn65 = w.findIndex((x, i) => i > idxMuteOn && x.dir === 'tx' && x.type === 65);
      const idxRxMuteOn = w.findIndex((x, i) => i > idxPostOn65 && x.dir === 'rx' && x.detail === 'mute-66-on');
      const idxFirstSwitch = w.findIndex((x) => x.dir === 'tx' && x.detail === 'switch');
      const idxFirstSave = w.findIndex((x) => x.dir === 'tx' && x.type === 3);
      const idxLastSave = w.map((x, i) => (x.dir === 'tx' && x.type === 3 ? i : -1)).filter((i) => i >= 0).pop() ?? -1;
      const idxLastSaveAck = w.map((x, i) => (x.dir === 'rx' && x.detail === 'save-ack' ? i : -1)).filter((i) => i >= 0).pop() ?? -1;
      const idxDelete50 = w.findIndex((x) => x.dir === 'tx' && x.type === 50);
      const idxDeleteAck = w.findIndex((x, i) => i > idxDelete50 && x.dir === 'rx' && x.detail === 'delete-ack');
      const idxMuteOff = w.findIndex((x) => x.dir === 'tx' && x.detail === 'mute-off');
      const idxPostOff65 = w.findIndex((x, i) => i > idxMuteOff && x.dir === 'tx' && x.type === 65);
      const idxRxMuteOff = w.findIndex((x, i) => i > idxPostOff65 && x.dir === 'rx' && x.detail === 'mute-66-off');
      const muteOnWrites = w.filter((x) => x.dir === 'tx' && x.detail === 'mute-on').length;
      const muteOffWrites = w.filter((x) => x.dir === 'tx' && x.detail === 'mute-off').length;
      const save3Writes = w.filter((x) => x.dir === 'tx' && x.type === 3).length;
      const saveAcks = w.filter((x) => x.dir === 'rx' && x.detail === 'save-ack').length;
      const delete50Writes = w.filter((x) => x.dir === 'tx' && x.type === 50).length;
      const deleteAcks = w.filter((x) => x.dir === 'rx' && x.detail === 'delete-ack').length;

      check('Phase D2 + Astra P1-5 / P2-10 / R2 P2-7: selected-mode ack + exact RX/TX ordering & counts (type-66 ON before first switch; all save/delete acks before Mute OFF) + preset 1 omitted field-3 type-112 + cabSlot -1->1 warning + empty slot 3 delete + mismatch retry-once + zero bypassed type-137 + delayed pre-write type-66 ignored + report export + clean journal',
        modalChecks.hasRelinkWarn && modalChecks.slotsOff && modalChecks.expOff && modalChecks.hasBackupFirstBtn && modalChecks.fullStartDisabledBeforeAck
        && selectedDisabledBeforeAck === true
        && idxList >= 0 && idxLib > idxList && idxMuteOn > idxLib && idxPostOn65 > idxMuteOn && idxRxMuteOn > idxPostOn65
        && idxFirstSwitch > idxRxMuteOn && idxFirstSave > idxRxMuteOn && idxDelete50 > idxRxMuteOn
        && idxLastSaveAck > idxLastSave && idxMuteOff > idxLastSaveAck
        && idxDeleteAck > idxDelete50 && idxMuteOff > idxDeleteAck
        && idxPostOff65 > idxMuteOff && idxRxMuteOff > idxPostOff65
        && muteOnWrites === 1 && muteOffWrites === 1 && save3Writes === 3 && saveAcks === 3 && delete50Writes === 1 && deleteAcks === 1
        && reportInfo.state === 'DONE'
        && reportInfo.slot1Status === 'verified_with_warnings'
        && reportInfo.badFx.length === 0
        && reportInfo.slot3Empty === true
        && reportInfo.preset1Name === 'Restored One'
        && reportInfo.preset2Name === 'Restored Two'
        && reportInfo.curPreset === 2
        && reportInfo.muteOff === true
        && exportedReports.length >= 1
        && jAfterD2.journal === null,
        JSON.stringify({ modalChecks, selectedDisabledBeforeAck, wireOrder: { idxList, idxLib, idxMuteOn, idxPostOn65, idxRxMuteOn, idxFirstSwitch, idxFirstSave, idxLastSave, idxLastSaveAck, idxDelete50, idxDeleteAck, idxMuteOff, idxPostOff65, idxRxMuteOff, muteOnWrites, muteOffWrites, save3Writes, saveAcks, delete50Writes, deleteAcks }, reportState: reportInfo.state, slot1Status: reportInfo.slot1Status, exportedReports, jAfterD2 }));
    }

    // D3. Persistent mismatch reports exact diff list after at most 1 retry
    {
      await js('__demo.hooks.restoreMismatchAlways = { slot: 2, field: "amp.gain", delta: 12 }; 0');
      const misRes = await js(`__restore.runDirect(${JSON.stringify(seededBk.backupId)}, { mode: 'selected', selectedSlots: [2] }, { skipReportModal: true })`);
      await js('delete __demo.hooks.restoreMismatchAlways; 0');
      const s2 = misRes && misRes.slotOutcomes && misRes.slotOutcomes.find((s) => s.number === 2);
      check('Phase D3: persistent mismatch retries once then reports mismatch with exact field diff list',
        misRes && misRes.state === 'PARTIAL' && s2 && s2.status === 'mismatch' && s2.retries === 1
        && Array.isArray(s2.diffs) && s2.diffs.some((d) => /Amp gain raw/i.test(d)),
        JSON.stringify({ state: misRes && misRes.state, s2 }));
    }

    // D3b. Unsaved edits reported around a switch, then "clean" again: the restore still switches and unmutes nothing more.
    for (const [hooks, what] of [['__demo.hooks.refusePreset = [4]; __demo.hooks.dirtyOnRefuse = true', 'a refused switch'], ['__demo.hooks.dirtyOnSwitch = [4]', 'a taken switch']]) {
      await js('__devDemo.store.muteOutput = false; __devDemo.emitSettings(); ' + hooks + '; 0');
      await settle();
      const from = await mark();
      const res = await js(`__restore.runDirect(${JSON.stringify(seededBk.backupId)}, { mode: 'selected', selectedSlots: [4, 5] }, { skipReportModal: true })`);
      const sw = (await txSince(from)).filter((x) => /^TX Preset change/.test(x)).map((x) => x.split(':')[0].slice(17));
      const muted = await js('__devDemo.store.muteOutput');
      await js('delete __demo.hooks.refusePreset; delete __demo.hooks.dirtyOnRefuse; delete __demo.hooks.dirtyOnSwitch; 0');
      check('Phase D3b: dirty then clean during ' + what + ' pauses the restore: no other preset, no return home, Mute stays ON',
        res && res.pauseState === 'dirty' && sw.join() === '4' && muted === true,
        JSON.stringify({ state: res && res.state, pauseState: res && res.pauseState, sw, muted }));
      const j = (await agentT.library.restoreJournalGet()).journal;
      if (j) await agentT.library.restoreJournalClear({ backupId: j.backupId, runToken: j.runToken });
      await js('__devDemo.store.muteOutput = false; __devDemo.emitSettings(); __restore.refreshRecoveryBanner(); 0');
      await js(`selectPreset(2).then(() => NanoLive.presetChange.result).then(() => { __demo.load(2); NanoLive.presetKnown(); state.presetDirty = false; render(); })`);
      await settle();
    }

    // D4. Settings unmute blocked during restore & immediately aborts restore with ZERO Mute OFF writes!
    {
      await js(`(() => {
        window.__phaseDMuteOffWrites = 0;
        window.__phaseDOrigWrite = state.c304.writeValueWithResponse;
        state.c304.writeValueWithResponse = async (bytes) => {
          const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
          // type 67 = 0x43, field 13 tag = 0x68, value 0 = 0x00
          if (u8.length >= 10 && u8[u8.length - 4] === 0x43 && u8.includes(0x68)) {
            const idx = u8.indexOf(0x68);
            if (u8[idx + 1] === 0x00) window.__phaseDMuteOffWrites++;
          }
          return window.__phaseDOrigWrite(bytes);
        };
      })()`);
      await js('__restore.setTiming({ demoStepDelayMs: 120, muteTimeoutMs: 600, presetTimeoutMs: 2000, listTimeoutMs: 3000 }); 0');
      const abortRunPromise = js(`__restore.runDirect(${JSON.stringify(seededBk.backupId)}, { mode: 'selected', selectedSlots: [1, 2, 4, 5] }, { skipReportModal: true })`);
      await waitFor('__restore.isBusy() && __devDemo.store.muteOutput === true', 5000);
      // Attempt to unmute from Settings while restore is actively running!
      const unmuteBlockedRet = await js('__dev.settings && __nanoAgentUI.ui.restoreBusy ? __dev.writeMonitorSetting("muteOutput", false) : "not-ready"');
      const abortRes = await abortRunPromise;
      const muteOffCount = await js(`(() => {
        const c = window.__phaseDMuteOffWrites || 0;
        if (window.__phaseDOrigWrite) { state.c304.writeValueWithResponse = window.__phaseDOrigWrite; delete window.__phaseDOrigWrite; }
        delete window.__phaseDMuteOffWrites;
        return { muteOffWrites: c, muteStillOn: __devDemo.store.muteOutput === true };
      })()`);
      const jAfterAbort = await agentT.library.restoreJournalGet();
      // Clear journal + reset mute cleanly for next subtest
      if (jAfterAbort.journal) await agentT.library.restoreJournalClear({ backupId: jAfterAbort.journal.backupId, runToken: jAfterAbort.journal.runToken });
      await js('__devDemo.store.muteOutput = false; __devDemo.emitSettings(); __restore.refreshRecoveryBanner(); 0');

      check('Phase D4: Settings unmute attempt is blocked (ZERO Mute OFF writes), keeps Mute ON, aborts restore immediately, and preserves journal',
        unmuteBlockedRet === false
        && abortRes && abortRes.state === 'PAUSED_CANCELLED' && abortRes.pauseState === 'unmute_aborted'
        && muteOffCount.muteOffWrites === 0 && muteOffCount.muteStillOn === true
        && jAfterAbort.journal && jAfterAbort.journal.status === 'paused_cancelled',
        JSON.stringify({ unmuteBlockedRet, abortState: abortRes && abortRes.state, pauseState: abortRes && abortRes.pauseState, muteOffCount, jStatus: jAfterAbort.journal && jAfterAbort.journal.status }));
    }

    // D5. Mid-restore disconnect -> journal persisted -> reconnect does NOT auto-unmute/auto-resume -> explicit Resume Remaining AND Restore Mute & Stop!
    {
      await js('__demo.start(); 0');
      await waitFor(BOOTED);
      await settle();
      await js('__nanoAgentUI.setViewTab("editor"); __devDemo.store.muteOutput = false; __devDemo.emitSettings(); __restore.setTiming({ demoStepDelayMs: 120, muteTimeoutMs: 600, presetTimeoutMs: 2000, listTimeoutMs: 3000 }); 0');
      const discRunPromise = js(`__restore.runDirect(${JSON.stringify(seededBk.backupId)}, { mode: 'selected', selectedSlots: [1, 2, 4, 5] }, { skipReportModal: true })`);
      await waitFor('!!document.querySelector(\'[data-fk="restore-progress-count"]\') && /^([1-3]) \\//.test(document.querySelector(\'[data-fk="restore-progress-count"]\').textContent || "")', 8000);
      await js('__demo.stop(); 0');
      const discRes = await discRunPromise;
      await waitFor('document.getElementById("restoreRecoveryNotice").hidden === false', 4000);

      const discBanner = await js('({ hidden: document.getElementById("restoreRecoveryNotice").hidden, text: document.querySelector(\'[data-fk="restore-recovery-text"]\').textContent, resumeDisabled: document.getElementById("restoreRecoveryResume").disabled, stopDisabled: document.getElementById("restoreRecoveryStop").disabled })');
      const jOnDisk = (await agentT.library.restoreJournalGet()).journal;

      // Reconnect demo pedal (with Mute still ON as on physical hardware) -> MUST NOT auto-resume or auto-unmute!
      await js('__devDemo.store.muteOutput = true; __demo.start(); 0');
      await waitFor(BOOTED);
      await settle();
      await js('__devDemo.emitSettings(); 0');
      await waitFor('document.getElementById("restoreRecoveryResume").disabled === false && document.getElementById("restoreRecoveryStop").disabled === false', 5000);
      const afterReconnect = await js('({ muteStillOn: __devDemo.store.muteOutput === true, busy: __restore.isBusy(), bannerVisible: !document.getElementById("restoreRecoveryNotice").hidden })');

      // Explicit Resume Remaining!
      await js('__restore.setTiming({ demoStepDelayMs: 15, muteTimeoutMs: 600, presetTimeoutMs: 2000, listTimeoutMs: 3000 }); 0');
      await click('[data-fk="restore-recovery-resume"]');
      await waitFor('!!document.querySelector(\'[data-fk="restore-report-modal"]\')', 15000);
      await click('.modal-bg .modal .row button.primary');
      await waitFor('document.getElementById("restoreRecoveryNotice").hidden === true', 4000);
      const afterResume = await js('({ muteOff: __devDemo.store.muteOutput === false, bannerHidden: document.getElementById("restoreRecoveryNotice").hidden, p5Name: state.presetNames.get(5) })');
      const jAfterResume = (await agentT.library.restoreJournalGet()).journal;

      check('Phase D5a: mid-restore disconnect persists journal; reconnect does NOT auto-unmute/auto-resume; explicit Resume Remaining finishes remaining slots, restores Mute OFF, and clears journal',
        discRes && discRes.state === 'PAUSED_DISCONNECTED'
        && discBanner.hidden === false && /Restore paused/i.test(discBanner.text) && discBanner.resumeDisabled === true && discBanner.stopDisabled === true
        && jOnDisk && jOnDisk.status === 'paused_disconnected' && jOnDisk.pendingSlots.length > 0
        && afterReconnect.muteStillOn === true && afterReconnect.busy === false && afterReconnect.bannerVisible === true
        && afterResume.muteOff === true && afterResume.bannerHidden === true && afterResume.p5Name === 'Restored Five'
        && jAfterResume === null,
        JSON.stringify({ discState: discRes && discRes.state, discBanner, afterReconnect, afterResume, jAfterResume }));

      // D5b. Explicit Restore Mute & Stop + Unknown originalMuteOutput (disabled & ZERO mute writes) + Stale runToken cannot clear newer journal!
      const stopTok = 'r_222233334444555566667777';
      const gotBk = await agentT.library.backupGet({ backupId: seededBk.backupId });
      await agentT.library.restoreJournalWrite({
        backupId: seededBk.backupId,
        runToken: stopTok,
        create: true,
        journal: {
          backupSha256: gotBk.manifest.backupSha256,
          status: 'paused_disconnected',
          mode: 'selected',
          originPreset: 2,
          originalMuteOutput: false,
          muteWasForcedOn: true,
          targetSlots: [1, 2],
          pendingSlots: [2],
          currentSlot: 2,
          completedSlots: { 1: { status: 'verified', name: 'Restored One', warnings: [], diffs: [], error: null } },
        },
      });
      await js('__devDemo.store.muteOutput = true; __devDemo.emitSettings(); __restore.refreshRecoveryBanner(); 0');
      await waitFor('document.getElementById("restoreRecoveryStop").disabled === false', 4000);
      await click('[data-fk="restore-recovery-stop"]');
      await waitFor('document.getElementById("restoreRecoveryNotice").hidden === true', 5000);
      const afterStop = await js('({ muteOff: __devDemo.store.muteOutput === false, bannerHidden: document.getElementById("restoreRecoveryNotice").hidden })');
      const jAfterStop = (await agentT.library.restoreJournalGet()).journal;

      // Unknown originalMuteOutput: null -> Restore Mute & Stop button MUST be disabled (ZERO mute writes)!
      const unkTok = 'r_333344445555666677778888';
      await agentT.library.restoreJournalWrite({
        backupId: seededBk.backupId,
        runToken: unkTok,
        create: true,
        journal: {
          backupSha256: gotBk.manifest.backupSha256,
          status: 'paused_disconnected',
          mode: 'selected',
          originPreset: 2,
          originalMuteOutput: null,
          muteWasForcedOn: true,
          targetSlots: [1, 2],
          pendingSlots: [2],
          currentSlot: 2,
          completedSlots: {},
        },
      });
      await js('__devDemo.store.muteOutput = true; __devDemo.emitSettings(); __restore.refreshRecoveryBanner(); 0');
      await waitFor('document.getElementById("restoreRecoveryNotice").hidden === false', 4000);
      const unkBanner = await js('({ stopDisabled: document.getElementById("restoreRecoveryStop").disabled, stopText: document.getElementById("restoreRecoveryStop").textContent, muteStillOn: __devDemo.store.muteOutput === true })');

      // Stale banner identity protection: replace journal on disk with a newer runToken while banner still holds unkTok,
      // then click Dismiss -> newer journal MUST be preserved!
      const newerTok = 'r_999988887777666655554444';
      await agentT.library.restoreJournalClear({ backupId: seededBk.backupId, runToken: unkTok });
      await agentT.library.restoreJournalWrite({
        backupId: seededBk.backupId,
        runToken: newerTok,
        create: true,
        journal: {
          backupSha256: gotBk.manifest.backupSha256,
          status: 'paused_disconnected',
          mode: 'selected',
          originPreset: 2,
          originalMuteOutput: false,
          muteWasForcedOn: true,
          targetSlots: [4, 5],
          pendingSlots: [5],
          currentSlot: 5,
          completedSlots: {},
        },
      });
      await click('[data-fk="restore-recovery-dismiss"]');
      await sleep(200);
      const jPreserved = (await agentT.library.restoreJournalGet()).journal;
      // Clean up newer journal
      await agentT.library.restoreJournalClear({ backupId: seededBk.backupId, runToken: newerTok });
      await js('__devDemo.store.muteOutput = false; __devDemo.emitSettings(); __restore.refreshRecoveryBanner(); 0');

      check('Phase D5b: Restore Mute & Stop restores OFF and clears journal; unknown originalMuteOutput disables Stop (ZERO writes); stale banner cannot clear newer journal',
        afterStop.muteOff === true && afterStop.bannerHidden === true && jAfterStop === null
        && unkBanner.stopDisabled === true && /Check Mute in Settings/i.test(unkBanner.stopText) && unkBanner.muteStillOn === true
        && jPreserved && jPreserved.runToken === newerTok,
        JSON.stringify({ afterStop, jAfterStop, unkBanner, jPreserved: jPreserved && jPreserved.runToken }));
    }

    // D6 + Astra P0-4 / P2-10: Zero wire-level OFF writes on deleted/empty origin AND on stale Stop banner!
    {
      // Make preset 3 active and used on demo, then restore slots [1, 3] where 3 is empty in backup -> origin 3 is deleted -> ZERO wire-level Mute OFF writes!
      await js('__demo.start(); 0');
      await waitFor(BOOTED);
      await settle();
      await js(`(() => {
        window.__phaseD6MuteOffWrites = 0;
        window.__phaseD6OrigWrite = state.c304.writeValueWithResponse;
        state.c304.writeValueWithResponse = async (bytes) => {
          const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
          if (u8.length >= 10 && u8[u8.length - 4] === 0x43 && u8.includes(0x68) && u8[u8.indexOf(0x68) + 1] === 0x00) {
            window.__phaseD6MuteOffWrites++;
          }
          return window.__phaseD6OrigWrite(bytes);
        };
      })()`);
      await js('selectPreset(3).then(() => __demo.load(3)); NanoLive.presetKnown(); state.presetDirty = false; __devDemo.store.muteOutput = false; __devDemo.emitSettings(); 0');
      const delOrigRes = await js(`__restore.runDirect(${JSON.stringify(seededBk.backupId)}, { mode: 'selected', selectedSlots: [1, 3] }, { skipReportModal: true })`);
      const d6Wire = await js(`(() => {
        const c = window.__phaseD6MuteOffWrites || 0;
        if (window.__phaseD6OrigWrite) { state.c304.writeValueWithResponse = window.__phaseD6OrigWrite; delete window.__phaseD6OrigWrite; }
        delete window.__phaseD6MuteOffWrites;
        return { muteOffWireWrites: c, muteStillOn: __devDemo.store.muteOutput === true };
      })()`);
      const jDelOrig = (await agentT.library.restoreJournalGet()).journal;
      if (jDelOrig) await agentT.library.restoreJournalClear({ backupId: jDelOrig.backupId, runToken: jDelOrig.runToken });

      // Astra P0 (4): Stale "Restore Mute & Stop" banner MUST validate journal identity BEFORE sending ANY Mute OFF wire frame!
      const gotBk6 = await agentT.library.backupGet({ backupId: seededBk.backupId });
      const staleTok = 'r_101010101010101010101010';
      const freshTok = 'r_202020202020202020202020';
      await agentT.library.restoreJournalWrite({
        backupId: seededBk.backupId,
        runToken: staleTok,
        create: true,
        journal: { backupSha256: gotBk6.manifest.backupSha256, status: 'paused_disconnected', mode: 'selected', originPreset: 2, originalMuteOutput: false, muteWasForcedOn: true, targetSlots: [1, 2], pendingSlots: [2] },
      });
      await js('__devDemo.store.muteOutput = true; __devDemo.emitSettings(); __restore.refreshRecoveryBanner(); 0');
      await waitFor('document.getElementById("restoreRecoveryStop").disabled === false', 4000);
      // Replace journal on disk with freshTok while UI banner still holds staleTok!
      await agentT.library.restoreJournalClear({ backupId: seededBk.backupId, runToken: staleTok });
      await agentT.library.restoreJournalWrite({
        backupId: seededBk.backupId,
        runToken: freshTok,
        create: true,
        journal: { backupSha256: gotBk6.manifest.backupSha256, status: 'paused_disconnected', mode: 'selected', originPreset: 2, originalMuteOutput: false, muteWasForcedOn: true, targetSlots: [4, 5], pendingSlots: [5] },
      });
      await js(`(() => {
        window.__staleStopOffWrites = 0;
        window.__staleStopOrigWrite = state.c304.writeValueWithResponse;
        state.c304.writeValueWithResponse = async (bytes) => {
          const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
          if (u8.length >= 10 && u8[u8.length - 4] === 0x43 && u8.includes(0x68) && u8[u8.indexOf(0x68) + 1] === 0x00) {
            window.__staleStopOffWrites++;
          }
          return window.__staleStopOrigWrite(bytes);
        };
      })()`);
      await click('[data-fk="restore-recovery-stop"]');
      await sleep(250);
      const staleStopCheck = await js(`(() => {
        const c = window.__staleStopOffWrites || 0;
        if (window.__staleStopOrigWrite) { state.c304.writeValueWithResponse = window.__staleStopOrigWrite; delete window.__staleStopOrigWrite; }
        delete window.__staleStopOffWrites;
        return { muteOffWireWrites: c, muteStillOn: __devDemo.store.muteOutput === true };
      })()`);
      const jFreshKept = (await agentT.library.restoreJournalGet()).journal;
      await agentT.library.restoreJournalClear({ backupId: seededBk.backupId, runToken: freshTok });
      await js('__devDemo.store.muteOutput = false; __devDemo.emitSettings(); __restore.refreshRecoveryBanner(); __restore.setTiming({}); 0');

      check('Phase D6 + Astra P0-4 / P2-10: deleted/empty origin & stale Stop banner send EXACTLY ZERO Mute OFF wire frames and preserve journal',
        delOrigRes && delOrigRes.originSkippedEmpty === true && delOrigRes.originVerified === false && delOrigRes.muteRestored === false
        && d6Wire.muteOffWireWrites === 0 && d6Wire.muteStillOn === true
        && jDelOrig && jDelOrig.status === 'mute_unrestored'
        && staleStopCheck.muteOffWireWrites === 0 && staleStopCheck.muteStillOn === true
        && jFreshKept && jFreshKept.runToken === freshTok,
        JSON.stringify({ delOrigRes: delOrigRes && { state: delOrigRes.state, originSkippedEmpty: delOrigRes.originSkippedEmpty, muteRestored: delOrigRes.muteRestored }, d6Wire, jStatus: jDelOrig && jDelOrig.status, staleStopCheck, jFreshTok: jFreshKept && jFreshKept.runToken }));
    }

    // D7. Astra P0-1/2/3 & P1-7 live UX regressions:
    //     (a) later unsolicited type-66 OFF clears latched mute & aborts mid-restore;
    //     (b) switch retry aborts without clearing dirty edits;
    //     (c) cleanup originVerifyPresetMismatch blocks Mute OFF wire writes;
    //     (d) ambiguous save reply preserves state.presetDirty!
    {
      await js('__demo.start(); 0');
      await waitFor(BOOTED);
      await settle();
      await js('__devDemo.store.muteOutput = false; __devDemo.emitSettings(); __restore.setTiming({ demoStepDelayMs: 120, muteTimeoutMs: 600, presetTimeoutMs: 2000, listTimeoutMs: 3000 }); 0');

      // (a) Unsolicited type-66 OFF during restore aborts before remaining slots!
      const p01Promise = js(`__restore.runDirect(${JSON.stringify(seededBk.backupId)}, { mode: 'selected', selectedSlots: [1, 2, 4, 5] }, { skipReportModal: true })`);
      await waitFor('__restore.isBusy() && __devDemo.store.muteOutput === true && window.__dev && window.__dev.restoreMuteConfirmedOn === true', 5000);
      await js('__devDemo.store.muteOutput = false; __devDemo.emitSettings(); 0');
      const p01Res = await p01Promise;
      const j01 = (await agentT.library.restoreJournalGet()).journal;
      if (j01) await agentT.library.restoreJournalClear({ backupId: j01.backupId, runToken: j01.runToken });

      // (b) Switch retry aborts without clearing dirty edits!
      await js('__devDemo.store.muteOutput = false; __devDemo.emitSettings(); __restore.setTiming({ demoStepDelayMs: 15, muteTimeoutMs: 600, presetTimeoutMs: 2000, listTimeoutMs: 3000 }); 0');
      await js('selectPreset(2).then(() => __demo.load(2)); NanoLive.presetKnown(); state.presetDirty = false; __demo.hooks.failRestoreLoad = 4; __demo.hooks.onFailRestoreLoadAttempt = () => { state.presetDirty = true; }; 0');
      const p02Res = await js(`__restore.runDirect(${JSON.stringify(seededBk.backupId)}, { mode: 'selected', selectedSlots: [4] }, { skipReportModal: true })`);
      const p02DirtyStillTrue = await js('state.presetDirty === true');
      await js('delete __demo.hooks.failRestoreLoad; delete __demo.hooks.onFailRestoreLoadAttempt; state.presetDirty = false; 0');
      const j02 = (await agentT.library.restoreJournalGet()).journal;
      if (j02) await agentT.library.restoreJournalClear({ backupId: j02.backupId, runToken: j02.runToken });

      // (c) Cleanup originVerifyPresetMismatch blocks Mute OFF wire writes!
      await js('__devDemo.store.muteOutput = false; __devDemo.emitSettings(); __demo.hooks.originVerifyPresetMismatch = true; 0');
      const p03Res = await js(`__restore.runDirect(${JSON.stringify(seededBk.backupId)}, { mode: 'selected', selectedSlots: [2] }, { skipReportModal: true })`);
      const p03MuteStillOn = await js('__devDemo.store.muteOutput === true');
      await js('delete __demo.hooks.originVerifyPresetMismatch; 0');
      const j03 = (await agentT.library.restoreJournalGet()).journal;
      if (j03) await agentT.library.restoreJournalClear({ backupId: j03.backupId, runToken: j03.runToken });

      // (d) Ambiguous save reply (type-112 omitting field 3 for slot 2, no store) fails slot and preserves dirty state!
      await js('__devDemo.store.muteOutput = false; __devDemo.emitSettings(); __demo.hooks.saveReply = "ambiguous_no_store"; __restore.setTiming({ demoStepDelayMs: 15, muteTimeoutMs: 600, presetTimeoutMs: 1200, listTimeoutMs: 1200 }); 0');
      const p17Res = await js(`__restore.runDirect(${JSON.stringify(seededBk.backupId)}, { mode: 'selected', selectedSlots: [2] }, { skipReportModal: true })`);
      const p17DirtyPreserved = await js('state.presetDirty === true');
      await js('delete __demo.hooks.saveReply; state.presetDirty = false; __devDemo.store.muteOutput = false; __devDemo.emitSettings(); __restore.refreshRecoveryBanner(); __restore.setTiming({}); 0');
      const j17 = (await agentT.library.restoreJournalGet()).journal;
      if (j17) await agentT.library.restoreJournalClear({ backupId: j17.backupId, runToken: j17.runToken });

      // (e) P1-5: uploadLocalIr MUST run full preflight BEFORE any transfer write (refuse when dirty!)
      await js('state.presetDirty = true; 0');
      const irDirtyPromise = js(`__restore.uploadLocalIr({ name: 'Missing IR', localIr: { md5: '0123456789abcdef0123456789abcdef', filename: 'missing.wav', bytesLength: 1024 } })`);
      await waitFor('!!document.querySelector(\'[data-fk="restore-blocked-modal"]\')', 4000);
      const irBlockedCode = await js('document.querySelector(\'[data-fk="restore-blocked-modal"]\')?.dataset.code || ""');
      await click('.modal-bg .modal .row button.primary');
      await waitFor('!document.querySelector(".modal-bg")', 4000);
      const irDirtyRes = await irDirtyPromise;
      await js('state.presetDirty = false; 0');

      check('Phase D7 (Astra P0-1/2/3 & P1-5/7): unsolicited OFF aborts mid-restore, dirty switch retry does not clear edits, origin mismatch keeps Mute ON, ambiguous save preserves dirty state, local IR upload enforces preflight',
        p01Res && !p01Res.ok && p01Res.pauseState === 'mute_lost' && p01Res.completedCount < 4
        && p02Res && !p02Res.ok && p02DirtyStillTrue === true
        && p03Res && p03Res.originVerified === false && p03Res.muteRestored === false && p03MuteStillOn === true && j03 && j03.status === 'mute_unrestored'
        && p17Res && !p17Res.ok && p17DirtyPreserved === true
        && irDirtyRes === false && irBlockedCode === 'dirty',
        JSON.stringify({ p01: p01Res && { pauseState: p01Res.pauseState, completedCount: p01Res.completedCount }, p02: { ok: p02Res && p02Res.ok, p02DirtyStillTrue }, p03: { originVerified: p03Res && p03Res.originVerified, p03MuteStillOn }, p17: { ok: p17Res && p17Res.ok, p17DirtyPreserved }, irDirtyRes, irBlockedCode }));
    }

    // D8. Astra Round-2 live UX regressions:
    //     (a) P0-1: dirty edit arriving during reloadAndReadBackPreset's metadata await blocks selectPreset & preserves dirty!
    //     (b) P0-2: live buildImportEnv closure stops subsequent writes immediately after mid-step Mute OFF!
    //     (c) P0-3: non-unanimous raw origin replies [other, origin] fail closed with ZERO Mute OFF writes!
    //     (d) P0-4: replacing journal during Restore Mute & Stop attempt-1 timeout blocks retry-2 Mute OFF write!
    //     (e) P1-5: failed cab mic write during restoreSlots fails cab slot and returns PARTIAL (never DONE)!
    {
      await js('__demo.start(); 0');
      await waitFor(BOOTED);
      await settle();

      // (a) P0-1: inject dirty edit during post-save metadata read in reloadAndReadBackPreset -> selectPreset MUST NOT run!
      await js(`(() => {
        __devDemo.store.muteOutput = false; __devDemo.emitSettings();
        __restore.setTiming({ demoStepDelayMs: 15, muteTimeoutMs: 600, presetTimeoutMs: 2000, listTimeoutMs: 3000 });
        window.__d8aSaves = 0;
        window.__d8aPostSaveSwitches = 0;
        window.__d8aOrigWrite = state.c304.writeValueWithResponse;
        state.c304.writeValueWithResponse = async (bytes) => {
          const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
          const type = u8.length >= 6 && (u8[1] & 0xC0) === 0xC0 ? u8[u8.length - 4] : -1;
          if (type === 3) window.__d8aSaves++;
          else if (type === 1 && u8.length === 8 && u8[3] === 0x03 && window.__d8aSaves >= 1) {
            // Intervening dirty edit arrives DURING reloadAndReadBackPreset's metadata list read!
            setTimeout(() => { state.presetDirty = true; }, 5);
          } else if (type === 29 && window.__d8aSaves >= 1) {
            window.__d8aPostSaveSwitches++;
          }
          return window.__d8aOrigWrite(bytes);
        };
      })()`);
      const d8aRes = await js(`__restore.runDirect(${JSON.stringify(seededBk.backupId)}, { mode: 'selected', selectedSlots: [2] }, { skipReportModal: true })`);
      const d8aCheck = await js(`(() => {
        const sw = window.__d8aPostSaveSwitches || 0;
        if (window.__d8aOrigWrite) { state.c304.writeValueWithResponse = window.__d8aOrigWrite; delete window.__d8aOrigWrite; }
        delete window.__d8aSaves; delete window.__d8aPostSaveSwitches;
        const dirty = state.presetDirty === true;
        state.presetDirty = false;
        return { postSaveSwitches: sw, dirtyPreserved: dirty };
      })()`);
      const j8a = (await agentT.library.restoreJournalGet()).journal;
      if (j8a) await agentT.library.restoreJournalClear({ backupId: j8a.backupId, runToken: j8a.runToken });

      // (b) P0-2: mid-step Mute OFF on first amp write stops ALL subsequent apply writes on live buildImportEnv closure!
      await js(`(() => {
        __devDemo.store.muteOutput = false; __devDemo.emitSettings();
        window.__d8bMutedDropped = false;
        window.__d8bWritesAfterDrop = 0;
        window.__d8bOrigWrite = state.c304.writeValueWithResponse;
        state.c304.writeValueWithResponse = async (bytes) => {
          const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
          const type = u8.length >= 6 && (u8[1] & 0xC0) === 0xC0 ? u8[u8.length - 4] : -1;
          if (window.__d8bMutedDropped) {
            // No amp (26), cab (94), FX (136/99/31), or save (3) writes may go out after mute dropped!
            if ([26, 94, 136, 99, 31, 3].includes(type)) window.__d8bWritesAfterDrop++;
          } else if (type === 26) {
            // Drop Mute to OFF right on the first amp write inside applyPresetPlan!
            window.__d8bMutedDropped = true;
            __devDemo.store.muteOutput = false;
            __devDemo.emitSettings();
          }
          return window.__d8bOrigWrite(bytes);
        };
      })()`);
      const d8bRes = await js(`__restore.runDirect(${JSON.stringify(seededBk.backupId)}, { mode: 'selected', selectedSlots: [2] }, { skipReportModal: true })`);
      const d8bCheck = await js(`(() => {
        const afterDrop = window.__d8bWritesAfterDrop || 0;
        const dropped = Boolean(window.__d8bMutedDropped);
        if (window.__d8bOrigWrite) { state.c304.writeValueWithResponse = window.__d8bOrigWrite; delete window.__d8bOrigWrite; }
        delete window.__d8bMutedDropped; delete window.__d8bWritesAfterDrop;
        state.presetDirty = false;
        return { dropped, writesAfterDrop: afterDrop };
      })()`);
      const j8b = (await agentT.library.restoreJournalGet()).journal;
      if (j8b) await agentT.library.restoreJournalClear({ backupId: j8b.backupId, runToken: j8b.runToken });

      // (c) R3 P0-2 + Test (6): Exercise ACTUAL raw protobuf state replies through parseBufferedCurrentState():
      //     (c1) conflicting raw reply (preset 5) followed by origin (preset 2) fails closed (ZERO Mute OFF writes);
      //     (c2) >64 raw replies (evicting buffer entries) ALSO fails closed (ZERO Mute OFF writes)!
      await js('__demo.start(); 0');
      await waitFor(BOOTED);
      await settle();
      await js(`(() => {
        __devDemo.store.muteOutput = false; __devDemo.emitSettings();
        __restore.setTiming({ demoStepDelayMs: 15, muteTimeoutMs: 600, presetTimeoutMs: 2000, listTimeoutMs: 3000 });
        __demo.hooks.onOriginVerifyRawInject = () => {
          // Real raw protobuf field 13 = presetIndex: preset 5 (4), then preset 2 (1)
          state.stateBytes = [0x68, 0x04];
          window.parseBufferedCurrentState();
          state.stateBytes = [0x68, 0x01];
          window.parseBufferedCurrentState();
          state.stateBytes = [];
          state.selectedPreset = 2;
        };
      })()`);
      const d8cRes = await js(`__restore.runDirect(${JSON.stringify(seededBk.backupId)}, { mode: 'selected', selectedSlots: [2] }, { skipReportModal: true })`);
      const d8cMuteStillOn = await js('__devDemo.store.muteOutput === true');
      await js('delete __demo.hooks.onOriginVerifyRawInject; 0');
      const j8c = (await agentT.library.restoreJournalGet()).journal;
      if (j8c) await agentT.library.restoreJournalClear({ backupId: j8c.backupId, runToken: j8c.runToken });

      // (c2) >64 raw replies during origin verify -> buffer eviction MUST fail closed!
      await js('__demo.start(); 0');
      await waitFor(BOOTED);
      await settle();
      await js(`(() => {
        __devDemo.store.muteOutput = false; __devDemo.emitSettings();
        __restore.setTiming({ demoStepDelayMs: 15, muteTimeoutMs: 600, presetTimeoutMs: 2000, listTimeoutMs: 3000 });
        __demo.hooks.onOriginVerifyRawInject = () => {
          // First reply conflicts (preset 5), then 65 replies for preset 2 evict the conflicting entry from the 64-slot ring!
          state.stateBytes = [0x68, 0x04];
          window.parseBufferedCurrentState();
          for (let k = 0; k < 65; k++) {
            state.stateBytes = [0x68, 0x01];
            window.parseBufferedCurrentState();
          }
          state.stateBytes = [];
          state.selectedPreset = 2;
        };
      })()`);
      const d8c2Res = await js(`__restore.runDirect(${JSON.stringify(seededBk.backupId)}, { mode: 'selected', selectedSlots: [2] }, { skipReportModal: true })`);
      const d8c2MuteStillOn = await js('__devDemo.store.muteOutput === true');
      await js('delete __demo.hooks.onOriginVerifyRawInject; 0');
      const j8c2 = (await agentT.library.restoreJournalGet()).journal;
      if (j8c2) await agentT.library.restoreJournalClear({ backupId: j8c2.backupId, runToken: j8c2.runToken });

      // (d) P0-4: replacing journal on disk DURING Restore Mute & Stop attempt-1 timeout blocks retry-2 OFF write!
      const gotBk8 = await agentT.library.backupGet({ backupId: seededBk.backupId });
      const tokA = 'r_aaaa1111bbbb2222cccc3333';
      const tokB = 'r_dddd4444eeee5555ffff6666';
      await agentT.library.restoreJournalWrite({
        backupId: seededBk.backupId,
        runToken: tokA,
        create: true,
        journal: { backupSha256: gotBk8.manifest.backupSha256, status: 'paused_disconnected', mode: 'selected', originPreset: 2, originalMuteOutput: false, muteWasForcedOn: true, targetSlots: [1, 2], pendingSlots: [2] },
      });
      await js('__devDemo.store.muteOutput = true; __devDemo.emitSettings(); __restore.setTiming({ muteTimeoutMs: 350 }); __restore.refreshRecoveryBanner()');
      await waitFor('!document.getElementById("restoreRecoveryNotice").hidden && !document.getElementById("restoreRecoveryStop").disabled && document.getElementById("restoreRecoveryStop").getBoundingClientRect().width > 0', 4000);
      await sleep(80);
      // Drop settings replies so attempt 1 times out, count OFF writes, and swap journal during attempt-1 wait!
      await js(`(() => {
        window.__d8dOffWrites = 0;
        window.__d8dOrigWrite = state.c304.writeValueWithResponse;
        __demo.hooks.dropDeviceSettings = true;
        state.c304.writeValueWithResponse = async (bytes) => {
          const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
          if (u8.length >= 10 && u8[u8.length - 4] === 0x43 && u8.includes(0x68) && u8[u8.indexOf(0x68) + 1] === 0x00) {
            window.__d8dOffWrites++;
          }
          return window.__d8dOrigWrite(bytes);
        };
      })()`);
      await click('[data-fk="restore-recovery-stop"]');
      await waitFor('window.__d8dOffWrites >= 1', 3000);
      // Swap journal on disk to tokB BEFORE attempt 1 finishes timing out (350ms)!
      await agentT.library.restoreJournalClear({ backupId: seededBk.backupId, runToken: tokA });
      await agentT.library.restoreJournalWrite({
        backupId: seededBk.backupId,
        runToken: tokB,
        create: true,
        journal: { backupSha256: gotBk8.manifest.backupSha256, status: 'paused_disconnected', mode: 'selected', originPreset: 2, originalMuteOutput: false, muteWasForcedOn: true, targetSlots: [4, 5], pendingSlots: [5] },
      });
      await sleep(700);
      const d8dCheck = await js(`(() => {
        const c = window.__d8dOffWrites || 0;
        delete __demo.hooks.dropDeviceSettings;
        if (window.__d8dOrigWrite) { state.c304.writeValueWithResponse = window.__d8dOrigWrite; delete window.__d8dOrigWrite; }
        delete window.__d8dOffWrites;
        return { offWrites: c };
      })()`);
      const j8dKept = (await agentT.library.restoreJournalGet()).journal;
      await agentT.library.restoreJournalClear({ backupId: seededBk.backupId, runToken: tokB });

      // (e) P1-5: failed cab mic write during restoreSlots marks cab slot failed and returns PARTIAL (never DONE)!
      await js('__demo.start(); 0');
      await waitFor(BOOTED);
      await settle();
      await js(`(() => {
        __devDemo.store.muteOutput = false; __devDemo.emitSettings();
        __restore.setTiming({ demoStepDelayMs: 15, muteTimeoutMs: 600, presetTimeoutMs: 2000, listTimeoutMs: 3000 });
        __demo.hooks.refuseWrite = 'Cab mic/position';
      })()`);
      const d8eRes = await js(`__restore.runDirect(${JSON.stringify(seededBk.backupId)}, { mode: 'selected', selectedSlots: [2], restoreSlots: true }, { skipReportModal: true })`);
      await js('delete __demo.hooks.refuseWrite; __devDemo.store.muteOutput = false; __devDemo.emitSettings(); __restore.refreshRecoveryBanner(); __restore.setTiming({}); 0');
      const j8e = (await agentT.library.restoreJournalGet()).journal;
      if (j8e) await agentT.library.restoreJournalClear({ backupId: j8e.backupId, runToken: j8e.runToken });

      // (f) R3 P0-1 & P1-4:
      //     (f1) Stop claims exclusive recovery lock synchronously (Resume blocked during journalVerify) AND pins ui.links
      //          so a reconnect during journalVerify sends ZERO Mute OFF writes!
      //     (f2) Dismiss & Stop keep banner visible when journalClear returns { ok: false }!
      await js('__demo.start(); 0');
      await waitFor(BOOTED);
      await settle();
      const tokF = 'r_f1f1f1f1f2f2f2f2f3f3f3f3';
      await agentT.library.restoreJournalWrite({
        backupId: seededBk.backupId,
        runToken: tokF,
        create: true,
        journal: { backupSha256: gotBk8.manifest.backupSha256, status: 'paused_disconnected', mode: 'selected', originPreset: 2, originalMuteOutput: false, muteWasForcedOn: true, targetSlots: [1, 2], pendingSlots: [2] },
      });
      await js('__devDemo.store.muteOutput = true; __devDemo.emitSettings(); __restore.refreshRecoveryBanner()');
      await waitFor('!document.getElementById("restoreRecoveryNotice").hidden && !document.getElementById("restoreRecoveryStop").disabled && document.getElementById("restoreRecoveryStop").getBoundingClientRect().width > 0', 4000);
      await sleep(80);
      // Wrap storage with delayed journalVerify to test synchronous overlap lock + link bump during verify!
      const d8f1 = await js(`(async () => {
        const real = __restore.getStorage();
        let releaseVerify = null;
        let verifyStarted = false;
        let offWrites = 0;
        const origWrite = state.c304.writeValueWithResponse;
        state.c304.writeValueWithResponse = async (bytes) => {
          const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
          if (u8.length >= 10 && u8[u8.length - 4] === 0x43 && u8.includes(0x68) && u8[u8.indexOf(0x68) + 1] === 0x00) offWrites++;
          return origWrite(bytes);
        };
        __restore.setStorage({
          ...real,
          journalVerify: (arg) => new Promise((resolve) => {
            verifyStarted = true;
            releaseVerify = () => real.journalVerify(arg).then(resolve);
          }),
        });
        document.getElementById('restoreRecoveryStop').click();
        await new Promise((r) => setTimeout(r, 30));
        const resumeDisabledWhileVerifying = document.getElementById('restoreRecoveryResume').disabled === true;
        const resumeOverlapRes = await __restore.resume(window.__ui.activeRestoreJournal, { skipReportModal: true });
        // Simulate pedal reconnect during journalVerify!
        window.__ui.links += 1;
        if (releaseVerify) releaseVerify();
        await new Promise((r) => setTimeout(r, 150));
        state.c304.writeValueWithResponse = origWrite;
        __restore.setStorage(null);
        return { verifyStarted, resumeDisabledWhileVerifying, overlapCode: resumeOverlapRes && resumeOverlapRes.code, offWrites, muteStillOn: __devDemo.store.muteOutput === true };
      })()`);

      // (f2) R4 P1 + R5 Test tighten: BOTH Stop AND Dismiss under simultaneous journalClear failure + journalGet failure/journalInvalid
      //      MUST explicitly invoke BOTH journalClear AND journalGet AND keep the recovery banner visible & activeRestoreJournal intact!
      const d8f2 = await js(`(async () => {
        const real = __restore.getStorage();
        // (f2a) Stop: Mute OFF confirms, journalClear fails, follow-up journalGet returns ok:false -> banner stays visible!
        __devDemo.store.muteOutput = true; __devDemo.emitSettings();
        await __restore.refreshRecoveryBanner();
        let stopClearCalls = 0, stopGetCalls = 0;
        let stopGetDone; const stopGetP = new Promise((r) => { stopGetDone = r; });
        __restore.setStorage({
          ...real,
          journalClear: async () => { stopClearCalls++; return { ok: false, error: 'Simulated EACCES on Stop clear' }; },
          journalGet: async () => { stopGetCalls++; stopGetDone(); return { ok: false, error: 'Simulated EIO on Stop follow-up journalGet' }; },
        });
        document.getElementById('restoreRecoveryStop').click();
        await Promise.race([stopGetP, new Promise((r) => setTimeout(r, 2000))]);
        await new Promise((r) => setTimeout(r, 80));
        const stopBannerVisible = document.getElementById('restoreRecoveryNotice').hidden === false;
        const stopJournalActive = Boolean(window.__ui.activeRestoreJournal && window.__ui.activeRestoreJournal.runToken === ${JSON.stringify(tokF)});

        // (f2b) Dismiss: journalClear fails, follow-up journalGet returns journalInvalid:true -> banner stays visible!
        let dismissClearCalls = 0, dismissGetCalls = 0;
        let dismissGetDone; const dismissGetP = new Promise((r) => { dismissGetDone = r; });
        __restore.setStorage({
          ...real,
          journalClear: async () => { dismissClearCalls++; return { ok: false, error: 'Simulated EACCES on Dismiss clear' }; },
          journalGet: async () => { dismissGetCalls++; dismissGetDone(); return { ok: true, journal: null, journalInvalid: true, error: 'Corrupt restore-journal.json' }; },
        });
        document.getElementById('restoreRecoveryDismiss').click();
        await Promise.race([dismissGetP, new Promise((r) => setTimeout(r, 2000))]);
        await new Promise((r) => setTimeout(r, 80));
        const dismissBannerVisible = document.getElementById('restoreRecoveryNotice').hidden === false;
        const dismissJournalActive = Boolean(window.__ui.activeRestoreJournal && window.__ui.activeRestoreJournal.runToken === ${JSON.stringify(tokF)});
        __restore.setStorage(null);
        window.__ui.restoreJournalError = '';
        window.__ui.restoreJournalStale = false;
        return { stopClearCalls, stopGetCalls, stopBannerVisible, stopJournalActive, dismissClearCalls, dismissGetCalls, dismissBannerVisible, dismissJournalActive };
      })()`);

      // (f3) R4 P0: Interrupted-backup recovery shares exclusive busy lock with restore Resume/Stop AND never passes fromRestore:true!
      const d8f3 = await js(`(async () => {
        window.__ui.interruptedBackup = { backupId: '2026-12-21-000001', originalMuteOutput: false, originPreset: 2 };
        __devDemo.store.muteOutput = true; __devDemo.emitSettings();
        __demo.hooks.dropDeviceSettings = true;
        __restore.setTiming({ muteTimeoutMs: 300 });
        __backup.setTiming({ muteTimeoutMs: 300 });
        await __restore.refreshRecoveryBanner();
        // Trigger backupRecoveryRestore -> claims shared restoreRecoveryBusy synchronously -> Resume MUST be blocked!
        document.getElementById('backupRecoveryRestore').click();
        await new Promise((r) => setTimeout(r, 30));
        const resumeDisabledDuringBackupRec = document.getElementById('restoreRecoveryResume').disabled === true;
        const resumeWhileBackupRec = await __restore.resume(window.__ui.activeRestoreJournal, { skipReportModal: true });
        await new Promise((r) => setTimeout(r, 750));
        delete __demo.hooks.dropDeviceSettings;
        // Also verify backupRecoveryRestore does NOT bypass writeMonitorSetting's restoreBusy guard (fromRestore:false)!
        window.__ui.interruptedBackup = { backupId: '2026-12-21-000001', originalMuteOutput: false, originPreset: 2 };
        __devDemo.store.muteOutput = true; __devDemo.emitSettings();
        let offDuringRestore = 0;
        const origWrite = state.c304.writeValueWithResponse;
        state.c304.writeValueWithResponse = async (bytes) => {
          const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
          if (u8.length >= 10 && u8[u8.length - 4] === 0x43 && u8.includes(0x68) && u8[u8.indexOf(0x68) + 1] === 0x00) offDuringRestore++;
          return origWrite(bytes);
        };
        window.__ui.restoreBusy = true;
        document.getElementById('backupRecoveryRestore').click();
        await __backup.setAndConfirmMuteOutput(false, { fromRestore: false, timeoutMs: 200, retries: 0 });
        await new Promise((r) => setTimeout(r, 80));
        window.__ui.restoreBusy = false;
        window.__ui.interruptedBackup = null;
        __devDemo.emitSettings();
        state.c304.writeValueWithResponse = origWrite;
        __backup.setTiming({});
        return { resumeDisabledDuringBackupRec, overlapCode: resumeWhileBackupRec && resumeWhileBackupRec.code, offDuringRestore };
      })()`);
      await agentT.library.restoreJournalClear({ backupId: seededBk.backupId, runToken: tokF });

      // (g) R3+R4 P1-5: Mismatched cab name returned by fresh metadata BEFORE persistent cab mic write
      //     aborts cleanly with ZERO raw type-94 (0x5E, field 0x1A) mic wire frames!
      await js('__demo.start(); 0');
      await waitFor(BOOTED);
      await settle();
      await js(`(() => {
        __devDemo.store.muteOutput = false; __devDemo.emitSettings();
        __restore.setTiming({ demoStepDelayMs: 15, muteTimeoutMs: 600, presetTimeoutMs: 2000, listTimeoutMs: 3000 });
        window.__d8gType94MicFrames = 0;
        window.__d8gFeLists = 0;
        window.__d8gOrigWrite = state.c304.writeValueWithResponse;
        state.c304.writeValueWithResponse = async (bytes) => {
          const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
          const type = u8.length >= 6 && (u8[1] & 0xC0) === 0xC0 ? u8[u8.length - 4] : -1;
          // Direct raw wire-frame check: persistent cab mic write is type 94 (0x5E) with protobuf tag 0x1A at u8[2]!
          if (type === 94 && u8[2] === 0x1A) window.__d8gType94MicFrames++;
          if (type === 1 && u8.length === 8 && u8[3] === 0x03) {
            window.__d8gFeLists++;
            // 1st fe-list = preflight (slot 1 is '412 V30'); 2nd fe-list = restoreCabSlot's freshMeta -> pedal now reports 'Wrong Cab'!
            if (window.__d8gFeLists === 2) state.irNames.set(1, 'Wrong Cab');
            else if (window.__d8gFeLists > 2) state.irNames.set(1, '412 V30');
          } else if (type === 26 || type === 3) {
            state.irNames.set(1, '412 V30');
          }
          return window.__d8gOrigWrite(bytes);
        };
      })()`);
      const d8gRes = await js(`__restore.runDirect(${JSON.stringify(seededBk.backupId)}, { mode: 'selected', selectedSlots: [2], restoreSlots: true }, { skipReportModal: true })`);
      const d8gCheck = await js(`(() => {
        const type94MicFrames = window.__d8gType94MicFrames || 0;
        if (window.__d8gOrigWrite) { state.c304.writeValueWithResponse = window.__d8gOrigWrite; delete window.__d8gOrigWrite; }
        delete window.__d8gType94MicFrames; delete window.__d8gFeLists;
        __devDemo.store.muteOutput = false; __devDemo.emitSettings(); __restore.refreshRecoveryBanner(); __restore.setTiming({});
        return { type94MicFrames };
      })()`);
      const j8g = (await agentT.library.restoreJournalGet()).journal;
      if (j8g) await agentT.library.restoreJournalClear({ backupId: j8g.backupId, runToken: j8g.runToken });

      // (h) R5 P1: Repeated pause + failed refresh MUST disable Resume (while keeping banner visible),
      //     refuse stale snapshot with ZERO replayed writes when journalGet fails, and once journalGet recovers,
      //     load the FRESH disk journal (pending [4, 5], NEVER replaying already-completed slot 2)!
      await js('__demo.start(); 0');
      await waitFor(BOOTED);
      await settle();
      const tokH = 'r_a1a1a1a1b2b2b2b2c3c3c3c3';
      // Seed pre-resume journal paused after slot 1 (pending [2, 4, 5])
      const wH = await agentT.library.restoreJournalWrite({
        backupId: seededBk.backupId,
        runToken: tokH,
        create: true,
        journal: {
          backupSha256: gotBk8.manifest.backupSha256,
          status: 'paused_cancelled',
          mode: 'selected',
          originPreset: 2,
          originalMuteOutput: false,
          muteWasForcedOn: true,
          switchedAny: true,
          targetSlots: [1, 2, 4, 5],
          pendingSlots: [2, 4, 5],
          currentSlot: 2,
          completedSlots: { 1: { status: 'verified', name: 'Restored One', warnings: [], diffs: [], error: null } },
        },
      });
      await js('__devDemo.store.muteOutput = true; __devDemo.emitSettings(); __restore.setTiming({ demoStepDelayMs: 15, muteTimeoutMs: 600, presetTimeoutMs: 2000, listTimeoutMs: 3000 }); __restore.refreshRecoveryBanner()');
      await waitFor('!document.getElementById("restoreRecoveryNotice").hidden && !document.getElementById("restoreRecoveryResume").disabled', 4000);
      const d8h = await js(`(async () => {
        const real = __restore.getStorage();
        const stalePreResume = structuredClone(window.__ui.activeRestoreJournal);
        let failJournalGet = false;
        let pausedAfter2 = false;
        let getCalls = 0;
        const savedSlotsRun1 = [];
        const savedSlotsRun2 = [];
        let runPhase = 1;
        const origWrite = state.c304.writeValueWithResponse;
        state.c304.writeValueWithResponse = async (bytes) => {
          const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
          const type = u8.length >= 6 && (u8[1] & 0xC0) === 0xC0 ? u8[u8.length - 4] : -1;
          if (type === 3) {
            const slot = (u8[5] || 0) + 1;
            if (runPhase === 1) savedSlotsRun1.push(slot);
            else savedSlotsRun2.push(slot);
          }
          return origWrite(bytes);
        };
        __restore.setStorage({
          ...real,
          journalWrite: async (arg) => {
            const r = await real.journalWrite(arg);
            // Deterministically cancel right after slot 2 is completed & persisted to disk,
            // and fail the post-pause refreshRestoreRecoveryBanner journalGet!
            if (runPhase === 1 && !pausedAfter2 && arg && arg.journal && arg.journal.completedSlots && arg.journal.completedSlots['2']) {
              pausedAfter2 = true;
              failJournalGet = true;
              const cancelBtn = document.querySelector('.modal-bg .modal button');
              if (cancelBtn) cancelBtn.click();
            }
            return r;
          },
          journalGet: async (arg) => {
            getCalls++;
            if (failJournalGet) return { ok: false, error: 'Simulated EIO on post-pause journalGet' };
            return real.journalGet(arg);
          },
        });
        // Resume #1: completes slot 2, pauses again, and post-pause refreshRestoreRecoveryBanner fails!
        const res1 = await __restore.resume(stalePreResume, { skipReportModal: true });
        const bannerVisibleAfterFail = document.getElementById('restoreRecoveryNotice').hidden === false;
        const resumeDisabledWhileStale = document.getElementById('restoreRecoveryResume').disabled === true;
        // Attempt Resume #2 with stalePreResume while journalGet is STILL failing -> MUST refuse with journal_stale & ZERO writes!
        runPhase = 2;
        const resBlocked = await __restore.resume(stalePreResume, { skipReportModal: true });
        const savesWhileStale = savedSlotsRun2.length;
        // Now recover journalGet and pass stalePreResume again -> doResumeRestore MUST load FRESH disk journal ([4, 5]) and NOT replay slot 2!
        failJournalGet = false;
        const resRecovered = await __restore.resume(stalePreResume, { skipReportModal: true });
        state.c304.writeValueWithResponse = origWrite;
        __restore.setStorage(null);
        __devDemo.store.muteOutput = false; __devDemo.emitSettings(); __restore.setTiming({});
        return {
          res1State: res1 && res1.state,
          savedSlotsRun1,
          bannerVisibleAfterFail,
          resumeDisabledWhileStale,
          resBlockedCode: resBlocked && resBlocked.code,
          savesWhileStale,
          resRecoveredState: resRecovered && resRecovered.state,
          savedSlotsRun2,
          getCalls,
        };
      })()`);
      const j8h = (await agentT.library.restoreJournalGet()).journal;
      if (j8h) await agentT.library.restoreJournalClear({ backupId: j8h.backupId, runToken: j8h.runToken });

      check('Phase D8 (Astra R2+R3+R4+R5): post-metadata reload guard, live closure mute drop, real raw reply conflict & >64 eviction fail-closed, per-attempt Stop verify + overlap/link-pin + backup-recovery exclusion + Stop/Dismiss clear+get error banner, mismatched cab mic sends zero raw type-94 frames, repeated pause + failed refresh blocks stale replay',
        d8aRes && !d8aRes.ok && d8aCheck.postSaveSwitches === 0 && d8aCheck.dirtyPreserved === true
        && d8bRes && !d8bRes.ok && d8bRes.pauseState === 'mute_lost' && d8bCheck.dropped === true && d8bCheck.writesAfterDrop === 0
        && d8cRes && d8cRes.originVerified === false && d8cRes.muteRestored === false && d8cMuteStillOn === true
        && d8c2Res && d8c2Res.originVerified === false && d8c2Res.muteRestored === false && d8c2MuteStillOn === true
        && d8dCheck.offWrites === 1 && j8dKept && j8dKept.runToken === tokB
        && d8eRes && !d8eRes.ok && d8eRes.state === 'PARTIAL' && Array.isArray(d8eRes.slotResults) && d8eRes.slotResults.some((r) => r.kind === 'cab' && !r.ok)
        && d8f1.verifyStarted && d8f1.resumeDisabledWhileVerifying && d8f1.overlapCode === 'busy' && d8f1.offWrites === 0 && d8f1.muteStillOn
        && d8f2.stopClearCalls === 1 && d8f2.stopGetCalls >= 1 && d8f2.stopBannerVisible && d8f2.stopJournalActive
        && d8f2.dismissClearCalls === 1 && d8f2.dismissGetCalls >= 1 && d8f2.dismissBannerVisible && d8f2.dismissJournalActive
        && d8f3.resumeDisabledDuringBackupRec && d8f3.overlapCode === 'busy' && d8f3.offDuringRestore === 0
        && d8gRes && !d8gRes.ok && d8gRes.state === 'PARTIAL' && d8gCheck.type94MicFrames === 0 && Array.isArray(d8gRes.slotResults) && d8gRes.slotResults.some((r) => r.kind === 'cab' && !r.ok && /Wrong Cab/.test(r.error || '') && /aborted persistent mic write/i.test(r.error || ''))
        && d8h.bannerVisibleAfterFail && d8h.resumeDisabledWhileStale && d8h.resBlockedCode === 'journal_stale' && d8h.savesWhileStale === 0
        && d8h.resRecoveredState === 'DONE' && !d8h.savedSlotsRun2.includes(2) && d8h.savedSlotsRun2.includes(4) && d8h.savedSlotsRun2.includes(5) && j8h === null,
        JSON.stringify({ d8a: { ok: d8aRes && d8aRes.ok, ...d8aCheck }, d8b: { pauseState: d8bRes && d8bRes.pauseState, ...d8bCheck }, d8c: { originVerified: d8cRes && d8cRes.originVerified, d8cMuteStillOn }, d8c2: { originVerified: d8c2Res && d8c2Res.originVerified, d8c2MuteStillOn }, d8d: { ...d8dCheck, jTok: j8dKept && j8dKept.runToken }, d8e: d8eRes && { ok: d8eRes.ok, state: d8eRes.state, slotResults: d8eRes.slotResults }, d8f1, d8f2, d8f3, d8g: { ...d8gCheck, state: d8gRes && d8gRes.state, slots: d8gRes && d8gRes.slotResults }, d8h, j8h }));
    }
  }

  check('no console errors', consoleErrors.length === 0, consoleErrors.join(' | '));
}

app.whenReady().then(async () => {
  // backgroundThrottling off: on macOS an occluded window gets almost no animation
  // frames, and every step here waits for one.
  // enableLargerThanScreen: CI runners (macOS) have a small display, and the layout checks need the full 1400×900.
  setUpAgent();
  win = new BrowserWindow({ width: 1400, height: 900, useContentSize: true, show: true, enableLargerThanScreen: true, webPreferences: { contextIsolation: true, sandbox: true, backgroundThrottling: false, preload: agentT.preload } });
  wc = win.webContents;
  wc.setWindowOpenHandler(({ url }) => { opened.push(url); return { action: 'deny' }; });
  wc.on('console-message', (e) => {
    const level = e.level ?? e.params?.level;
    const msg = e.message ?? e.params?.message;
    if (level === 'error' || level === 3) consoleErrors.push(String(msg));
  });
  wc.on('preload-error', (_e, p, err) => consoleErrors.push('preload ' + err));
  for (const f of fs.readdirSync(OUT)) if (/^nano-session-.*\.json$/.test(f)) fs.unlinkSync(path.join(OUT, f));
  wc.session.on('will-download', (_e, item) => item.setSavePath(path.join(OUT, item.getFilename())));
  console.log('window content size: ' + win.getContentSize().join('×') + ', screen work area: ' + JSON.stringify(require('electron').screen.getPrimaryDisplay().workAreaSize));
  await win.loadURL('file://' + PAGE + '?demo');
  try { await run(); }
  catch (err) { check('harness crashed', false, err.stack); }
  const failed = results.filter(r => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  fs.writeFileSync(path.join(OUT, 'results.json'), JSON.stringify(results, null, 2));
  agentT.shell.stop();
  for (const d of [agentT.dir, agentT.home]) fs.rmSync(d, { recursive: true, force: true });
  app.exit(failed.length ? 1 : 0);
});
