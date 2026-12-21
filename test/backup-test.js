#!/usr/bin/env node
'use strict';

// Unit tests for Phase B: muted 64-preset backup engine (pro/backup-restore.js) and
// backup folder storage / manifest / interrupted-backup marker (src/preset-library.js).
// Runs in plain Node without Electron: npm run test:preset.

const fs = require('fs');
const os = require('os');
const path = require('path');
const F = require('../pro/preset-format');
const IO = require('../pro/preset-io');
const B = require('../pro/backup-restore');
const { loadFormat } = require('../src/preset-files');
const {
  createPresetLibrary, isValidBackupId, BACKUP_FILENAME, MANIFEST_FILENAME, INTERRUPTED_FILENAME, MAX_BACKUP_BYTES,
} = require('../src/preset-library');
const { captureCloudId } = require('../pro/capture-text');

const formatDir = path.join(__dirname, '..', 'format');
const { presetSchema, backupSchema, effects } = loadFormat(formatDir);
const checker = F.createChecker({ presetSchema, backupSchema, effects });

let passed = 0, failed = 0;
function check(name, ok, detail) {
  if (ok) { passed++; console.log('PASS ' + name); }
  else { failed++; console.log('FAIL ' + name + (detail === undefined ? '' : '  — ' + (typeof detail === 'string' ? detail : JSON.stringify(detail)))); }
}

function makeBlock(modelName, on, overrides = {}, opts = {}) {
  if (!modelName || modelName === 'None') return { model: 'None', on: false, params: [], paramsLoaded: false, paramsFromCache: false };
  const def = effects.effects.find((e) => e.name === modelName);
  const params = def.params.map((p) => {
    const has = Object.prototype.hasOwnProperty.call(overrides, p.name);
    const val = has ? overrides[p.name] : (p.options ? p.options.indexOf(p.default) : p.default);
    return { name: p.name, value: val };
  });
  return {
    model: def.name,
    on: Boolean(on),
    params,
    paramsLoaded: opts.paramsLoaded !== undefined ? opts.paramsLoaded : Boolean(on),
    paramsFromCache: Boolean(opts.paramsFromCache),
  };
}

function makeSamplePresetState(n, opts = {}) {
  return {
    firmware: '2.3.0',
    presetTempo: 100 + (n % 30),
    gate: { on: n % 2 === 0 },
    amp: { gain: 150, bass: 128, mid: 135, treble: 145, level: 140 },
    capture: { on: true, fromLibrary: false },
    captureVolumeDb: -1.5,
    currentCapture: { name: 'Silver Jubilee Ch1', id: 'a'.repeat(64) },
    captureNames: new Map(Array.from({ length: 25 }, (_, i) => [i + 1, i === 0 ? 'Silver Jubilee Ch1' : 'Capture ' + (i + 1)])),
    cabIR: {
      on: opts.cabOn !== undefined ? opts.cabOn : true,
      fromLibrary: Boolean(opts.cabFromLibrary),
      mic: 'Dynamic 57',
      position: 3,
      levelDb: 0,
      highPassHz: 80,
      lowPassHz: 9000,
    },
    currentIR: { shortName: '412 V30', fullName: 'Factory/Dynamic 57/412 V30' },
    irNames: new Map(Array.from({ length: 5 }, (_, i) => [i + 1, i === 0 ? '412 V30' : 'Cab ' + (i + 1)])),
    library: {
      factory: [{ index: 0, name: 'Silver Jubilee Ch1', hash: 'a'.repeat(64), author: 'Neural DSP', description: '' }],
      user: [{ index: 0, name: 'User Cap', hash: 'b'.repeat(64), author: 'Owner', description: '0d3f6c2a-1b4e-4c8d-9a7f-5e2b8c1d0a01' }],
      irFactory: [{ index: 0, name: '412 V30' }],
      irUser: [{ index: 0, name: 'OwnHammer 412 Mix' }],
    },
    blocks: {
      pre1: makeBlock('Green 808', true, { Overdrive: 3.5, Tone: 6.0, Level: 60 }, { paramsLoaded: opts.activeUnread ? false : true }),
      pre2: makeBlock('None', false),
      // Switched-off effect with paramsLoaded:false (never queried via type 137!)
      post1: makeBlock('Chorus 229T', false, {}, { paramsLoaded: false }),
      post2: makeBlock('None', false),
      post3: makeBlock('Hall', true, { Mix: 20, Decay: 2.5, 'Pre Delay': 20 }, { paramsLoaded: true }),
    },
    exp: opts.missingExpression ? { loaded: false, preset: null, ranges: {}, bypass: {} } : {
      loaded: true,
      preset: n,
      ranges: { gain: { on: true, min: 20, max: 80, inverted: false } },
      bypass: {},
    },
  };
}

function makeMockBackupEnv({
  lib,
  usedPresets = [1, 2, 3],
  names = { 1: 'Clean One', 2: 'Lead Two', 3: 'Empty' },
  originPreset = 2,
  initialMute = false,
  confirmMuteOn = true,
  confirmMuteOff = true,
  disconnectAfter = null,
  stateOptsFor = () => ({}),
  hiddenLeftoverSlots = [],
} = {}) {
  let connected = true;
  let currentPreset = originPreset;
  let muteOutput = initialMute;
  const emptySet = new Set();
  for (let i = 1; i <= 64; i++) if (!usedPresets.includes(i)) emptySet.add(i);

  const trace = [];
  const switchedPresets = [];
  const type137Reads = [];
  const captureNames = new Map(Array.from({ length: 25 }, (_, i) => [i + 1, i === 0 ? 'Silver Jubilee Ch1' : 'Capture ' + (i + 1)]));
  const irNames = new Map(Array.from({ length: 5 }, (_, i) => [i + 1, i === 0 ? '412 V30' : 'Cab ' + (i + 1)]));
  const library = {
    factory: [{ index: 0, name: 'Silver Jubilee Ch1', hash: 'a'.repeat(64), author: 'Neural DSP', description: '' }],
    user: [],
    irFactory: [{ index: 0, name: '412 V30' }],
    irUser: [],
  };
  let completedScans = 0;

  const env = {
    trace,
    switchedPresets,
    type137Reads,
    get muteOutput() { return muteOutput; },
    get currentPreset() { return currentPreset; },
    isConnected: () => connected,
    isStillConnected: () => connected,
    isBusy: () => false,
    busyReason: () => '',
    isListReady: () => true,
    listUnknownReason: () => '',
    isDirty: () => false,
    getMuteOutput: () => muteOutput,
    getSelectedPreset: () => currentPreset,
    isPresetEmpty: (n) => emptySet.has(n),
    getAppVersion: () => '1.3.1',
    getFirmware: () => '2.3.0',
    getListToken: () => 1,
    isListStillValid: (tok) => connected && tok === 1,
    getPresetName: (n) => (emptySet.has(n) ? 'Empty' : (names[n] || ('Preset ' + n))),
    getFootswitches: () => ({ IA: 1, IB: 2, IIA: 3, IIB: null }),
    getCaptureNames: () => captureNames,
    getIrNames: () => irNames,
    getLibrary: () => library,
    captureCloudIdFn: captureCloudId,
    storage: {
      create: (arg) => lib.backupCreate(arg),
      save: (arg) => lib.backupSave(arg),
      list: () => lib.backupList(),
      get: (arg) => lib.backupGet(arg),
      interrupted: () => lib.backupInterrupted(),
      clearInterrupted: (arg) => lib.backupClearInterrupted(arg),
    },
    async readFreshListAndLibrary() {
      trace.push('read-list-and-library');
      return {
        ok: true,
        presetCount: 64,
        captureSlotCount: 25,
        cabSlotCount: 5,
        emptySet: new Set(emptySet),
        footswitches: { IA: 1, IB: 2, IIA: 3, IIB: null },
        captureNames,
        irNames,
        library,
      };
    },
    async setAndConfirmMuteOutput(want) {
      trace.push('mute:' + (want ? 'on' : 'off'));
      if (want && !confirmMuteOn) {
        return { ok: false, confirmed: false, reportedMuteOutput: false, error: 'Mute ON not confirmed' };
      }
      if (!want && !confirmMuteOff) {
        return { ok: false, confirmed: false, reportedMuteOutput: true, error: 'Mute OFF not confirmed' };
      }
      muteOutput = Boolean(want);
      return { ok: true, confirmed: true, reportedMuteOutput: muteOutput };
    },
    async loadAndSettlePreset(n, { originRestore = false } = {}) {
      trace.push((originRestore ? 'restore-origin:' : 'switch:') + n);
      switchedPresets.push(n);
      if (hiddenLeftoverSlots.includes(n)) throw new Error('BUG: empty slot ' + n + ' with hidden leftovers must NEVER be loaded!');
      currentPreset = n;
      if (!originRestore) {
        completedScans++;
        if (disconnectAfter !== null && completedScans >= disconnectAfter) {
          connected = false;
          return { ok: false, error: 'Pedal disconnected.' };
        }
      }
      return { ok: true };
    },
    async settleCurrentPreset(n) {
      trace.push('settle:' + n);
      completedScans++;
      if (disconnectAfter !== null && completedScans >= disconnectAfter) {
        connected = false;
        return { ok: false, error: 'Pedal disconnected.' };
      }
      return { ok: true };
    },
    serializeCurrentPreset(n) {
      const opts = stateOptsFor(n) || {};
      const st = makeSamplePresetState(n, opts);
      // Assert switched-off FX never trigger type-137 reads
      for (const slot of IO.SLOTS) {
        const b = st.blocks[slot];
        if (b && b.model !== 'None' && b.on && b.paramsLoaded) type137Reads.push(n + ':' + slot);
      }
      return IO.serializePreset({
        formatVersion: F.VERSION,
        state: st,
        presetNumber: n,
        presetName: names[n] || ('Preset ' + n),
        presetEmpty: emptySet.has(n),
        activeCaptureSlot: 1,
        activeIRSlot: opts.cabFromLibrary ? null : 1,
        selectedIRIsFactory: true,
        cabToneKnown: () => !opts.cabFromLibrary && opts.cabOn !== false,
        gateRaw: 148,
        gatePercent: 40,
        appVersion: '1.3.1',
        isDemo: false,
        includeRaw: true,
        includeExpression: true,
        backupMode: true,
        effects,
        checker,
        captureCloudIdFn: captureCloudId,
      });
    },
  };
  return env;
}

async function run() {
  // 1. Authoritative emptyPresetEntry byte check (NEVER name "Empty")
  check('isEmptyPresetEntryBytes matches exact 8-byte emptyPresetEntry only',
    B.isEmptyPresetEntryBytes([0x0A, 0x00, 0x22, 0x04, 0x0A, 0x00, 0x12, 0x00]) === true
    && B.isEmptyPresetEntryBytes([0x0A, 0x05, 0x45, 0x6D, 0x70, 0x74, 0x79]) === false   // "Empty" name bytes!
    && B.isEmptyPresetEntryBytes([]) === false
    && B.isEmptyPresetEntryBytes(null) === false);

  // 2. Pre-flight refusal checks
  {
    const base = {
      isConnected: () => true, isBusy: () => false, isListReady: () => true, isDirty: () => false,
      getMuteOutput: () => false, getSelectedPreset: () => 2, isPresetEmpty: (n) => n > 3,
    };
    const rDisc = B.checkPreflight({ ...base, isConnected: () => false });
    const rBusy = B.checkPreflight({ ...base, isBusy: () => true, busyReason: () => 'Transfer active' });
    const rList = B.checkPreflight({ ...base, isListReady: () => false });
    const rDirty = B.checkPreflight({ ...base, isDirty: () => true });
    const rMuteNull = B.checkPreflight({ ...base, getMuteOutput: () => null });
    const rOk = B.checkPreflight(base);
    check('checkPreflight blocks disconnected, busy, unknown list, dirty edits, and unreadable Mute Output',
      !rDisc.ok && rDisc.code === 'disconnected'
      && !rBusy.ok && rBusy.code === 'busy'
      && !rList.ok && rList.code === 'list_unknown'
      && !rDirty.ok && rDirty.code === 'dirty' && /save or discard/i.test(rDirty.message)
      && !rMuteNull.ok && rMuteNull.code === 'mute_unreadable'
      && rOk.ok && rOk.originPreset === 2 && rOk.originalMuteOutput === false && rOk.usedCount === 3 && rOk.emptyCount === 61,
      { rDisc, rBusy, rList, rDirty, rMuteNull, rOk });
  }

  // 3. Storage confinement, schema validation, privacy/capture guards, and crash recovery in src/preset-library.js
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nano-backup-store-'));
    try {
      const lib = createPresetLibrary({ dir: tmp, formatDir });

      check('isValidBackupId accepts YYYY-MM-DD-HHmmss and rejects traversal / arbitrary paths',
        isValidBackupId('2026-12-21-101530') === true
        && isValidBackupId('2026-12-21-101530-01') === true
        && isValidBackupId('../2026-12-21-101530') === false
        && isValidBackupId('2026-12-21-101530/..') === false
        && isValidBackupId('2026-12-21-101530\0') === false
        && isValidBackupId('backup') === false);

      const badGet = await lib.backupGet({ backupId: '../escape' });
      const badSave = await lib.backupSave({ backupId: '../../evil', backup: {} });
      check('backupGet and backupSave reject invalid/traversal backupIds',
        !badGet.ok && !badSave.ok, { badGet, badSave });

      const c1 = await lib.backupCreate({ startedAt: '2026-12-21T10:15:30Z', manifest: { originPreset: 2, originalMuteOutput: false, relinkedWarningShown: true } });
      const c2 = await lib.backupCreate({ startedAt: '2026-12-21T10:15:30Z', manifest: { originPreset: 2, originalMuteOutput: false, relinkedWarningShown: true } });
      check('backupCreate allocates unique non-colliding folder IDs inside backups/',
        c1.ok && c2.ok && c1.backupId !== c2.backupId && fs.existsSync(path.join(tmp, 'backups', c1.backupId, MANIFEST_FILENAME)),
        { c1, c2 });

      // Privacy & capture payload guards on backupSave
      const sampleBackup = B.buildBackupDocument({
        formatVersion: F.VERSION,
        appVersion: '1.3.1',
        firmware: '2.3.0',
        exportedAt: '2026-12-21T10:15:30Z',
        pedal: { footswitches: { IA: 1, IB: null, IIA: null, IIB: null }, captureSlots: [], cabSlots: [] },
        entriesByNumber: new Map(Array.from({ length: 64 }, (_, i) => [i + 1, { number: i + 1, status: 'empty', preset: null }])),
      });
      const withSerial = structuredClone(sampleBackup);
      withSerial.origin.serialNumber = 'NP00AM279';
      const rSerial = await lib.backupSave({ backupId: c1.backupId, backup: withSerial });

      const withCapture = structuredClone(sampleBackup);
      withCapture.x_cns = 'amp.cns';
      const rCap = await lib.backupSave({ backupId: c1.backupId, backup: withCapture });

      const badSchema = structuredClone(sampleBackup);
      badSchema.complete = false;   // all 64 empty -> schema requires complete: true!
      const rBadSchema = await lib.backupSave({ backupId: c1.backupId, backup: badSchema });

      check('backupSave rejects serial numbers, capture files, and schema-invalid backups before writing',
        !rSerial.ok && !rCap.ok && !rBadSchema.ok && !fs.existsSync(path.join(tmp, 'backups', c1.backupId, BACKUP_FILENAME)),
        { rSerial, rCap, rBadSchema });

      // Oversized (> 4 MB) rejected
      const rHuge = await lib.backupSave({ backupId: c1.backupId, backup: JSON.stringify(sampleBackup) + ' '.repeat(MAX_BACKUP_BYTES + 16) });
      check('backupSave refuses backups larger than 4 MB', !rHuge.ok && /4 MB/i.test(rHuge.error || ''), rHuge);

      // Symlink refusal
      const realOut = path.join(tmp, 'outside.json');
      fs.writeFileSync(realOut, '{}');
      fs.symlinkSync(realOut, path.join(tmp, 'backups', c2.backupId, BACKUP_FILENAME));
      const rSym = await lib.backupSave({ backupId: c2.backupId, backup: sampleBackup });
      check('backupSave refuses symlinked backup.nano-backup.json', !rSym.ok && /symbolic link/i.test(rSym.error || ''), rSym);

      // Valid save + sha256 tamper detection on backupGet
      const okSave = await lib.backupSave({
        backupId: c1.backupId,
        backup: sampleBackup,
        manifest: { state: 'complete', inProgress: false, interrupted: false, muteConfirmed: true, muteRestored: true, relinkedWarningShown: true },
        interruptedMarker: null,
      });
      const okGet = await lib.backupGet({ backupId: c1.backupId });
      check('valid backupSave + backupGet round-trip succeeds with sha256 verified',
        okSave.ok && okGet.ok && okGet.backup.complete === true && okGet.manifest.backupSha256 === okSave.sha256,
        { okSave, okGet });

      fs.appendFileSync(path.join(tmp, 'backups', c1.backupId, BACKUP_FILENAME), ' ');
      const tampered = await lib.backupGet({ backupId: c1.backupId });
      check('backupGet detects sha256 tampering', !tampered.ok && /sha256/i.test(tampered.error || ''), tampered);

      // Crash-recovery fallback when interrupted-backup.json is missing but manifest has inProgress:true
      const cCrash = await lib.backupCreate({
        startedAt: '2026-12-21T10:20:00Z',
        manifest: { state: 'in_progress', inProgress: true, originPreset: 5, originalMuteOutput: false, muteWasForcedOn: true, muteConfirmed: true },
      });
      const crashFound = await lib.backupInterrupted();
      check('backupInterrupted detects leftover inProgress manifest even if marker file is missing',
        crashFound.ok && crashFound.interrupted && crashFound.interrupted.backupId === cCrash.backupId && crashFound.interrupted.originPreset === 5,
        crashFound);
      await lib.backupClearInterrupted({ backupId: cCrash.backupId, muteRestored: true });
      const afterClear = await lib.backupInterrupted();
      check('backupClearInterrupted clears recovery state cleanly',
        afterClear.ok && afterClear.interrupted === null, afterClear);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }

  // 4. Full happy-path backup state machine (switched-off FX ok, "Empty"-named preset backed up, empty slots skipped, complete: true)
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nano-backup-happy-'));
    try {
      const lib = createPresetLibrary({ dir: tmp, formatDir });
      const env = makeMockBackupEnv({
        lib,
        usedPresets: [1, 2, 3, 7],
        names: { 1: 'Clean One', 2: 'Lead Two', 3: 'Empty', 7: 'Tremolo Surf' },
        originPreset: 2,
        initialMute: false,
        hiddenLeftoverSlots: [4, 25, 64],
        stateOptsFor: (n) => (n === 7 ? { cabFromLibrary: true } : {}),
      });
      const res = await B.runBackup({ env, checker, timing: { checkpointEvery: 2 } });
      const onDisk = await lib.backupGet({ backupId: res.backupId });
      const rawText = fs.readFileSync(path.join(tmp, 'backups', res.backupId, BACKUP_FILENAME), 'utf8');
      const checkedDisk = checker.check(rawText);

      const p3 = onDisk.backup.presets.find((p) => p.number === 3);
      const p4 = onDisk.backup.presets.find((p) => p.number === 4);
      const p7 = onDisk.backup.presets.find((p) => p.number === 7);

      check('happy-path backup succeeds with complete:true, valid schema, zero serials/capture files',
        res.ok && res.state === B.STATES.DONE && res.complete === true
        && onDisk.ok && checkedDisk.ok && checkedDisk.errors.length === 0
        && !/NP00|serialNumber|pedalName|\.cns/i.test(rawText),
        { state: res.state, complete: res.complete, errors: checkedDisk.errors });

      check('exact order: list+library -> Mute ON -> origin preset first -> non-empty only -> return to origin -> Mute OFF',
        env.trace[0] === 'read-list-and-library'
        && env.trace[1] === 'mute:on'
        && env.trace[2] === 'settle:2'
        && env.trace[env.trace.length - 2] === 'restore-origin:2'
        && env.trace[env.trace.length - 1] === 'mute:off'
        && env.muteOutput === false
        && env.currentPreset === 2,
        env.trace);

      check('preset named "Empty" (#3) is backed up as ok; empty slots (#4, #25, #64) never switched & recorded empty',
        p3 && p3.status === 'ok' && p3.preset.name === 'Empty'
        && p4 && p4.status === 'empty' && p4.preset === null
        && p7 && p7.status === 'ok' && p7.preset.cab.fromLibrary === true
        && !env.switchedPresets.includes(4) && !env.switchedPresets.includes(25) && !env.switchedPresets.includes(64),
        { p3Status: p3 && p3.status, p3Name: p3 && p3.preset && p3.preset.name, p4, switched: env.switchedPresets });

      check('switched-off FX marked unread:true with ZERO type-137 reads and STILL status:"ok" (complete:true)',
        p3.preset.effects.post1.on === false
        && p3.preset.effects.post1.unread === true
        && p3.preset.effects.post1.params === undefined
        && !env.type137Reads.some((r) => r.endsWith(':post1'))
        && res.counts.ok === 4 && res.counts.empty === 60 && res.counts.partial === 0 && res.counts.failed === 0
        && res.bypassedUnreadSlots.length === 4,
        { post1: p3.preset.effects.post1, counts: res.counts, reads: env.type137Reads });

      const intr = await lib.backupInterrupted();
      check('clean backup leaves no interrupted marker on disk', intr.ok && intr.interrupted === null, intr);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }

  // 5. Unconfirmed Mute ON aborts with ZERO switches!
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nano-backup-unmute-'));
    try {
      const lib = createPresetLibrary({ dir: tmp, formatDir });
      const env = makeMockBackupEnv({ lib, initialMute: false, confirmMuteOn: false });
      const res = await B.runBackup({ env, checker });
      check('unconfirmed Mute ON aborts with code mute_unconfirmed and ZERO presets switched',
        !res.ok && res.code === 'mute_unconfirmed' && res.switchedAny === false && env.switchedPresets.length === 0,
        { res, switched: env.switchedPresets, trace: env.trace });
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }

  // 6. Active (on) unread FX or missing expression stays status:"partial" and complete:false
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nano-backup-partial-'));
    try {
      const lib = createPresetLibrary({ dir: tmp, formatDir });
      const env = makeMockBackupEnv({
        lib,
        usedPresets: [1, 2],
        originPreset: 1,
        initialMute: true,   // already muted -> must stay muted without sending mute:on or mute:off!
        stateOptsFor: (n) => (n === 1 ? { activeUnread: true } : { missingExpression: true }),
      });
      const res = await B.runBackup({ env, checker });
      check('unread active FX and missing expression produce status:"partial", complete:false, and preserve pre-existing Mute ON',
        res.ok && res.state === B.STATES.PARTIAL && res.complete === false
        && res.counts.partial === 2 && res.counts.ok === 0 && res.counts.empty === 62
        && !env.trace.includes('mute:on') && !env.trace.includes('mute:off') && env.muteOutput === true,
        { state: res.state, counts: res.counts, trace: env.trace });
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }

  // 7. Cancel mid-backup returns to origin preset, restores Mute, marks partial backup incomplete/cancelled
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nano-backup-cancel-'));
    try {
      const lib = createPresetLibrary({ dir: tmp, formatDir });
      const env = makeMockBackupEnv({ lib, usedPresets: [1, 2, 3, 4, 5], originPreset: 2, initialMute: false });
      let cancel = false;
      const res = await B.runBackup({
        env,
        checker,
        isCancelRequested: () => cancel,
        onProgress(p) { if (p.phase === 'scan' && p.done >= 2) cancel = true; },
      });
      const onDisk = await lib.backupGet({ backupId: res.backupId });
      const intr = await lib.backupInterrupted();
      check('cancel mid-backup stops early, returns to originPreset, restores Mute OFF, marks backup incomplete/cancelled, clears mute marker',
        res.state === B.STATES.CANCELLED && res.complete === false
        && env.currentPreset === 2 && env.muteOutput === false
        && res.originRestored === true && res.muteRestored === true
        && onDisk.ok && onDisk.backup.complete === false
        && onDisk.manifest.state === 'cancelled' && onDisk.manifest.interrupted === true && onDisk.manifest.incomplete === true
        && intr.ok && intr.interrupted === null,
        { state: res.state, current: env.currentPreset, mute: env.muteOutput, manifest: onDisk.manifest, intr });
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }

  // 8. Disconnect mid-backup persists interrupted marker & partial backup with originalMuteOutput remembered
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nano-backup-disc-'));
    try {
      const lib = createPresetLibrary({ dir: tmp, formatDir });
      const env = makeMockBackupEnv({ lib, usedPresets: [1, 2, 3, 4, 5], originPreset: 2, initialMute: false, disconnectAfter: 3 });
      const res = await B.runBackup({ env, checker });
      const onDisk = await lib.backupGet({ backupId: res.backupId });
      const intr = await lib.backupInterrupted();
      check('disconnect mid-backup persists partial schema-valid backup + interrupted marker remembering originalMuteOutput & originPreset',
        res.state === B.STATES.INTERRUPTED && res.complete === false
        && res.muteWasForcedOn === true && res.muteRestored === false
        && onDisk.ok && onDisk.backup.complete === false && onDisk.manifest.interrupted === true
        && intr.ok && intr.interrupted !== null
        && intr.interrupted.backupId === res.backupId
        && intr.interrupted.originPreset === 2
        && intr.interrupted.originalMuteOutput === false
        && intr.interrupted.muteWasForcedOn === true
        && fs.existsSync(path.join(tmp, 'backups', INTERRUPTED_FILENAME)),
        { state: res.state, intr, manifest: onDisk.manifest });
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }

  console.log(`\n${passed}/${passed + failed} passed`);
  process.exit(failed ? 1 : 0);
}

run().catch((err) => { console.error(err); process.exit(1); });
