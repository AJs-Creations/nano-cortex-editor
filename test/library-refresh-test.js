// Unit tests for how the Library reads its lists (pro/library-ui.js): the real file on a small stand-in for the page,
// with a fake shell bridge. No Electron, no pedal.
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

let passed = 0;
let failed = 0;
function check(name, cond, detail) {
  if (cond) passed++;
  else { failed++; console.error('FAIL:', name, detail !== undefined ? '— ' + JSON.stringify(detail) : ''); }
}

const node = () => ({
  nodeType: 1, dataset: {}, kids: [], own: '', hidden: false, isConnected: true,
  addEventListener() {}, setAttribute() {},
  replaceChildren(...kids) { this.kids = kids; },
  all() { return [this, ...this.kids.flatMap((k) => (k && k.all ? k.all() : []))]; },
  querySelectorAll: () => [],
  get text() { return this.own + this.kids.map((k) => (k && k.all ? k.text : String(k))).join(' '); },
});
const el = (tag, props = {}, ...kids) => Object.assign(node(), {
  own: props.text === undefined ? '' : String(props.text), dataset: props.dataset || {}, click: props.onclick,
  kids: kids.flat().filter((k) => k !== null && k !== undefined && k !== false),
});

const root = node();
const listeners = {};
let tab = 'editor';
let browse, backups;   // what the shell answers
const backup = (id) => ({ backupId: id, hasBackupFile: true, backupBytes: 2048, manifest: null, manifestInvalid: false });
const window = {
  NanoLibraryCore: require('../pro/library-core'),
  nanoLibrary: { browse: async () => browse, backupList: () => { if (typeof backups === 'function') return backups(); return Promise.resolve(backups); }, backupGet: async () => ({ ok: false, error: 'x' }) },
  __nanoAgentUI: {
    el, getViewTab: () => tab, canSendToPedal: () => ({ ok: false, reason: '' }), ensurePresetFormat: async () => ({ effects: { effects: [] } }),
    onRender() {}, addGeneralRows() {}, toast() {}, setViewTab() {},
  },
  addEventListener: (type, fn) => { listeners[type] = fn; },
};
vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'pro', 'library-ui.js'), 'utf8'),
  { window, document: { getElementById: () => root }, navigator: { platform: '' }, console, setTimeout, clearTimeout });
const lib = window.__libraryUI;
const part = (fk) => { const n = root.all().find((x) => x.dataset.fk === fk); return n ? n.text : null; };
const click = (fk) => root.all().find((x) => x.dataset.fk === fk).click();
const count = () => (part('lib-view-backups') || '').replace('Pedal Backups', '').trim();
const settled = () => new Promise((r) => setTimeout(r, 5));

(async () => {
  const PRESET = { id: 'p1', name: 'Example Preset', tags: [], folder: null, summary: {} };
  browse = { ok: true, presets: [PRESET], folders: [] };
  backups = { ok: true, backups: [backup('2026-01-01-000000')] };
  await lib.refresh();
  check('a good read lists the preset and counts the backup', /Example Preset/.test(part('lib-content')) && count() === '1' && lib.state.loadError === '', [part('lib-content'), count()]);

  // A backup that ends
  backups = { ok: true, backups: [backup('2026-01-02-000000'), backup('2026-01-01-000000')] };
  if (listeners['nano-backup-ended']) listeners['nano-backup-ended']();
  await settled();
  check('a backup that ends while the editor is shown reads nothing (opening the Library does)', count() === '1', count());
  tab = 'library';
  if (listeners['nano-backup-ended']) listeners['nano-backup-ended']();
  await settled();
  check('… and while the Library is open it is listed', count() === '2', count());

  // The backups can't be read
  lib.state.quickView = 'backups';
  for (const [what, answer, message] of [
    ['with a reason', { ok: false, error: 'Could not read backups folder: EACCES' }, /Could not read backups folder: EACCES/],
    ['without one', { ok: false }, /Could not load the pedal backups/],
    ['no answer', undefined, /Could not load the pedal backups/],
    ['a rejection', () => Promise.reject(new Error('Bridge gone')), /Bridge gone/],
    ['a thrown error', () => { throw new Error('Bridge gone'); }, /Bridge gone/],
  ]) {
    backups = { ok: true, backups: [backup('2026-01-01-000000')] };
    await lib.refresh();
    lib.state.selectedBackupId = '2026-01-01-000000';
    lib.state.selectedBackupDetail = { ok: true };
    lib.state.presets = [];
    backups = answer;
    await lib.refresh();
    check('backups not read (' + what + '): the error shows, not the old list', message.test(lib.state.loadError) && message.test(part('lib-content')) && !/2026-01-01/.test(part('lib-content')),
      [lib.state.loadError, part('lib-content')]);
    check('… and no old count (' + what + ')', count() === '–', count());
    check('… the old list and its selection are gone (' + what + ')', lib.state.backups.length === 0 && lib.state.selectedBackupId === null && lib.state.selectedBackupDetail === null,
      [lib.state.backups.length, lib.state.selectedBackupId]);
    click('lib-view-all');
    check('… and the presets, which were read, show (' + what + ')', lib.state.presets.length === 1 && /Example Preset/.test(part('lib-content')), part('lib-content'));
    click('lib-view-backups');
  }
  backups = { ok: false, error: 'Could not read backups folder: EACCES' };
  lib.state.quickView = 'all';
  await lib.refresh();
  check('presets that were read stay listed when the backups were not', /Example Preset/.test(part('lib-content')), part('lib-content'));

  // The other way round, and good again
  lib.state.quickView = 'backups';
  browse = { ok: false, error: 'Bad index' };
  backups = { ok: true, backups: [backup('2026-01-03-000000')] };
  await lib.refresh();
  check('backups that were read stay listed when the presets were not', /2026-01-03/.test(part('lib-content')) && count() === '1', [part('lib-content'), count()]);
  lib.state.quickView = 'all';
  await lib.refresh();
  check('presets not read: the error shows', /Bad index/.test(part('lib-content')), part('lib-content'));
  browse = { ok: true, presets: [PRESET], folders: [] };
  await lib.refresh();
  check('a good read clears the error', lib.state.loadError === '' && /Example Preset/.test(part('lib-content')) && count() === '1', [lib.state.loadError, count()]);

  console.log(`library-refresh-test: ${passed}/${passed + failed} passed`);
  process.exit(failed ? 1 : 0);
})().catch((err) => { console.error(err); process.exit(1); });
