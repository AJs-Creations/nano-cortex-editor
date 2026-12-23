#!/usr/bin/env node
'use strict';

// Unit tests for Phase B: muted 64-preset backup engine (pro/backup-restore.js) and
// backup folder storage / manifest / interrupted-backup marker (src/preset-library.js).
// Runs in plain Node without Electron: npm run test:preset.

require('./temp-home');   // first: never the user's own library
const fs = require('fs');
const os = require('os');
const path = require('path');
const F = require('../pro/preset-format');
const IO = require('../pro/preset-io');
const B = require('../pro/backup-restore');
const { loadFormat } = require('../src/preset-files');
const {
  createPresetLibrary, isValidBackupId, spawnFlockHolder,
  BACKUP_FILENAME, MANIFEST_FILENAME, INTERRUPTED_FILENAME, MAX_BACKUP_BYTES,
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
  freshMuteRaw = undefined,
  freshMuteOk = true,
  confirmMuteOn = true,
  confirmMuteOnRaw = undefined,
  confirmMuteOnFresh = true,
  confirmMuteOff = true,
  failOriginRestore = false,
  checkpointThrowOn = null,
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
  let saveCalls = 0;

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
      save: (arg) => {
        saveCalls++;
        if (checkpointThrowOn !== null && arg && arg.backup && saveCalls >= checkpointThrowOn) {
          return Promise.reject(new Error('Simulated IPC checkpoint failure'));
        }
        return lib.backupSave(arg);
      },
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
    async readFreshMuteOutput() {
      trace.push('mute:read-fresh');
      if (!freshMuteOk) {
        return { ok: false, fresh: false, reportedMuteOutput: null, reportedMuteOutputRaw: null, error: 'Fresh Mute readback timed out' };
      }
      const raw = freshMuteRaw !== undefined ? freshMuteRaw : (muteOutput ? 1 : 0);
      return {
        ok: true,
        fresh: true,
        reportedMuteOutputRaw: raw,
        reportedMuteOutput: raw === 1 ? true : raw === 0 ? false : null,
      };
    },
    async setAndConfirmMuteOutput(want) {
      trace.push('mute:' + (want ? 'on' : 'off'));
      if (want && !confirmMuteOn) {
        const raw = confirmMuteOnRaw !== undefined ? confirmMuteOnRaw : (confirmMuteOnFresh ? 0 : null);
        return {
          ok: false,
          confirmed: false,
          fresh: confirmMuteOnFresh,
          reportedMuteOutputRaw: raw,
          reportedMuteOutput: confirmMuteOnFresh ? (raw === 1 ? true : raw === 0 ? false : null) : false,   // simulates stale cached OFF when fresh===false!
          error: 'Mute ON not confirmed',
        };
      }
      if (want && confirmMuteOnRaw !== undefined && confirmMuteOnRaw !== 1) {
        return {
          ok: true,
          confirmed: true,
          fresh: confirmMuteOnFresh,
          reportedMuteOutputRaw: confirmMuteOnRaw,
          reportedMuteOutput: true,
        };
      }
      if (!want && !confirmMuteOff) {
        return { ok: false, confirmed: false, fresh: false, reportedMuteOutput: true, reportedMuteOutputRaw: 1, error: 'Mute OFF not confirmed' };
      }
      muteOutput = Boolean(want);
      return { ok: true, confirmed: true, fresh: true, reportedMuteOutput: muteOutput, reportedMuteOutputRaw: muteOutput ? 1 : 0 };
    },
    async loadAndSettlePreset(n, { originRestore = false } = {}) {
      trace.push((originRestore ? 'restore-origin:' : 'switch:') + n);
      switchedPresets.push(n);
      if (hiddenLeftoverSlots.includes(n)) throw new Error('BUG: empty slot ' + n + ' with hidden leftovers must NEVER be loaded!');
      if (originRestore && failOriginRestore) {
        return { ok: false, error: 'Origin preset ' + n + ' failed to reload.' };
      }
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
  // 1. Which presets are empty is the core's rule: test/empty-preset-test.js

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
        appVersion: '1.3.1',
        firmware: '2.3.0',
        exportedAt: '2026-12-21T10:15:30Z',
        pedal: { footswitches: { IA: 1, IB: null, IIA: null, IIB: null }, captureSlots: [], cabSlots: [] },
        entriesByNumber: new Map(Array.from({ length: 64 }, (_, i) => [i + 1, { number: i + 1, status: 'empty', preset: null }])),
      });
      const forced = B.buildBackupDocument({ formatVersion: '1.1', appVersion: null, firmware: null, exportedAt: null, pedal: null, entriesByNumber: new Map() });
      check('a backup is always written as 1.0, whatever version a caller names', sampleBackup.formatVersion === '1.0' && forced.formatVersion === '1.0', forced.formatVersion);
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
      const tmpCrash = fs.mkdtempSync(path.join(os.tmpdir(), 'nano-backup-crash-'));
      try {
        const libCrash = createPresetLibrary({ dir: tmpCrash, formatDir });
        const cCrash = await libCrash.backupCreate({
          startedAt: '2026-12-21T10:20:00Z',
          manifest: { state: 'in_progress', inProgress: true, originPreset: 5, originalMuteOutput: false, muteWasForcedOn: true, muteConfirmed: true },
        });
        const crashFound = await libCrash.backupInterrupted();
        check('backupInterrupted detects leftover inProgress manifest even if marker file is missing',
          crashFound.ok && crashFound.interrupted && crashFound.interrupted.backupId === cCrash.backupId && crashFound.interrupted.originPreset === 5,
          crashFound);
        await libCrash.backupClearInterrupted({ backupId: cCrash.backupId, muteRestored: true });
        const afterClear = await libCrash.backupInterrupted();
        check('backupClearInterrupted clears recovery state cleanly',
          afterClear.ok && afterClear.interrupted === null, afterClear);
      } finally {
        fs.rmSync(tmpCrash, { recursive: true, force: true });
      }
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
        && p7.preset.cab['x-toneUnread'] === true && p7.preset.cab.level.raw === undefined && onDisk.backup.presets[0].preset.cab['x-toneUnread'] === undefined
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
      check('unread active FX and missing expression produce status:"partial", complete:false, and freshly confirm pre-existing Mute ON',
        res.ok && res.state === B.STATES.PARTIAL && res.complete === false
        && res.counts.partial === 2 && res.counts.ok === 0 && res.counts.empty === 62
        && env.trace.includes('mute:read-fresh')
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

  // 9. Astra Finding 1 (P0): cached Mute ON without fresh readback OR non-1 nonzero byte MUST abort with ZERO switches
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nano-backup-f1-'));
    try {
      const lib = createPresetLibrary({ dir: tmp, formatDir });
      // 9a: cached Mute ON when fresh readback fails/drops
      const envCached = makeMockBackupEnv({ lib, initialMute: true, freshMuteOk: false });
      const resCached = await B.runBackup({ env: envCached, checker });
      check('Finding 1a (P0): cached Mute ON without fresh readback aborts with mute_unconfirmed and ZERO switches',
        !resCached.ok && resCached.code === 'mute_unconfirmed' && resCached.switchedAny === false && envCached.switchedPresets.length === 0,
        { resCached, trace: envCached.trace });

      // 9b: cached Mute ON when pedal reports non-1 nonzero byte (e.g. field 16 = 2)
      const envNonOneCached = makeMockBackupEnv({ lib, initialMute: true, freshMuteRaw: 2 });
      const resNonOneCached = await B.runBackup({ env: envNonOneCached, checker });
      check('Finding 1b (P0): non-1 nonzero field 16 byte (2) on fresh readback is rejected with ZERO switches',
        !resNonOneCached.ok && resNonOneCached.code === 'mute_unconfirmed' && resNonOneCached.switchedAny === false && envNonOneCached.switchedPresets.length === 0,
        { resNonOneCached, trace: envNonOneCached.trace });

      // 9c: post-write Mute ON reply carrying non-1 nonzero byte (2) or non-fresh reply is rejected
      const envNonOneWrite = makeMockBackupEnv({ lib, initialMute: false, confirmMuteOn: true, confirmMuteOnRaw: 2 });
      const resNonOneWrite = await B.runBackup({ env: envNonOneWrite, checker });
      check('Finding 1c (P0): post-write Mute ON with non-1 nonzero byte (2) aborts with ZERO switches',
        !resNonOneWrite.ok && resNonOneWrite.code === 'mute_unconfirmed' && resNonOneWrite.switchedAny === false && envNonOneWrite.switchedPresets.length === 0,
        { resNonOneWrite, trace: envNonOneWrite.trace });
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }

  // 10. Astra Finding 2 (P1): dropped post-write readback / stale OFF MUST NOT clear recovery marker!
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nano-backup-f2-'));
    try {
      const lib = createPresetLibrary({ dir: tmp, formatDir });
      const env = makeMockBackupEnv({ lib, initialMute: false, confirmMuteOn: false, confirmMuteOnFresh: false });
      const res = await B.runBackup({ env, checker });
      const intr = await lib.backupInterrupted();
      check('Finding 2 (P1): dropped readback / stale OFF after Mute ON write keeps interrupted recovery marker on disk',
        !res.ok && res.code === 'mute_unconfirmed'
        && intr.ok && intr.interrupted !== null
        && intr.interrupted.backupId === res.backupId
        && intr.interrupted.muteWasForcedOn === true
        && fs.existsSync(path.join(tmp, 'backups', INTERRUPTED_FILENAME)),
        { res, intr });
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }

  // 11. Astra Finding 3 (P1): failed origin restore MUST NOT unmute silently or claim success!
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nano-backup-f3-'));
    try {
      const lib = createPresetLibrary({ dir: tmp, formatDir });
      const env = makeMockBackupEnv({ lib, usedPresets: [1, 2, 3], originPreset: 2, initialMute: false, failOriginRestore: true });
      const res = await B.runBackup({ env, checker });
      const intr = await lib.backupInterrupted();
      check('Finding 3 (P1): failed origin restore keeps Mute ON (does NOT unmute), keeps recovery marker, and does NOT claim DONE/ok',
        res.ok === false && res.state !== B.STATES.DONE && res.originRestored === false
        && !env.trace.includes('mute:off') && env.muteOutput === true
        && res.muteRestored === false && Boolean(res.originRestoreWarning)
        && intr.ok && intr.interrupted !== null && intr.interrupted.muteWasForcedOn === true,
        { state: res.state, ok: res.ok, originRestored: res.originRestored, muteRestored: res.muteRestored, mute: env.muteOutput, trace: env.trace, intr });
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }

  // 12. Astra Finding 4 (P1): empty origin preset MUST NEVER be reloaded on return!
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nano-backup-f4-'));
    try {
      const lib = createPresetLibrary({ dir: tmp, formatDir });
      // Origin preset 26 is empty (and planted in hiddenLeftoverSlots so loading it throws!).
      const env = makeMockBackupEnv({ lib, usedPresets: [1, 2], originPreset: 26, initialMute: false, hiddenLeftoverSlots: [26] });
      const res = await B.runBackup({ env, checker });
      check('Finding 4 (P1): empty origin preset is never reloaded on return and is explicitly noted',
        res.ok === true && res.complete === true
        && !env.switchedPresets.includes(26)
        && !env.trace.includes('restore-origin:26')
        && res.originSkippedEmpty === true
        && Boolean(res.originNote)
        && env.muteOutput === false && res.muteRestored === true,
        { res: { ok: res.ok, state: res.state, originSkippedEmpty: res.originSkippedEmpty, originNote: res.originNote, muteRestored: res.muteRestored }, switched: env.switchedPresets, trace: env.trace });
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }

  // 13. Astra Finding 5 (P1): rejected checkpoint IPC MUST still run pedal cleanup (return to origin + restore Mute)!
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nano-backup-f5-'));
    try {
      const lib = createPresetLibrary({ dir: tmp, formatDir });
      const env = makeMockBackupEnv({ lib, usedPresets: [1, 2, 3, 4, 5], originPreset: 2, initialMute: false, checkpointThrowOn: 3 });
      let threw = false;
      let res = null;
      try {
        res = await B.runBackup({ env, checker, timing: { checkpointEvery: 2 } });
      } catch {
        threw = true;
      }
      check('Finding 5 (P1): rejected checkpoint IPC still runs origin return + Mute restore and surfaces error + cleanup outcome',
        !threw && res && res.ok === false
        && env.currentPreset === 2 && env.muteOutput === false
        && res.originRestored === true && res.muteRestored === true
        && /Simulated IPC checkpoint failure/i.test(String(res.error || '') + JSON.stringify(res.errors || [])),
        { threw, state: res && res.state, current: env.currentPreset, mute: env.muteOutput, err: res && res.error, errors: res && res.errors });
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }

  // 14. Astra Finding 6 (P1): .index.lock flock, finalized-folder guard, and validate manifest BEFORE writing JSON!
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nano-backup-f6-'));
    try {
      const lib = createPresetLibrary({ dir: tmp, formatDir, lockTimeoutMs: 250 });
      const c = await lib.backupCreate({ startedAt: '2026-12-21T11:00:00Z', manifest: { state: 'in_progress', inProgress: true, originPreset: 2 } });
      const emptyBackup = B.buildBackupDocument({
        appVersion: '1.3.1',
        firmware: '2.3.0',
        exportedAt: '2026-12-21T11:00:00Z',
        pedal: { footswitches: { IA: 1, IB: null, IIA: null, IIB: null }, captureSlots: [], cabSlots: [] },
        entriesByNumber: new Map(Array.from({ length: 64 }, (_, i) => [i + 1, { number: i + 1, status: 'empty', preset: null }])),
      });

      // 14a: Invalid manifest (e.g. contains serialNumber or bad type) must fail BEFORE writing backup.nano-backup.json!
      const badManifestSave = await lib.backupSave({
        backupId: c.backupId,
        backup: emptyBackup,
        manifest: 'not-an-object',
      });
      const jsonWrittenOnBadManifest = fs.existsSync(path.join(tmp, 'backups', c.backupId, BACKUP_FILENAME));
      check('Finding 6a (P1): invalid manifest is rejected BEFORE writing backup.nano-backup.json',
        !badManifestSave.ok && !jsonWrittenOnBadManifest,
        { badManifestSave, jsonWrittenOnBadManifest });

      // 14b: Finalize folder, then verify subsequent backupSave refuses to overwrite finalized folder!
      const fin = await lib.backupSave({
        backupId: c.backupId,
        backup: emptyBackup,
        manifest: { state: 'complete', inProgress: false, interrupted: false, incomplete: false, muteConfirmed: true, muteRestored: true, relinkedWarningShown: true },
        interruptedMarker: null,
      });
      const overwriteAttempt = await lib.backupSave({
        backupId: c.backupId,
        backup: emptyBackup,
        manifest: { state: 'partial', inProgress: false },
      });
      check('Finding 6b (P1): finalized backup folder refuses subsequent backupSave overwrite',
        fin.ok && !overwriteAttempt.ok && overwriteAttempt.finalized === true,
        { finOk: fin.ok, overwriteAttempt });

      // 14c: Shared persistent .index.lock flock blocks backupCreate while external holder owns .index.lock
      const lockPath = path.join(tmp, '.index.lock');
      const held = await spawnFlockHolder(lockPath, 2000);
      let blockedRes = null;
      try {
        blockedRes = await lib.backupCreate({ startedAt: '2026-12-21T11:05:00Z', manifest: { state: 'in_progress', inProgress: true } });
      } finally {
        if (held && held.child) {
          const closed = new Promise((resolve) => held.child.once('close', resolve));
          try { held.child.stdin.end(); } catch { /* ignore */ }
          await closed;
        }
      }
      check('Finding 6c (P1): backup operations coordinate under shared persistent .index.lock flock',
        held.ok && blockedRes && !blockedRes.ok && /lock/i.test(blockedRes.error || ''),
        { heldOk: held.ok, blockedRes });

      // 14d (Round-2 Finding 3a): parseable invalid existing manifest (e.g. {}) MUST fail closed, NOT default to in_progress!
      const cInvalid = await lib.backupCreate({ startedAt: '2026-12-21T11:06:00Z', manifest: { state: 'in_progress', inProgress: true } });
      fs.writeFileSync(path.join(tmp, 'backups', cInvalid.backupId, MANIFEST_FILENAME), '{}\n', 'utf8');
      const overwriteInvalid = await lib.backupSave({
        backupId: cInvalid.backupId,
        backup: emptyBackup,
        manifest: { state: 'complete', inProgress: false },
      });
      const jsonWrittenOnInvalid = fs.existsSync(path.join(tmp, 'backups', cInvalid.backupId, BACKUP_FILENAME));
      check('Round-2 Finding 3a (P1): parseable invalid existing manifest ({}) fails closed and refuses overwrite',
        !overwriteInvalid.ok && /invalid|corrupt/i.test(overwriteInvalid.error || '') && !jsonWrittenOnInvalid,
        { overwriteInvalid, jsonWrittenOnInvalid });

      // 14d-bis (Round-3 P1): markerless recovery MUST ignore invalid existing manifest ({}) rather than turning it into inProgress:true!
      const tmpInvalidRec = fs.mkdtempSync(path.join(os.tmpdir(), 'nano-backup-inv-rec-'));
      try {
        const libInvRec = createPresetLibrary({ dir: tmpInvalidRec, formatDir });
        const cInvRec = await libInvRec.backupCreate({ startedAt: '2026-12-21T11:06:30Z', manifest: { state: 'in_progress', inProgress: true } });
        fs.writeFileSync(path.join(tmpInvalidRec, 'backups', cInvRec.backupId, MANIFEST_FILENAME), '{}\n', 'utf8');
        const invRec = await libInvRec.backupInterrupted();
        check('Round-3 P1: markerless backupInterrupted ignores invalid {} manifest instead of treating it as inProgress:true',
          invRec.ok && invRec.interrupted === null,
          invRec);
      } finally {
        fs.rmSync(tmpInvalidRec, { recursive: true, force: true });
      }

      // 14e (Round-2 Finding 3b): backup-only save (without manifest arg) updates manifest backupSha256 atomically so backupGet succeeds!
      const cBackupOnly = await lib.backupCreate({ startedAt: '2026-12-21T11:07:00Z', manifest: { state: 'in_progress', inProgress: true, originPreset: 2 } });
      const firstSave = await lib.backupSave({
        backupId: cBackupOnly.backupId,
        backup: emptyBackup,
        manifest: { state: 'in_progress', inProgress: true, originPreset: 2 },
      });
      const updatedBackup = structuredClone(emptyBackup);
      updatedBackup.origin.exportedAt = '2026-12-21T11:07:30Z';
      const backupOnlySave = await lib.backupSave({
        backupId: cBackupOnly.backupId,
        backup: updatedBackup,
      });
      const afterBackupOnly = await lib.backupGet({ backupId: cBackupOnly.backupId });
      check('Round-2 Finding 3b (P1): backup-only save keeps manifest backupSha256 consistent so backupGet passes integrity check',
        firstSave.ok && backupOnlySave.ok && backupOnlySave.sha256 !== firstSave.sha256
        && afterBackupOnly.ok && afterBackupOnly.manifest.backupSha256 === backupOnlySave.sha256
        && afterBackupOnly.backup.origin.exportedAt === '2026-12-21T11:07:30Z',
        { firstSha: firstSave.sha256, secondSha: backupOnlySave.sha256, afterBackupOnly });
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }

  // Unsaved edits (or a refused switch that leaves them unknown) stop the run: no more switches, no return, no unmute.
  {
    const run1 = async (arrange) => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nano-backup-dirty-'));
      try {
        const lib = createPresetLibrary({ dir: tmp, formatDir });
        const env = makeMockBackupEnv({ lib, usedPresets: [1, 2, 3], originPreset: 1, initialMute: false });
        arrange(env);
        const res = await B.runBackup({ env, checker });
        return { env, res };
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    };
    const held = ({ env, res }) => !res.ok && res.state !== B.STATES.DONE && res.muteRestored === false && env.muteOutput === true
      && !env.trace.includes('mute:off') && !env.trace.includes('switch:3') && !env.trace.includes('restore-origin:1');
    const seen = (o) => ({ state: o.res.state, ok: o.res.ok, muteRestored: o.res.muteRestored, trace: o.env.trace });

    const blip = await run1((env) => {
      let told = false;   // dirty once, then a later state read says clean
      env.isDirty = () => { const d = !told && env.switchedPresets.includes(2); if (d) told = true; return d; };
    });
    check('dirty seen once during a backup is latched: no further switch, no return home, Mute stays ON', held(blip), seen(blip));

    const refused = await run1((env) => {
      const load = env.loadAndSettlePreset;
      env.loadAndSettlePreset = async (n, o) => {
        const r = await load.call(env, n, o);
        return n === 2 ? { ok: false, refused: true, dirty: true, error: 'The pedal refused to switch to preset 2; it is on preset 1.' } : r;
      };
    });
    check('a refused switch that leaves unsaved edits stops the backup: nothing more switched, Mute stays ON', held(refused), seen(refused));

    const home = await run1((env) => {
      const load = env.loadAndSettlePreset;
      env.loadAndSettlePreset = async (n, o) => (o && o.originRestore
        ? (await load.call(env, n, o), { ok: true, dirty: true })
        : load.call(env, n, o));
    });
    check('unsaved edits found on the way home keep Mute ON', !home.res.ok && home.res.muteRestored === false && home.env.muteOutput === true && !home.env.trace.includes('mute:off'), seen(home));
  }

  console.log(`\n${passed}/${passed + failed} passed`);
  process.exit(failed ? 1 : 0);
}

run().catch((err) => { console.error(err); process.exit(1); });
