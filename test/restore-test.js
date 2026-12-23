#!/usr/bin/env node
'use strict';

// Unit tests for Phase D: full & selected-preset restore engine, dry-run analyzer,
// strict read-back comparator (±0 int/byte/enum, ±1e-4 float32, cabSlot -1->N warning),
// fail-closed digest & mute verification, resume journal identity protection, and verified local IR lookup.
// Runs in plain Node without Electron: npm run test:restore (also part of npm run test:preset).

require('./temp-home');   // first: never the user's own library
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const F = require('../pro/preset-format');
const IO = require('../pro/preset-io');
const B = require('../pro/backup-restore');
const { loadFormat } = require('../src/preset-files');
const {
  createPresetLibrary,
  RESTORE_JOURNAL_FILENAME,
} = require('../src/preset-library');

const formatDir = path.join(__dirname, '..', 'format');
const { presetSchema, backupSchema, effects } = loadFormat(formatDir);
const checker = F.createChecker({ presetSchema, backupSchema, effects });
const EXAMPLE_PRESET = JSON.parse(fs.readFileSync(path.join(formatDir, 'examples', 'blues-club.nano-preset.json'), 'utf8'));
const EXAMPLE_BACKUP = JSON.parse(fs.readFileSync(path.join(formatDir, 'examples', 'whole-pedal.nano-backup.json'), 'utf8'));

let passed = 0;
let failed = 0;
function check(name, ok, detail) {
  if (ok) {
    passed++;
    console.log('PASS ' + name);
  } else {
    failed++;
    console.error('FAIL ' + name + (detail === undefined ? '' : '  — ' + (typeof detail === 'string' ? detail : JSON.stringify(detail))));
  }
}

function makeMinimalWav(payloadBytes = 64) {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + payloadBytes, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(48000, 24);
  header.writeUInt32LE(96000, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(payloadBytes, 40);
  return Buffer.concat([header, Buffer.alloc(payloadBytes, 0x22)]);
}

function makeBackupPreset(name, overrides = {}) {
  const p = structuredClone(EXAMPLE_PRESET.preset);
  p.name = name;
  p.tempo = { value: overrides.tempo || 110, unit: 'BPM' };
  p.gate = { on: true, reduction: { value: 30, unit: '%', raw: 138 } };
  p.amp = {
    gain: { value: 5.5, raw: 140 },
    bass: { value: 5.0, raw: 128 },
    mid: { value: 5.2, raw: 133 },
    treble: { value: 6.0, raw: 153 },
    level: { value: 5.0, raw: 128 },
  };
  p.capture = {
    on: true,
    source: 'factory',
    name: overrides.captureName || 'Silver Jubilee Ch1',
    hash: overrides.captureHash !== undefined ? overrides.captureHash : 'a'.repeat(64),
    cloudId: overrides.captureCloudId || null,
    author: 'Neural DSP',
    slotHint: overrides.captureSlotHint !== undefined ? overrides.captureSlotHint : 1,
    fromLibrary: false,
    volume: { value: 0, unit: 'dB', raw: 128 },
  };
  p.cab = {
    on: true,
    source: overrides.cabSource || 'factory',
    name: overrides.cabName || '412 V30',
    cloudId: overrides.cabCloudId || null,
    slotHint: overrides.cabSlotHint !== undefined ? overrides.cabSlotHint : 1,
    fromLibrary: false,
    mic: overrides.cabMic !== undefined ? overrides.cabMic : 'Dynamic 57',
    position: overrides.cabPos !== undefined ? overrides.cabPos : 3,
    level: { value: 0, unit: 'dB', raw: 0.66212219 },
    highPass: { value: 80, unit: 'Hz', raw: 0.253573 },
    lowPass: { value: 9000, unit: 'Hz', raw: 0.602087 },
    ...(overrides.cabWav ? { wav: overrides.cabWav } : {}),
  };
  p.effects = {
    pre1: {
      model: 'Green 808',
      id: 27,
      on: true,
      params: {
        Overdrive: { value: 4.0, raw: 0.4 },
        Tone: { value: 6.0, raw: 0.6 },
        Level: { value: 50, unit: '%', raw: 0.5 },
      },
    },
    pre2: null,
    // Switched-off unread effect: must NEVER trigger type-137!
    post1: { model: 'Chorus 229T', id: 7023, on: false, unread: true },
    post2: null,
    post3: {
      model: 'Hall',
      id: 8003,
      on: true,
      params: {
        Mix: { value: 25, unit: '%', raw: 0.25 },
        Decay: { value: 2.5, unit: 's', raw: 0.24 },
        'Pre Delay': { value: 20, unit: 'ms', raw: 0.2 },
        'High Pass': { value: 410, unit: 'Hz', raw: 0.5 },
        'Low Pass': { value: 6400, unit: 'Hz', raw: 0.5 },
      },
    },
  };
  if (overrides.effects) Object.assign(p.effects, overrides.effects);
  return p;
}

function makeTestBackupDoc(presetsMap = new Map(), pedalOverrides = {}) {
  const presets = [];
  for (let i = 1; i <= 64; i++) {
    if (presetsMap.has(i)) {
      const p = presetsMap.get(i);
      presets.push(p === null ? { number: i, status: 'empty', preset: null } : { number: i, status: 'ok', preset: p });
    } else {
      presets.push({ number: i, status: 'empty', preset: null });
    }
  }
  return {
    format: 'nano-backup',
    formatVersion: F.VERSION,
    origin: {
      app: 'Nano Cortex Editor',
      appVersion: '1.3.1',
      firmware: '2.3.0',
      exportedAt: '2026-12-21T17:00:00Z',
    },
    complete: true,
    pedal: {
      footswitches: { IA: 1, IB: 2, IIA: 3, IIB: 4 },
      captureSlots: [{ slot: 1, source: 'factory', name: 'Silver Jubilee Ch1', hash: 'a'.repeat(64), cloudId: null, author: 'Neural DSP' }],
      cabSlots: [{ slot: 1, source: 'factory', name: '412 V30', cloudId: null, mic: 'Dynamic 57', position: 3 }],
      ...pedalOverrides,
    },
    presets,
  };
}

function actualMatchingPlan(plan, preset, overrides = {}) {
  const actualEffects = {};
  for (const slot of IO.SLOTS) {
    const fx = plan.effects[slot];
    if (!fx || fx.action === 'clear') {
      actualEffects[slot] = { model: 'None', on: false, paramsFresh: false, params: [] };
    } else if (fx.action === 'skip-newer') {
      actualEffects[slot] = { model: 'None', on: false, paramsFresh: false, params: [] };
    } else {
      actualEffects[slot] = {
        model: fx.model,
        on: fx.on,
        paramsFresh: fx.on && !fx.unread,
        params: fx.on && !fx.unread ? fx.params.map((p) => ({ name: p.name, value: p.value, raw: p.raw })) : [],
      };
    }
  }
  return {
    name: preset.name,
    gate: { on: plan.gate.on, raw: plan.gate.raw },
    amp: { ...plan.amp },
    capture: {
      on: plan.capture.action === 'select-slot',
      name: plan.capture.name || '',
      volumeDb: plan.capture.volumeDb,
      volumeRaw: plan.capture.volumeRaw,
    },
    cab: {
      on: plan.cab.action === 'select-slot',
      slot: plan.cab.slot || 1,
      name: plan.cab.name || '',
      mic: plan.cab.wantMic || 'Dynamic 57',
      position: plan.cab.wantPos || 3,
      micVerified: true,
      toneKnown: true,
      levelDb: plan.cab.tone.levelDb,
      highPassHz: plan.cab.tone.highPassHz,
      lowPassHz: plan.cab.tone.lowPassHz,
      levelRaw: plan.cab.tone.levelRaw,
      hpRaw: plan.cab.tone.hpRaw,
      lpRaw: plan.cab.tone.lpRaw,
    },
    effects: actualEffects,
    tempo: plan.tempo.bpm,
    expression: { fresh: true, sweeps: {}, switches: {} },
    ...overrides,
  };
}

function makeMockRestoreEnv({
  lib,
  initialUsed = [1, 2, 3, 4],
  initialNames = { 1: 'Old One', 2: 'Old Two', 3: 'Old Three', 4: 'Old Four' },
  originPreset = 2,
  initialMute = false,
  freshMuteRaw = undefined,
  freshMuteOk = true,
  confirmMuteOn = true,
  confirmMuteOnRaw = undefined,
  confirmMuteOnFresh = true,
  confirmMuteOff = true,
  disconnectOnSlot = null,
  mismatchOnceSlot = null,
  mismatchAlwaysSlot = null,
  cabRelinkSlot = null,
  originRestoreFail = false,
  originBecomesDirty = false,
  originChangesExternally = false,
} = {}) {
  let connected = true;
  let currentPreset = originPreset;
  let dirty = false;
  let muteOutput = initialMute;
  const emptySet = new Set();
  const presetNames = new Map();
  for (let i = 1; i <= 64; i++) {
    if (initialUsed.includes(i)) presetNames.set(i, initialNames[i] || ('Old ' + i));
    else emptySet.add(i);
  }
  const captureNames = new Map(Array.from({ length: 25 }, (_, i) => [i + 1, i === 0 ? 'Silver Jubilee Ch1' : 'Capture ' + (i + 1)]));
  const irNames = new Map(Array.from({ length: 5 }, (_, i) => [i + 1, i === 0 ? '412 V30' : 'Cab ' + (i + 1)]));
  const footswitches = { a1: 0, b1: 1, a2: 1, b2: 1 };
  const trace = [];
  const appliedPlans = new Map();
  const savedSlots = [];
  const deletedSlots = [];
  const type137Bypassed = [];
  let mismatchOnceDone = false;

  const env = {
    trace,
    savedSlots,
    deletedSlots,
    type137Bypassed,
    lastPlan: (n) => appliedPlans.get(n).plan,
    presetNames,
    emptySet,
    footswitches,
    get muteOutput() { return muteOutput; },
    set muteOutput(v) { muteOutput = v; },
    get currentPreset() { return currentPreset; },
    set currentPreset(v) { currentPreset = v; },
    get connected() { return connected; },
    set connected(v) { connected = v; },
    get dirty() { return dirty; },
    set dirty(v) { dirty = v; },

    isConnected: () => connected,
    isStillConnected: () => connected,
    isBusy: () => false,
    busyReason: () => '',
    isListReady: () => true,
    listUnknownReason: () => '',
    isDirty: () => dirty,
    getSelectedPreset: () => currentPreset,
    isPresetEmpty: (n) => emptySet.has(n),
    getPresetName: (n) => (emptySet.has(n) ? 'Empty' : (presetNames.get(n) || ('Preset ' + n))),
    getPresetNames: () => new Map(presetNames),
    getListToken: () => 1,
    isListStillValid: (tok) => connected && tok === 1,
    getCaptureSlotName: (s) => captureNames.get(s) || '',
    getFootswitchPreset: (k) => (Number.isInteger(footswitches[k]) ? footswitches[k] + 1 : null),
    fwAtLeast23: () => true,
    journal: {
      write: (arg) => lib.restoreJournalWrite(arg),
      clear: (arg) => lib.restoreJournalClear(arg),
    },
    buildPedalSnapshot() {
      return {
        captureSlots: captureNames,
        cabSlots: irNames,
        libraryFactory: [{ index: 0, name: 'Silver Jubilee Ch1', hash: 'a'.repeat(64) }],
        libraryUser: [],
        irFactory: [{ index: 0, name: '412 V30' }],
        irUser: [],
        currentCapture: { name: 'Silver Jubilee Ch1', id: 'a'.repeat(64) },
        activeCaptureSlot: 1,
        currentCab: { slot: 1, name: '412 V30', mic: 'Dynamic 57', position: 3 },
        currentEffects: Object.fromEntries(IO.SLOTS.map((s) => [s, { model: 'None', on: false }])),
        micsByCab: {},
        tempoLocked: false,
        tempoRange: { min: 40, max: 240, decimals: true },
      };
    },
    async readFreshListAndLibrary() {
      trace.push('read-list');
      return { ok: true, presetCount: 64, emptySet: new Set(emptySet), presetNames: new Map(presetNames) };
    },
    async readFreshMuteOutput() {
      trace.push('mute:read-fresh');
      if (!freshMuteOk) return { ok: false, fresh: false, reportedMuteOutput: null, reportedMuteOutputRaw: null, error: 'Mute read failed' };
      const raw = freshMuteRaw !== undefined ? freshMuteRaw : (muteOutput ? 1 : 0);
      return { ok: true, fresh: true, reportedMuteOutputRaw: raw, reportedMuteOutput: raw === 1 ? true : raw === 0 ? false : null };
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
          reportedMuteOutput: confirmMuteOnFresh ? (raw === 1 ? true : raw === 0 ? false : null) : false,
          error: 'Mute ON not confirmed',
        };
      }
      if (want && confirmMuteOnRaw !== undefined && confirmMuteOnRaw !== 1) {
        return { ok: true, confirmed: true, fresh: confirmMuteOnFresh, reportedMuteOutputRaw: confirmMuteOnRaw, reportedMuteOutput: true };
      }
      if (!want && !confirmMuteOff) {
        return { ok: false, confirmed: false, fresh: false, reportedMuteOutput: true, reportedMuteOutputRaw: 1, error: 'Mute OFF not confirmed' };
      }
      muteOutput = Boolean(want);
      return { ok: true, confirmed: true, fresh: true, reportedMuteOutput: muteOutput, reportedMuteOutputRaw: muteOutput ? 1 : 0 };
    },
    async loadAndSettlePreset(n, { originRestore = false } = {}) {
      trace.push((originRestore ? 'restore-origin:' : 'load:') + n);
      if (originRestore && originRestoreFail) return { ok: false, error: 'Origin load failed' };
      if (!originRestore && disconnectOnSlot === n) {
        connected = false;
        return { ok: false, error: 'Pedal disconnected' };
      }
      currentPreset = n;
      if (originRestore && originChangesExternally) currentPreset = (n % 64) + 1;
      return { ok: true };
    },
    async confirmPresetSettled(n) {
      if (originBecomesDirty) dirty = true;
      if (originChangesExternally) currentPreset = (n % 64) + 1;
      return connected && currentPreset === n && !dirty;
    },
    async deleteAndVerifyEmptyPreset(n) {
      trace.push('delete:' + n);
      deletedSlots.push(n);
      emptySet.add(n);
      presetNames.delete(n);
      return { ok: true, verifiedEmpty: true };
    },
    async applyPresetPlan({ slotNum, plan, options }) {
      trace.push('apply:' + slotNum);
      appliedPlans.set(slotNum, { plan, options });
      dirty = true;
      return { ok: true };
    },
    async savePresetSlot(n, name) {
      trace.push('save:' + n);
      savedSlots.push({ slot: n, name });
      presetNames.set(n, name);
      emptySet.delete(n);
      dirty = false;
      if (originBecomesDirty && n === originPreset) dirty = true;
      return { ok: true, name };
    },
    async reloadAndReadBackPreset(n, { expectOnFxSlots = [] } = {}) {
      trace.push('readback:' + n);
      const entry = appliedPlans.get(n);
      if (!entry) return { ok: false, actual: null, error: 'No plan' };
      // Verify bypassed FX were NEVER included in expectOnFxSlots (zero type-137!)
      for (const s of expectOnFxSlots) {
        const fx = entry.plan.effects[s];
        if (!fx || !fx.on || fx.unread) type137Bypassed.push(n + ':' + s);
      }
      const actual = actualMatchingPlan(entry.plan, entry.plan.preset);
      if (entry.options.missingCapture === 'bypass') actual.capture.on = false;
      if (entry.options.missingCab === 'bypass') actual.cab.on = false;
      if (cabRelinkSlot === n) {
        actual.cab.slot = 1;
        actual.cab.relinkedFromUnlinked = true;
      }
      if (mismatchOnceSlot === n && !mismatchOnceDone) {
        mismatchOnceDone = true;
        actual.amp.gain = (actual.amp.gain + 15) % 256;
      }
      if (mismatchAlwaysSlot === n) {
        actual.amp.gain = (actual.amp.gain + 12) % 256;
      }
      return { ok: true, actual };
    },
    async assignFootswitchQuiet(slotKey, presetIndex) {
      trace.push('fs:' + slotKey + '=' + (presetIndex + 1));
      footswitches[slotKey] = presetIndex;
      return { ok: true };
    },
  };
  return env;
}

async function run() {
  const tmpRoot = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'nano-restore-d-'));
  try {
    const libDir = path.join(tmpRoot, 'Nano Cortex Library');
    const lib = createPresetLibrary({ dir: libDir, formatDir });

    // 1. validateBackupForRestore fails closed on malformed digests, manifestInvalid, in_progress, format errors
    {
      const validDoc = makeTestBackupDoc(new Map([[1, makeBackupPreset('Clean One')]]));
      const goodSha = 'a'.repeat(64);
      const okVal = B.validateBackupForRestore({
        backupId: '2026-12-21-170000',
        backup: validDoc,
        manifest: { schemaVersion: 1, backupId: '2026-12-21-170000', state: 'complete', inProgress: false, backupSha256: goodSha },
        manifestInvalid: false,
        digestVerified: true,
        checker,
      });
      const badManifest = B.validateBackupForRestore({
        backupId: '2026-12-21-170000',
        backup: validDoc,
        manifest: null,
        manifestInvalid: true,
        digestVerified: false,
        checker,
      });
      const inProgNullDigest = B.validateBackupForRestore({
        backupId: '2026-12-21-170000',
        backup: validDoc,
        manifest: { schemaVersion: 1, backupId: '2026-12-21-170000', state: 'in_progress', inProgress: true, backupSha256: null },
        manifestInvalid: false,
        digestVerified: false,
        checker,
      });
      const malformedDigest = B.validateBackupForRestore({
        backupId: '2026-12-21-170000',
        backup: validDoc,
        manifest: { schemaVersion: 1, backupId: '2026-12-21-170000', state: 'complete', inProgress: false, backupSha256: 'not-a-sha256' },
        manifestInvalid: false,
        digestVerified: true,
        checker,
      });
      const unverifiedDigest = B.validateBackupForRestore({
        backupId: '2026-12-21-170000',
        backup: validDoc,
        manifest: { schemaVersion: 1, backupId: '2026-12-21-170000', state: 'complete', inProgress: false, backupSha256: goodSha },
        manifestInvalid: false,
        digestVerified: false,
        checker,
      });
      const badSchemaDoc = { ...validDoc, format: 'not-a-backup' };
      const badFormat = B.validateBackupForRestore({
        backupId: '2026-12-21-170000',
        backup: badSchemaDoc,
        manifest: { schemaVersion: 1, backupId: '2026-12-21-170000', state: 'complete', inProgress: false, backupSha256: goodSha },
        manifestInvalid: false,
        digestVerified: true,
        checker,
      });
      check('validateBackupForRestore accepts verified backup and fails closed on manifestInvalid, in_progress, malformed/unverified digest, and format errors',
        okVal.ok && okVal.backupSha256 === goodSha
        && !badManifest.ok && badManifest.code === 'manifest_invalid'
        && !inProgNullDigest.ok && inProgNullDigest.code === 'backup_in_progress'
        && !malformedDigest.ok && malformedDigest.code === 'digest_unverified'
        && !unverifiedDigest.ok && unverifiedDigest.code === 'digest_unverified'
        && !badFormat.ok && badFormat.code === 'format_invalid',
        { okVal: okVal.ok, badManifest, inProgNullDigest, malformedDigest, unverifiedDigest, badFormat });
    }

    // 2. Dry-run conflict analysis: hash/name matching, valid UUID cloudId only, verified local IR lookup, slot/footswitch diffs, cab-relink warning
    {
      const validUuid = '12345678-abcd-4321-8765-abcdef012345';
      const missingCapPreset = makeBackupPreset('Cloud Rig', {
        captureName: 'Missing Cloud Cap',
        captureHash: 'c'.repeat(64),
        captureCloudId: validUuid,
        cabName: 'Missing Local IR',
        cabSource: 'cloud',
        cabMic: null,
        cabPos: null,
        cabCloudId: null,
      });
      const doc = makeTestBackupDoc(new Map([[1, makeBackupPreset('Clean One')], [2, missingCapPreset]]));
      const localIrMap = new Map([['cab:missing local ir', { ok: true, found: true, md5: 'd'.repeat(32), bytesLength: 4096, filename: 'missing-local-ir.wav' }]]);
      const dry = B.analyzeRestoreDryRun({
        backup: doc,
        pedal: {
          captureSlots: new Map([[1, 'Silver Jubilee Ch1']]),
          cabSlots: new Map([[1, '412 V30']]),
          libraryFactory: [{ index: 0, name: 'Silver Jubilee Ch1', hash: 'a'.repeat(64) }],
          libraryUser: [],
          irFactory: [{ index: 0, name: '412 V30' }],
          irUser: [],
          emptyPresets: new Set(Array.from({ length: 61 }, (_, i) => i + 4)), // 1,2,3 used on pedal -> 3 should be deleted!
          footswitches: { IA: 1, IB: 5, IIA: 3, IIB: 4 },
        },
        localIrMap,
        mode: 'full',
      });
      check('analyzeRestoreDryRun detects missing capture (with valid UUID), missing cab (with verified local IR), empty slots to delete, footswitch diffs, and cab-relink warning',
        dry.missingCaptures.length === 1 && dry.missingCaptures[0].cloudId === validUuid && dry.missingCaptures[0].usedByPresets.join(',') === '2'
        && dry.missingCabs.length === 1 && dry.missingCabs[0].localIr && dry.missingCabs[0].localIr.md5 === 'd'.repeat(32)
        && dry.emptySlotOps.toDelete.join(',') === '3'
        && dry.footswitchDiffs.length === 1 && dry.footswitchDiffs[0].label === 'IB' && dry.footswitchDiffs[0].backupPreset === 2
        && /cabSlot -1/i.test(dry.cabRelinkWarning),
        dry);
    }

    // 3. compareRestoredPreset: exact ±0 int/byte/enum, ±1e-4 float32, cabSlot -1->N warning, bypassed FX ignored
    {
      const pUnlinked = makeBackupPreset('Preset One', { cabSlotHint: null });
      const pedalSnap = {
        captureSlots: new Map([[1, 'Silver Jubilee Ch1']]),
        cabSlots: new Map([[1, '412 V30']]),
        libraryFactory: [{ index: 0, name: 'Silver Jubilee Ch1', hash: 'a'.repeat(64) }],
        libraryUser: [],
        irFactory: [{ index: 0, name: '412 V30' }],
        irUser: [],
        currentCab: { slot: 1, name: '412 V30', mic: 'Dynamic 57', position: 3 },
        currentEffects: Object.fromEntries(IO.SLOTS.map((s) => [s, { model: 'None', on: false }])),
        tempoLocked: false,
        tempoRange: { min: 40, max: 240, decimals: true },
      };
      const plan = IO.planImport({ preset: pUnlinked, pedal: pedalSnap, effects });

      // 3a. Exact match within float32 ±1e-4 + cabSlot -1 -> 1 warning -> verified_with_warnings (NOT mismatch!)
      const actGood = actualMatchingPlan(plan, pUnlinked);
      actGood.cab.levelRaw = plan.cab.tone.levelRaw + 8e-5; // within 1e-4!
      actGood.effects.pre1.params[0].raw = plan.effects.pre1.params[0].raw - 9e-5; // within 1e-4!
      const cmpWarn = B.compareRestoredPreset({ expectedPreset: pUnlinked, plan, options: {}, actual: actGood, presetIO: IO });
      check('compareRestoredPreset accepts ±1e-4 float32 and logs cabSlot -1->1 as verified_with_warnings (not fatal)',
        cmpWarn.status === 'verified_with_warnings' && cmpWarn.diffs.length === 0 && cmpWarn.warnings.some((w) => /cabSlot from -1 to slot 1/i.test(w)),
        cmpWarn);

      // 3b. Float32 delta > 1e-4 (2e-4) -> mismatch!
      const actBadFloat = actualMatchingPlan(plan, pUnlinked);
      actBadFloat.cab.levelRaw = plan.cab.tone.levelRaw + 2e-4;
      const cmpBadFloat = B.compareRestoredPreset({ expectedPreset: pUnlinked, plan, options: {}, actual: actBadFloat, presetIO: IO });
      check('compareRestoredPreset rejects float32 delta > 1e-4',
        cmpBadFloat.status === 'mismatch' && cmpBadFloat.diffs.some((d) => /Cab level raw/i.test(d)),
        cmpBadFloat);

      // 3c. Integer/byte delta of ±1 -> mismatch (strict ±0 tolerance!)
      const actBadInt = actualMatchingPlan(plan, pUnlinked);
      actBadInt.amp.gain = plan.amp.gain + 1;
      const cmpBadInt = B.compareRestoredPreset({ expectedPreset: pUnlinked, plan, options: {}, actual: actBadInt, presetIO: IO });
      check('compareRestoredPreset enforces strict ±0 tolerance on integer/byte controls',
        cmpBadInt.status === 'mismatch' && cmpBadInt.diffs.some((d) => /Amp gain raw/i.test(d)),
        cmpBadInt);
    }

    // 3d. A cab tone that is unread in the backup (x-toneUnread): the real apply sends no level or filter write, the
    // read-back doesn't ask for the tone, and the pedal's own values are a warning, not a mismatch.
    {
      const preset = makeBackupPreset('Library Cab', { cabSlotHint: null });
      Object.assign(preset.cab, {
        fromLibrary: true, level: { value: 0, unit: 'dB' }, highPass: { value: 20, unit: 'Hz' }, lowPass: { value: 20000, unit: 'Hz' }, 'x-toneUnread': true,
      });
      const imp = await lib.importBackup({ backup: makeTestBackupDoc(new Map([[1, preset]])), mode: 'add-backup' });
      const got = await lib.backupGet({ backupId: imp.backupId });
      const env = makeMockRestoreEnv({ lib });
      const cabWrites = [], toneAsked = [];
      const mockApply = env.applyPresetPlan, mockRead = env.reloadAndReadBackPreset;
      env.applyPresetPlan = async (arg) => {
        await mockApply(arg);
        const yes = async () => true;
        return IO.applyImportPlan({
          plan: arg.plan,
          options: arg.options,
          env: {
            isLocked: () => '', setFileBusy() {}, getBlockOn: () => false, markBlockParamsKnown() {}, confirmCabSlot: yes,
            setGate: yes, setAmp: yes, setCaptureSlot: yes, setCaptureVolume: yes, setCabMic: yes, setBlockOn: yes, clearBlock: yes,
            setBlockModel: yes, setBlockParam: yes, setTempo: yes, setExpression: yes,
            setCabSlot: async (n) => { cabWrites.push(['slot', n]); return true; },
            setCabTone: async (t) => { cabWrites.push(['tone', t]); return true; },
            readBack: async () => ({ ok: true, actual: null }),
          },
        });
      };
      env.reloadAndReadBackPreset = async (n, o) => {
        toneAsked.push(o.expectCabTone);
        const plan = env.lastPlan(n);
        const known = plan.cab.tone;
        if (!known) plan.cab.tone = {};   // only for the helper, which copies the plan's tone
        const r = await mockRead(n, o);
        plan.cab.tone = known;
        Object.assign(r.actual.cab, { toneKnown: true, levelDb: -3, highPassHz: 120, lowPassHz: 6000, levelRaw: 0.59, hpRaw: 0.31, lpRaw: 0.45 });
        return r;
      };
      const res = await B.runRestore({
        validatedBackup: B.validateBackupForRestore({
          backupId: got.backupId, backup: got.backup, manifest: got.manifest, digestVerified: got.digestVerified, checker,
        }),
        env, presetIO: IO, effects, options: { mode: 'selected', selectedSlots: [1] },
      });
      const slot = (res.slotOutcomes || []).find((s) => s.number === 1);
      check('restore of an unread cab tone: the cab slot is selected, zero level/HPF/LPF writes, verified with a warning',
        slot && slot.status === 'verified_with_warnings' && slot.diffs.length === 0
        && slot.warnings.some((w) => /Cab level and filters were unread/.test(w))
        && JSON.stringify(cabWrites) === '[["slot",1]]' && toneAsked.join() === 'false' && env.savedSlots.length === 1,
        { slot, cabWrites, toneAsked, res: slot ? undefined : res });
    }

    // 4. Storage layer: restore-journal identity protection + verified local IR lookup/read
    {
      const imp = await lib.importBackup({ backup: EXAMPLE_BACKUP, mode: 'add-backup' });
      const got = await lib.backupGet({ backupId: imp.backupId });
      const tokA = 'r_aaaaaaaaaaaaaaaaaaaaaaaa';
      const tokB = 'r_bbbbbbbbbbbbbbbbbbbbbbbb';

      // Create journal A
      const wA = await lib.restoreJournalWrite({
        backupId: imp.backupId,
        runToken: tokA,
        create: true,
        journal: {
          backupSha256: got.manifest.backupSha256,
          status: 'paused_disconnected',
          mode: 'selected',
          originPreset: 2,
          originalMuteOutput: null, // null must stay null, NEVER coerced to false!
          targetSlots: [1, 2],
          pendingSlots: [2],
          currentSlot: 2,
          completedSlots: { 1: { status: 'verified', name: 'Clean One', warnings: [], diffs: [], error: null } },
        },
      });
      const gA = await lib.restoreJournalGet();
      // Stale/wrong runToken clear MUST be refused!
      const badClear = await lib.restoreJournalClear({ backupId: imp.backupId, runToken: tokB });
      const stillThere = await lib.restoreJournalGet();
      // Conflicting create with different runToken MUST be refused!
      const conflictCreate = await lib.restoreJournalWrite({
        backupId: imp.backupId,
        runToken: tokB,
        create: true,
        journal: { backupSha256: got.manifest.backupSha256, status: 'in_progress', mode: 'full', originalMuteOutput: false, targetSlots: [1], pendingSlots: [1] },
      });
      // Exact matching (backupId, runToken) clear succeeds!
      const goodClear = await lib.restoreJournalClear({ backupId: imp.backupId, runToken: tokA });
      const gone = await lib.restoreJournalGet();

      check('restore-journal preserves originalMuteOutput:null, refuses mismatched runToken clear & conflicting create, and clears on exact identity match',
        wA.ok && gA.ok && gA.journal && gA.journal.originalMuteOutput === null && gA.journal.runToken === tokA
        && !badClear.ok && badClear.mismatch === true
        && stillThere.ok && stillThere.journal && stillThere.journal.runToken === tokA
        && !conflictCreate.ok && conflictCreate.conflict === true
        && goodClear.ok && goodClear.cleared === true
        && gone.ok && gone.journal === null,
        { wA: wA.ok, badClear, conflictCreate: conflictCreate.ok, goodClear, gone });

      // Symlinked restore-journal.json refused!
      const symPath = path.join(libDir, 'backups', imp.backupId, RESTORE_JOURNAL_FILENAME);
      fs.symlinkSync(path.join(libDir, 'backups', imp.backupId, 'manifest.json'), symPath);
      const symRes = await lib.restoreJournalGet();
      fs.unlinkSync(symPath);
      check('restoreJournalGet refuses symlinked restore-journal.json',
        !symRes.ok && /symbolic link/i.test(symRes.error || ''), symRes);

      // Verified local IR WAV lookup & tamper/invalid-chunk rejection
      const validWav = makeMinimalWav(128);
      const validMd5 = crypto.createHash('md5').update(validWav).digest('hex');
      const presetWithIr = structuredClone(EXAMPLE_PRESET);
      presetWithIr.preset.cab.name = 'Custom Local IR';
      presetWithIr.preset.cab.source = 'cloud';
      presetWithIr.preset.cab.cloudId = '12345678-abcd-4321-8765-abcdef012345';
      presetWithIr.preset.cab.mic = null;
      presetWithIr.preset.cab.position = null;
      presetWithIr.preset.cab.wav = { file: 'irs/custom.wav', md5: validMd5 };
      await lib.importPayloads({
        files: [{ name: 'custom-ir.nano-preset.json', bytes: Buffer.from(JSON.stringify(presetWithIr)), irFiles: [{ relPath: 'irs/custom.wav', bytes: validWav }] }],
      });
      const irFind = await lib.irFindLocal({ name: 'Custom Local IR' });
      const irRead = await lib.irReadVerified({ md5: validMd5, name: 'Custom Local IR' });
      // Tamper cached WAV -> MUST fail MD5 verification!
      const cachedWavPath = path.join(libDir, 'irs', validMd5 + '.wav');
      const tampered = Buffer.from(validWav);
      tampered[tampered.length - 1] ^= 0xff;
      fs.writeFileSync(cachedWavPath, tampered);
      const irReadTampered = await lib.irReadVerified({ md5: validMd5 });
      check('irFindLocal / irReadVerified accept valid WAV chunks + matching MD5 and reject tampered WAV',
        irFind.ok && irFind.found && irFind.md5 === validMd5
        && irRead.ok && Buffer.from(irRead.wavBase64, 'base64').equals(validWav)
        && !irReadTampered.ok && /MD5/i.test(irReadTampered.error || ''),
        { irFind, irReadOk: irRead.ok, irReadTampered });
    }

    // 5. Full restore engine: empty slot delete + verify, preset 1 cabSlot -1->1 warning, mismatch retry-once, bypassed FX zero type-137, footswitches, origin & Mute OFF restored, journal cleared
    {
      const doc = makeTestBackupDoc(new Map([
        [1, makeBackupPreset('Restored One', { cabSlotHint: null })],
        [2, makeBackupPreset('Restored Two')],
        [3, null], // empty in backup, used on pedal -> MUST delete & verify empty!
      ]));
      const imp = await lib.importBackup({ backup: doc, mode: 'add-backup' });
      const got = await lib.backupGet({ backupId: imp.backupId });
      const validated = B.validateBackupForRestore({ ...got, checker });

      const env = makeMockRestoreEnv({
        lib,
        initialUsed: [1, 2, 3],
        originPreset: 2,
        initialMute: false,
        mismatchOnceSlot: 2,  // slot 2 mismatches on attempt 0 -> retries once -> verified!
        cabRelinkSlot: 1,     // slot 1 cabSlot -1 -> 1 -> verified_with_warnings!
      });
      const res = await B.runRestore({
        validatedBackup: validated,
        env,
        presetIO: IO,
        effects,
        options: { mode: 'selected', selectedSlots: [1, 2, 3], restoreFootswitches: true, applyExpression: false },
      });
      const s1 = res.slotOutcomes.find((s) => s.number === 1);
      const s2 = res.slotOutcomes.find((s) => s.number === 2);
      const s3 = res.slotOutcomes.find((s) => s.number === 3);
      const jAfter = await lib.restoreJournalGet();
      const txt = B.formatRestoreReportText(res);
      check('runRestore completes verified + verified_with_warnings (cabSlot -1->1) + empty delete + 1 retry on mismatch + zero bypassed type-137 + origin/mute restored + journal cleared',
        res.ok && res.state === B.RESTORE_STATES.DONE
        && s1 && s1.status === 'verified_with_warnings'
        && s2 && s2.status === 'verified' && s2.retries === 1
        && s3 && s3.status === 'verified' && env.deletedSlots.includes(3)
        && env.type137Bypassed.length === 0
        && env.currentPreset === 2 && env.muteOutput === false
        && res.originVerified === true && res.muteRestored === true && res.journalCleared === true
        && jAfter.journal === null
        && /Preset #1/.test(txt) && /Verified with warnings: 1/.test(txt),
        { resState: res.state, s1, s2, s3, cur: env.currentPreset, mute: env.muteOutput, jAfter });
    }

    // 6. Persistent mismatch after 1 retry reports exact diff list
    {
      const doc = makeTestBackupDoc(new Map([[2, makeBackupPreset('Mismatch Two')]]));
      const imp = await lib.importBackup({ backup: doc, mode: 'add-backup' });
      const got = await lib.backupGet({ backupId: imp.backupId });
      const validated = B.validateBackupForRestore({ ...got, checker });

      const env = makeMockRestoreEnv({ lib, initialUsed: [2], originPreset: 2, mismatchAlwaysSlot: 2 });
      const res = await B.runRestore({
        validatedBackup: validated,
        env,
        presetIO: IO,
        effects,
        options: { mode: 'selected', selectedSlots: [2] },
      });
      const s2 = res.slotOutcomes.find((s) => s.number === 2);
      const applyCount = env.trace.filter((t) => t === 'apply:2').length;
      check('persistent mismatch retries at most once (2 total attempts) and records exact field diff list',
        res.state === B.RESTORE_STATES.PARTIAL && applyCount === 2
        && s2 && s2.status === 'mismatch' && s2.diffs.some((d) => /Amp gain raw/i.test(d)),
        { state: res.state, applyCount, s2 });
    }

    // 7. Strict Mute ON confirmation: non-1 raw byte (2) or unconfirmed aborts with ZERO preset switches/writes!
    {
      const doc = makeTestBackupDoc(new Map([[1, makeBackupPreset('Never Written')]]));
      const imp = await lib.importBackup({ backup: doc, mode: 'add-backup' });
      const got = await lib.backupGet({ backupId: imp.backupId });
      const validated = B.validateBackupForRestore({ ...got, checker });

      const env = makeMockRestoreEnv({ lib, initialUsed: [1], originPreset: 1, initialMute: false, confirmMuteOn: true, confirmMuteOnRaw: 2 });
      const res = await B.runRestore({
        validatedBackup: validated,
        env,
        presetIO: IO,
        effects,
        options: { mode: 'selected', selectedSlots: [1] },
      });
      const jKeep = await lib.restoreJournalGet();
      // Clear journal cleanly for next test
      if (jKeep.journal) await lib.restoreJournalClear({ backupId: jKeep.journal.backupId, runToken: jKeep.journal.runToken });
      check('Mute ON returning nonzero raw !== 1 (e.g. 2) aborts with ZERO switches/writes and keeps mute_unrestored journal',
        !res.ok && res.code === 'mute_unconfirmed' && env.savedSlots.length === 0 && env.deletedSlots.length === 0
        && jKeep.journal && jKeep.journal.status === 'mute_unrestored',
        { res, saved: env.savedSlots, jKeep });
    }

    // 8. Mid-restore disconnect -> persists journal -> resume detects unexpected change -> explicit resume finishes remaining slots ONLY!
    {
      const doc = makeTestBackupDoc(new Map([
        [1, makeBackupPreset('Resume One')],
        [2, makeBackupPreset('Resume Two')],
        [3, makeBackupPreset('Resume Three')],
      ]));
      const imp = await lib.importBackup({ backup: doc, mode: 'add-backup' });
      const got = await lib.backupGet({ backupId: imp.backupId });
      const validated = B.validateBackupForRestore({ ...got, checker });

      const env1 = makeMockRestoreEnv({ lib, initialUsed: [1, 2, 3], originPreset: 1, initialMute: false, disconnectOnSlot: 3 });
      const pausedRes = await B.runRestore({
        validatedBackup: validated,
        env: env1,
        presetIO: IO,
        effects,
        options: { mode: 'selected', selectedSlots: [1, 2, 3] },
      });
      const jPaused = (await lib.restoreJournalGet()).journal;

      // Simulate reconnect where slot 3 was unexpectedly renamed -> resume MUST flag unexpected_pedal_change!
      const env2 = makeMockRestoreEnv({ lib, initialUsed: [1, 2, 3], initialNames: { 1: 'Resume One', 2: 'Resume Two', 3: 'User Edited 3' }, originPreset: 1, initialMute: true });
      const changedRes = await B.runRestore({
        validatedBackup: validated,
        env: env2,
        presetIO: IO,
        effects,
        resumeJournal: jPaused,
      });

      // Explicit resume with allowUnexpectedChanges finishes ONLY slot 3 and restores originalMuteOutput (false)!
      const env3 = makeMockRestoreEnv({ lib, initialUsed: [1, 2, 3], initialNames: { 1: 'Resume One', 2: 'Resume Two', 3: 'User Edited 3' }, originPreset: 1, initialMute: true });
      const resumedRes = await B.runRestore({
        validatedBackup: validated,
        env: env3,
        presetIO: IO,
        effects,
        options: { allowUnexpectedChanges: true },
        resumeJournal: jPaused,
      });
      const jDone = await lib.restoreJournalGet();
      check('mid-restore disconnect persists journal; reconnect detects unexpected change; explicit resume runs ONLY remaining slot 3 and restores original Mute OFF',
        pausedRes.state === B.RESTORE_STATES.PAUSED_DISCONNECTED
        && jPaused && jPaused.status === 'paused_disconnected' && jPaused.pendingSlots.join(',') === '3' && jPaused.originalMuteOutput === false
        && !changedRes.ok && changedRes.code === 'unexpected_pedal_change' && changedRes.changedSlots[0].slot === 3
        && resumedRes.ok && resumedRes.state === B.RESTORE_STATES.DONE
        && env3.savedSlots.length === 1 && env3.savedSlots[0].slot === 3
        && env3.muteOutput === false && jDone.journal === null,
        { pausedState: pausedRes.state, jPaused: jPaused && jPaused.pendingSlots, changedCode: changedRes.code, savedOnResume: env3.savedSlots, muteAfter: env3.muteOutput });
    }

    // 9. Fail-closed cleanup: deleted/empty origin & unknown originalMuteOutput produce ZERO Mute OFF writes and keep journal!
    {
      const doc = makeTestBackupDoc(new Map([[1, makeBackupPreset('Only One')], [2, null]]));
      const imp = await lib.importBackup({ backup: doc, mode: 'add-backup' });
      const got = await lib.backupGet({ backupId: imp.backupId });
      const validated = B.validateBackupForRestore({ ...got, checker });

      // Origin preset 2 is deleted during restore -> MUST skip reloading empty origin & send ZERO Mute OFF writes!
      const envDelOrig = makeMockRestoreEnv({ lib, initialUsed: [1, 2], originPreset: 2, initialMute: false });
      const delOrigRes = await B.runRestore({
        validatedBackup: validated,
        env: envDelOrig,
        presetIO: IO,
        effects,
        options: { mode: 'selected', selectedSlots: [1, 2] },
      });
      const muteOffCalls1 = envDelOrig.trace.filter((t) => t === 'mute:off');
      const j1 = (await lib.restoreJournalGet()).journal;
      if (j1) await lib.restoreJournalClear({ backupId: j1.backupId, runToken: j1.runToken });

      // Unknown originalMuteOutput (null in resumed journal) -> ZERO Mute OFF writes!
      const unknownTok = 'r_111122223333444455556666';
      const wUnk = await lib.restoreJournalWrite({
        backupId: imp.backupId,
        runToken: unknownTok,
        create: true,
        journal: {
          backupSha256: got.manifest.backupSha256,
          status: 'paused_disconnected',
          mode: 'selected',
          originPreset: 1,
          originalMuteOutput: null,
          muteWasForcedOn: true,
          switchedAny: true,
          targetSlots: [1],
          pendingSlots: [1],
          completedSlots: {},
        },
      });
      const envUnkMute = makeMockRestoreEnv({ lib, initialUsed: [1], originPreset: 1, initialMute: true });
      const unkRes = await B.runRestore({
        validatedBackup: validated,
        env: envUnkMute,
        presetIO: IO,
        effects,
        options: { allowUnexpectedChanges: true },
        resumeJournal: wUnk.journal,
      });
      const muteOffCalls2 = envUnkMute.trace.filter((t) => t === 'mute:off');
      const j2 = (await lib.restoreJournalGet()).journal;
      if (j2) await lib.restoreJournalClear({ backupId: j2.backupId, runToken: j2.runToken });

      check('fail-closed cleanup: deleted/empty origin & unknown originalMuteOutput send ZERO Mute OFF writes and keep restore-journal.json',
        delOrigRes.originSkippedEmpty === true && delOrigRes.originVerified === false && muteOffCalls1.length === 0 && envDelOrig.muteOutput === true && j1 && j1.status === 'mute_unrestored'
        && unkRes.muteRestored === false && muteOffCalls2.length === 0 && envUnkMute.muteOutput === true && j2 && j2.status === 'mute_unrestored',
        { delOrig: { originSkippedEmpty: delOrigRes.originSkippedEmpty, muteOffCalls1 }, unk: { muteRestored: unkRes.muteRestored, muteOffCalls2 } });
    }

    // 10. Settings unmute abort during restore stops immediately & keeps journal with ZERO Mute OFF writes
    {
      const doc = makeTestBackupDoc(new Map([[1, makeBackupPreset('Slot 1')], [2, makeBackupPreset('Slot 2')]]));
      const imp = await lib.importBackup({ backup: doc, mode: 'add-backup' });
      const got = await lib.backupGet({ backupId: imp.backupId });
      const validated = B.validateBackupForRestore({ ...got, checker });

      let abortFlag = false;
      const env = makeMockRestoreEnv({ lib, initialUsed: [1, 2], originPreset: 1, initialMute: false });
      const origSave = env.savePresetSlot.bind(env);
      env.savePresetSlot = async (n, name) => {
        const r = await origSave(n, name);
        if (n === 1) abortFlag = true; // Simulate Settings unmute attempt right after slot 1!
        return r;
      };
      const res = await B.runRestore({
        validatedBackup: validated,
        env,
        presetIO: IO,
        effects,
        options: { mode: 'selected', selectedSlots: [1, 2] },
        isUnmuteAborted: () => abortFlag,
      });
      const muteOffCalls = env.trace.filter((t) => t === 'mute:off');
      const j = (await lib.restoreJournalGet()).journal;
      if (j) await lib.restoreJournalClear({ backupId: j.backupId, runToken: j.runToken });
      check('Settings unmute attempt aborts restore immediately, skips remaining slots, sends ZERO Mute OFF writes, and preserves journal',
        res.state === B.RESTORE_STATES.PAUSED_CANCELLED && res.pauseState === 'unmute_aborted'
        && env.savedSlots.length === 1 && muteOffCalls.length === 0 && j && j.status === 'paused_cancelled',
        { state: res.state, pauseState: res.pauseState, saved: env.savedSlots, muteOffCalls });
    }

    // 11. Astra P0 (1): Later OFF/invalid type-66 report clears latched muteConfirmedOn & aborts before next write/switch!
    {
      const doc = makeTestBackupDoc(new Map([[1, makeBackupPreset('Slot 1')], [2, makeBackupPreset('Slot 2')]]));
      const imp = await lib.importBackup({ backup: doc, mode: 'add-backup' });
      const got = await lib.backupGet({ backupId: imp.backupId });
      const validated = B.validateBackupForRestore({ ...got, checker });

      let liveMuteOn = false;
      const env = makeMockRestoreEnv({ lib, initialUsed: [1, 2], originPreset: 1, initialMute: false });
      env.markMuteConfirmedOn = (v) => { liveMuteOn = Boolean(v); };
      env.isMuteConfirmedOn = () => liveMuteOn;
      const origSave = env.savePresetSlot.bind(env);
      env.savePresetSlot = async (n, name) => {
        const r = await origSave(n, name);
        if (n === 1) liveMuteOn = false; // Simulate unsolicited type-66 reporting OFF/invalid after slot 1!
        return r;
      };
      const res = await B.runRestore({
        validatedBackup: validated,
        env,
        presetIO: IO,
        effects,
        options: { mode: 'selected', selectedSlots: [1, 2] },
      });
      const muteOffCalls = env.trace.filter((t) => t === 'mute:off');
      const j = (await lib.restoreJournalGet()).journal;
      if (j) await lib.restoreJournalClear({ backupId: j.backupId, runToken: j.runToken });
      check('Astra P0 (1): later OFF/invalid type-66 clears latched mute and aborts before slot 2 with ZERO Mute OFF writes',
        !res.ok && res.pauseState === 'mute_lost' && env.savedSlots.length === 1 && muteOffCalls.length === 0 && j && j.status === 'mute_unrestored',
        { state: res.state, pauseState: res.pauseState, saved: env.savedSlots, muteOffCalls });
    }

    // 12. Astra P0 (2): Switch retries guard on confirmed mute ON + !dirty + !cancelled and NEVER clear dirty edits!
    {
      const doc = makeTestBackupDoc(new Map([[1, makeBackupPreset('Slot 1')], [2, makeBackupPreset('Slot 2')]]));
      const imp = await lib.importBackup({ backup: doc, mode: 'add-backup' });
      const got = await lib.backupGet({ backupId: imp.backupId });
      const validated = B.validateBackupForRestore({ ...got, checker });

      const env = makeMockRestoreEnv({ lib, initialUsed: [1, 2], originPreset: 1, initialMute: false });
      let switchAttempts = 0;
      env.loadAndSettlePreset = async (n, { retries = 1, canSwitch = null } = {}) => {
        for (let attempt = 0; attempt <= retries; attempt++) {
          const blocked = typeof canSwitch === 'function' ? canSwitch() : '';
          if (blocked) return { ok: false, aborted: true, code: blocked, error: 'Blocked: ' + blocked };
          switchAttempts++;
          if (attempt === 0) {
            env.dirty = true; // Becomes dirty during attempt 0 -> attempt 1 MUST be blocked and NOT clear dirty!
            continue;
          }
          env.dirty = false;
          env.currentPreset = n;
          return { ok: true };
        }
        return { ok: false, error: 'failed' };
      };
      const res = await B.runRestore({
        validatedBackup: validated,
        env,
        presetIO: IO,
        effects,
        options: { mode: 'selected', selectedSlots: [2] },
      });
      const j = (await lib.restoreJournalGet()).journal;
      if (j) await lib.restoreJournalClear({ backupId: j.backupId, runToken: j.runToken });
      check('Astra P0 (2): switch retry aborts when preset becomes dirty (1 attempt only, dirty preserved, ZERO Mute OFF writes)',
        !res.ok && switchAttempts === 1 && env.dirty === true && env.savedSlots.length === 0
        && env.trace.filter((t) => t === 'mute:off').length === 0,
        { state: res.state, pauseState: res.pauseState, switchAttempts, dirty: env.dirty });
    }

    // 13. Astra P0 (3): Cleanup requires fresh unanimous origin verification (even when !switchedAny) and guards Mute OFF retries!
    {
      const doc = makeTestBackupDoc(new Map([[2, null]])); // slot 2 already empty -> !switchedAny!
      const imp = await lib.importBackup({ backup: doc, mode: 'add-backup' });
      const got = await lib.backupGet({ backupId: imp.backupId });
      const validated = B.validateBackupForRestore({ ...got, checker });

      const envNoSwitch = makeMockRestoreEnv({ lib, initialUsed: [1], originPreset: 1, initialMute: false });
      envNoSwitch.verifyFreshOriginState = async () => ({ ok: false, reason: 'origin_changed' });
      const resNoSwitch = await B.runRestore({
        validatedBackup: validated,
        env: envNoSwitch,
        presetIO: IO,
        effects,
        options: { mode: 'selected', selectedSlots: [2] },
      });
      const jNs = (await lib.restoreJournalGet()).journal;
      if (jNs) await lib.restoreJournalClear({ backupId: jNs.backupId, runToken: jNs.runToken });

      // Guard tripped on Mute OFF retry -> ZERO second OFF write, journal retained!
      const doc2 = makeTestBackupDoc(new Map([[1, makeBackupPreset('Slot 1')]]));
      const imp2 = await lib.importBackup({ backup: doc2, mode: 'add-backup' });
      const got2 = await lib.backupGet({ backupId: imp2.backupId });
      const val2 = B.validateBackupForRestore({ ...got2, checker });
      const envOffGuard = makeMockRestoreEnv({ lib, initialUsed: [1], originPreset: 1, initialMute: false });
      let offAttempts = 0;
      const origSetMute = envOffGuard.setAndConfirmMuteOutput.bind(envOffGuard);
      envOffGuard.setAndConfirmMuteOutput = async (want, opts = {}) => {
        if (want) return origSetMute(want, opts);
        for (let a = 0; a <= (opts.retries || 0); a++) {
          if (typeof opts.guard === 'function' && opts.guard()) {
            return { ok: false, confirmed: false, fresh: false, aborted: true, error: opts.guard() };
          }
          offAttempts++;
          envOffGuard.dirty = true; // Becomes dirty after first OFF attempt -> retry MUST be blocked!
        }
        return { ok: false, confirmed: false, fresh: false, error: 'unconfirmed' };
      };
      const resOffGuard = await B.runRestore({
        validatedBackup: val2,
        env: envOffGuard,
        presetIO: IO,
        effects,
        options: { mode: 'selected', selectedSlots: [1] },
      });
      const jOg = (await lib.restoreJournalGet()).journal;
      if (jOg) await lib.restoreJournalClear({ backupId: jOg.backupId, runToken: jOg.runToken });

      check('Astra P0 (3): cleanup requires fresh unanimous origin (even when !switchedAny) and guards Mute OFF retry on dirty/cancel',
        resNoSwitch.originVerified === false && envNoSwitch.trace.filter((t) => t === 'mute:off').length === 0 && jNs && jNs.status === 'mute_unrestored'
        && offAttempts === 1 && resOffGuard.muteRestored === false && jOg && jOg.status === 'mute_unrestored',
        { noSwitchOff: envNoSwitch.trace.filter((t) => t === 'mute:off').length, offAttempts, muteRestored: resOffGuard.muteRestored });
    }

    // 14. Astra P0 (4): restoreJournalVerify validates active (backupId, runToken) AND boolean originalMuteOutput under .index.lock!
    {
      const imp = await lib.importBackup({ backup: EXAMPLE_BACKUP, mode: 'add-backup' });
      const got = await lib.backupGet({ backupId: imp.backupId });
      const tokOld = 'r_aaaa1111bbbb2222cccc3333';
      const tokNew = 'r_dddd4444eeee5555ffff6666';
      await lib.restoreJournalWrite({
        backupId: imp.backupId,
        runToken: tokNew,
        create: true,
        journal: { backupSha256: got.manifest.backupSha256, status: 'paused_disconnected', mode: 'selected', originPreset: 2, originalMuteOutput: false, targetSlots: [1, 2], pendingSlots: [2] },
      });
      const verStale = await lib.restoreJournalVerify({ backupId: imp.backupId, runToken: tokOld });
      const verGood = await lib.restoreJournalVerify({ backupId: imp.backupId, runToken: tokNew });
      await lib.restoreJournalClear({ backupId: imp.backupId, runToken: tokNew });
      await lib.restoreJournalWrite({
        backupId: imp.backupId,
        runToken: tokOld,
        create: true,
        journal: { backupSha256: got.manifest.backupSha256, status: 'paused_disconnected', mode: 'selected', originPreset: 2, originalMuteOutput: null, targetSlots: [1], pendingSlots: [1] },
      });
      const verNullMute = await lib.restoreJournalVerify({ backupId: imp.backupId, runToken: tokOld });
      await lib.restoreJournalClear({ backupId: imp.backupId, runToken: tokOld });
      check('Astra P0 (4): restoreJournalVerify rejects stale runToken and null originalMuteOutput under .index.lock',
        !verStale.ok && verStale.mismatch === true
        && verGood.ok && verGood.journal.originalMuteOutput === false
        && !verNullMute.ok && verNullMute.unknownMute === true,
        { verStale, verGoodOk: verGood.ok, verNullMute });
    }

    // 15. Astra P1 (6): Partial apply writes (failed.length > 0) MUST NOT call Save (type 3)!
    {
      const doc = makeTestBackupDoc(new Map([[1, makeBackupPreset('Partial Fail')]]));
      const imp = await lib.importBackup({ backup: doc, mode: 'add-backup' });
      const got = await lib.backupGet({ backupId: imp.backupId });
      const validated = B.validateBackupForRestore({ ...got, checker });

      const env = makeMockRestoreEnv({ lib, initialUsed: [1], originPreset: 1, initialMute: false });
      env.applyPresetPlan = async () => {
        env.dirty = true;
        return { ok: true, applied: ['Gate on'], failed: ['Amp gain = 5.5'], skipped: [] };
      };
      const res = await B.runRestore({
        validatedBackup: validated,
        env,
        presetIO: IO,
        effects,
        options: { mode: 'selected', selectedSlots: [1] },
      });
      const s1 = res.slotOutcomes.find((s) => s.number === 1);
      const j = (await lib.restoreJournalGet()).journal;
      if (j) await lib.restoreJournalClear({ backupId: j.backupId, runToken: j.runToken });
      check('Astra P1 (6): partial apply failure aborts slot with ZERO type-3 Save calls and records failed step diffs',
        !res.ok && env.savedSlots.length === 0 && s1 && s1.status === 'failed'
        && s1.diffs.some((d) => /Amp gain/.test(d)),
        { state: res.state, saved: env.savedSlots, s1 });
    }

    // 16. Astra P1 (8): Strict journal validation rejects pendingSlots outside targetSlots AND string "false" booleans!
    {
      const imp = await lib.importBackup({ backup: EXAMPLE_BACKUP, mode: 'add-backup' });
      const got = await lib.backupGet({ backupId: imp.backupId });
      const tok = 'r_7777888899990000aaaabbbb';

      const badPending = await lib.restoreJournalWrite({
        backupId: imp.backupId,
        runToken: tok,
        create: true,
        journal: { backupSha256: got.manifest.backupSha256, status: 'paused_disconnected', mode: 'selected', originalMuteOutput: false, targetSlots: [1, 2], pendingSlots: [2, 9] },
      });
      const badStringBool = await lib.restoreJournalWrite({
        backupId: imp.backupId,
        runToken: tok,
        create: true,
        journal: { backupSha256: got.manifest.backupSha256, status: 'paused_disconnected', mode: 'selected', originalMuteOutput: false, restoreSlots: 'false', targetSlots: [1, 2], pendingSlots: [2] },
      });
      // Also test runRestore defense-in-depth directly against tampered in-memory resumeJournal!
      const validated = B.validateBackupForRestore({ ...got, checker });
      const env = makeMockRestoreEnv({ lib, initialUsed: [1, 2], originPreset: 1, initialMute: true });
      const resTamperedStr = await B.runRestore({
        validatedBackup: validated,
        env,
        presetIO: IO,
        effects,
        resumeJournal: { backupId: imp.backupId, runToken: tok, backupSha256: got.manifest.backupSha256, status: 'paused_disconnected', mode: 'selected', originalMuteOutput: false, restoreSlots: 'false', targetSlots: [1, 2], pendingSlots: [2] },
      });
      const resTamperedPend = await B.runRestore({
        validatedBackup: validated,
        env,
        presetIO: IO,
        effects,
        resumeJournal: { backupId: imp.backupId, runToken: tok, backupSha256: got.manifest.backupSha256, status: 'paused_disconnected', mode: 'selected', originalMuteOutput: false, restoreSlots: false, targetSlots: [1, 2], pendingSlots: [9] },
      });
      check('Astra P1 (8): rejects pendingSlots outside targetSlots and string "false" boolean flags in storage AND runRestore',
        !badPending.ok && !badStringBool.ok
        && !resTamperedStr.ok && resTamperedStr.code === 'journal_invalid'
        && !resTamperedPend.ok && resTamperedPend.code === 'journal_invalid'
        && env.savedSlots.length === 0,
        { badPending, badStringBool, resTamperedStr, resTamperedPend });
    }

    // 17. Astra P1 (9): Propagates journal write failures & NEVER reports DONE when shared slot or footswitch writes fail!
    {
      const doc = makeTestBackupDoc(new Map([[1, makeBackupPreset('Slot 1')]]));
      const imp = await lib.importBackup({ backup: doc, mode: 'add-backup' });
      const got = await lib.backupGet({ backupId: imp.backupId });
      const validated = B.validateBackupForRestore({ ...got, checker });

      // 17a. Journal write failure after Mute ON fails closed immediately (ZERO preset saves!)
      const envJFail = makeMockRestoreEnv({ lib, initialUsed: [1], originPreset: 1, initialMute: false });
      let jWrites = 0;
      envJFail.journal.write = async (arg) => {
        jWrites++;
        if (jWrites === 1) return lib.restoreJournalWrite(arg);
        return { ok: false, error: 'Simulated disk full on journal update' };
      };
      const resJFail = await B.runRestore({
        validatedBackup: validated,
        env: envJFail,
        presetIO: IO,
        effects,
        options: { mode: 'selected', selectedSlots: [1] },
      });
      const jLeft = (await lib.restoreJournalGet()).journal;
      if (jLeft) await lib.restoreJournalClear({ backupId: jLeft.backupId, runToken: jLeft.runToken });

      // 17b. Failed footswitch write -> state MUST be PARTIAL (ok: false), NEVER DONE!
      const envFsFail = makeMockRestoreEnv({ lib, initialUsed: [1], originPreset: 1, initialMute: false });
      envFsFail.assignFootswitchQuiet = async () => ({ ok: false, error: 'Pedal refused footswitch assignment' });
      const resFsFail = await B.runRestore({
        validatedBackup: validated,
        env: envFsFail,
        presetIO: IO,
        effects,
        options: { mode: 'selected', selectedSlots: [1], restoreFootswitches: true },
      });
      const jFs = (await lib.restoreJournalGet()).journal;
      if (jFs) await lib.restoreJournalClear({ backupId: jFs.backupId, runToken: jFs.runToken });

      check('Astra P1 (9): journal write failure fails closed with ZERO saves; failed footswitch write returns PARTIAL (never DONE)',
        !resJFail.ok && resJFail.state === B.RESTORE_STATES.FAILED && resJFail.code === 'journal_write_failed' && envJFail.savedSlots.length === 0
        && !resFsFail.ok && resFsFail.state === B.RESTORE_STATES.PARTIAL && resFsFail.footswitchResults.some((r) => !r.ok),
        { resJFail: { ok: resJFail.ok, state: resJFail.state, code: resJFail.code }, resFsFail: { ok: resFsFail.ok, state: resFsFail.state, fs: resFsFail.footswitchResults } });
    }

    // 18. Astra R2 P0 (3): Conflicting raw reply / unsettled state between Mute OFF attempt 1 and retry 2 blocks retry OFF write!
    {
      const doc = makeTestBackupDoc(new Map([[1, makeBackupPreset('Slot 1')]]));
      const imp = await lib.importBackup({ backup: doc, mode: 'add-backup' });
      const got = await lib.backupGet({ backupId: imp.backupId });
      const validated = B.validateBackupForRestore({ ...got, checker });

      const env = makeMockRestoreEnv({ lib, initialUsed: [1], originPreset: 1, initialMute: false });
      let conflictObserved = false;
      let offWrites = 0;
      env.verifyFreshOriginState = async () => ({ ok: true });
      env.checkOriginStillUnanimous = () => (conflictObserved ? 'Conflicting raw preset reply observed before Mute OFF retry.' : '');
      env.setAndConfirmMuteOutput = async (want, opts = {}) => {
        if (!want) {
          for (let attempt = 0; attempt <= (opts.retries || 1); attempt++) {
            const gErr = typeof opts.guard === 'function' ? await opts.guard(attempt) : '';
            if (gErr) return { ok: false, confirmed: false, fresh: false, aborted: true, error: gErr };
            offWrites++;
            // Attempt 0 times out; meanwhile a conflicting raw state reply arrives on the wire!
            conflictObserved = true;
          }
          return { ok: false, confirmed: false, fresh: false };
        }
        env.muteOutput = true;
        return { ok: true, confirmed: true, fresh: true, reportedMuteOutput: true, reportedMuteOutputRaw: 1 };
      };
      const res = await B.runRestore({
        validatedBackup: validated,
        env,
        presetIO: IO,
        effects,
        options: { mode: 'selected', selectedSlots: [1] },
      });
      const j = (await lib.restoreJournalGet()).journal;
      if (j) await lib.restoreJournalClear({ backupId: j.backupId, runToken: j.runToken });
      check('Astra R2 P0 (3): conflicting raw state reply observed before Mute OFF retry aborts retry (1 OFF attempt only, journal kept)',
        !res.ok && res.muteRestored === false && offWrites === 1 && /Conflicting raw preset reply/i.test(res.muteRestoreWarning || '') && j && j.status === 'mute_unrestored',
        { ok: res.ok, muteRestored: res.muteRestored, offWrites, warn: res.muteRestoreWarning, jStatus: j && j.status });
    }

    // 19. Astra R2 P1 (6a): Failed shared slot writes persist in restore-journal.json across disconnect & resume (NEVER reports DONE!)
    {
      const doc = makeTestBackupDoc(new Map([[1, makeBackupPreset('Slot 1')], [2, makeBackupPreset('Slot 2')]]));
      const imp = await lib.importBackup({ backup: doc, mode: 'add-backup' });
      const got = await lib.backupGet({ backupId: imp.backupId });
      const validated = B.validateBackupForRestore({ ...got, checker });

      // Run 1: restoreSlots=true -> capture/cab slot write fails, then disconnect after slot 1!
      const env1 = makeMockRestoreEnv({ lib, initialUsed: [1, 2], originPreset: 1, initialMute: false });
      env1.getCaptureSlotName = () => 'Different Capture';
      env1.restoreCaptureSlot = async () => ({ ok: false, error: 'Capture slot 1 missing from library' });
      const origSave1 = env1.savePresetSlot.bind(env1);
      env1.savePresetSlot = async (n, name) => {
        const r = await origSave1(n, name);
        if (n === 1) env1.connected = false; // disconnect after slot 1, AFTER slotsDone=true!
        return r;
      };
      const res1 = await B.runRestore({
        validatedBackup: validated,
        env: env1,
        presetIO: IO,
        effects,
        options: { mode: 'selected', selectedSlots: [1, 2], restoreSlots: true },
      });
      const jPaused = (await lib.restoreJournalGet()).journal;

      // Run 2: resume remaining slot 2 -> succeeds cleanly, BUT prior failed shared slot write MUST still force PARTIAL!
      const env2 = makeMockRestoreEnv({ lib, initialUsed: [1, 2], originPreset: 1, initialMute: true });
      const res2 = await B.runRestore({
        validatedBackup: validated,
        env: env2,
        presetIO: IO,
        effects,
        options: { allowUnexpectedChanges: true },
        resumeJournal: jPaused,
      });
      const jAfter = (await lib.restoreJournalGet()).journal;
      if (jAfter) await lib.restoreJournalClear({ backupId: jAfter.backupId, runToken: jAfter.runToken });

      check('Astra R2 P1 (6a): failed shared slot writes persist in restore-journal.json across resume and force PARTIAL (never DONE)',
        res1.state === B.RESTORE_STATES.PAUSED_DISCONNECTED
        && jPaused && jPaused.slotsDone === true && Array.isArray(jPaused.slotResults) && jPaused.slotResults.some((r) => !r.ok)
        && !res2.ok && res2.state === B.RESTORE_STATES.PARTIAL && res2.slotResults.some((r) => !r.ok),
        { res1State: res1.state, jSlotResults: jPaused && jPaused.slotResults, res2State: res2.state, res2Ok: res2.ok, res2Slots: res2.slotResults });
    }

    // 20. Astra R2 P1 (6b): Propagate journal.clear() failure (NEVER DONE!) and Mute-ON-fail journal errors!
    {
      const doc = makeTestBackupDoc(new Map([[1, makeBackupPreset('Slot 1')]]));
      const imp = await lib.importBackup({ backup: doc, mode: 'add-backup' });
      const got = await lib.backupGet({ backupId: imp.backupId });
      const validated = B.validateBackupForRestore({ ...got, checker });

      // 20a. Final journal.clear() fails -> MUST return FAILED (ok: false, journalCleared: false), NEVER DONE!
      const envClrFail = makeMockRestoreEnv({ lib, initialUsed: [1], originPreset: 1, initialMute: false });
      envClrFail.journal.clear = async () => ({ ok: false, error: 'Simulated EACCES clearing restore-journal.json' });
      const resClrFail = await B.runRestore({
        validatedBackup: validated,
        env: envClrFail,
        presetIO: IO,
        effects,
        options: { mode: 'selected', selectedSlots: [1] },
      });
      const jLeft = (await lib.restoreJournalGet()).journal;
      if (jLeft) await lib.restoreJournalClear({ backupId: jLeft.backupId, runToken: jLeft.runToken });

      // 20b. Mute ON fails AND persisting mute_unrestored journal fails -> MUST surface journalError!
      const envMuteJFail = makeMockRestoreEnv({ lib, initialUsed: [1], originPreset: 1, initialMute: false });
      envMuteJFail.setAndConfirmMuteOutput = async () => ({ ok: false, confirmed: false, fresh: true, reportedMuteOutput: null, reportedMuteOutputRaw: 2, error: 'Mute ON returned non-1 raw 2.' });
      let wCalls = 0;
      envMuteJFail.journal.write = async (arg) => {
        wCalls++;
        if (wCalls === 1) return lib.restoreJournalWrite(arg);
        return { ok: false, error: 'Simulated disk error saving mute_unrestored journal' };
      };
      const resMuteJFail = await B.runRestore({
        validatedBackup: validated,
        env: envMuteJFail,
        presetIO: IO,
        effects,
        options: { mode: 'selected', selectedSlots: [1] },
      });
      const jLeft2 = (await lib.restoreJournalGet()).journal;
      if (jLeft2) await lib.restoreJournalClear({ backupId: jLeft2.backupId, runToken: jLeft2.runToken });

      check('Astra R2 P1 (6b): journal.clear() failure prevents DONE and Mute-ON-fail surfaces journal persistence error',
        !resClrFail.ok && resClrFail.state === B.RESTORE_STATES.FAILED && resClrFail.journalCleared === false && /EACCES/i.test(resClrFail.error || '')
        && !resMuteJFail.ok && /disk error/i.test(resMuteJFail.journalError || '') && /disk error/i.test(resMuteJFail.error || ''),
        { resClrFail: { ok: resClrFail.ok, state: resClrFail.state, journalCleared: resClrFail.journalCleared, error: resClrFail.error }, resMuteJFail: { error: resMuteJFail.error, journalError: resMuteJFail.journalError } });
    }

    // 21. Astra R3 P1 (3): Failed capture slot 17-25 persists in restore-journal.json across resume and forces PARTIAL (never DONE)!
    {
      const doc = makeTestBackupDoc(new Map([[1, makeBackupPreset('Slot 1')], [2, makeBackupPreset('Slot 2')]]));
      doc.pedal.captureSlots.push({ slot: 25, source: 'factory', name: 'Lead Cap 25', hash: null, cloudId: null, author: 'Neural DSP' });
      const imp = await lib.importBackup({ backup: doc, mode: 'add-backup' });
      const got = await lib.backupGet({ backupId: imp.backupId });
      const validated = B.validateBackupForRestore({ ...got, checker });

      const env1 = makeMockRestoreEnv({ lib, initialUsed: [1, 2], originPreset: 1, initialMute: false });
      env1.getCaptureSlotName = (slot) => (slot === 25 ? 'Other Cap' : 'Plexi 1959 SLP');
      env1.restoreCaptureSlot = async (cs) => (cs.slot === 25 ? { ok: false, error: 'Capture 25 missing' } : { ok: true });
      const origSave1 = env1.savePresetSlot.bind(env1);
      env1.savePresetSlot = async (n, name) => {
        const r = await origSave1(n, name);
        if (n === 1) env1.connected = false; // disconnect after slot 1!
        return r;
      };
      const res1 = await B.runRestore({
        validatedBackup: validated,
        env: env1,
        presetIO: IO,
        effects,
        options: { mode: 'selected', selectedSlots: [1, 2], restoreSlots: true },
      });
      const jPaused = (await lib.restoreJournalGet()).journal;

      const env2 = makeMockRestoreEnv({ lib, initialUsed: [1, 2], originPreset: 1, initialMute: true });
      const res2 = await B.runRestore({
        validatedBackup: validated,
        env: env2,
        presetIO: IO,
        effects,
        options: { allowUnexpectedChanges: true },
        resumeJournal: jPaused,
      });
      const jAfter = (await lib.restoreJournalGet()).journal;
      if (jAfter) await lib.restoreJournalClear({ backupId: jAfter.backupId, runToken: jAfter.runToken });

      check('Astra R3 P1 (3): failed capture slot 25 persists in restore-journal.json across resume and forces PARTIAL (never DONE)',
        res1.state === B.RESTORE_STATES.PAUSED_DISCONNECTED
        && jPaused && Array.isArray(jPaused.slotResults) && jPaused.slotResults.some((r) => r.kind === 'capture' && r.slot === 25 && !r.ok)
        && !res2.ok && res2.state === B.RESTORE_STATES.PARTIAL && res2.slotResults.some((r) => r.kind === 'capture' && r.slot === 25 && !r.ok),
        { jSlotResults: jPaused && jPaused.slotResults, res2State: res2.state, res2Ok: res2.ok, res2Slots: res2.slotResults });
    }
    // A refused switch with unsaved edits, and a refused read-back.
    {
      const run1 = async (arrange) => {
        const doc = makeTestBackupDoc(new Map([[2, makeBackupPreset('Slot 2')], [3, makeBackupPreset('Slot 3')]]));
        const imp = await lib.importBackup({ backup: doc, mode: 'add-backup' });
        const got = await lib.backupGet({ backupId: imp.backupId });
        const env = makeMockRestoreEnv({ lib, initialUsed: [1, 2, 3], originPreset: 1, initialMute: false });
        const calls = { loads: [], applies: 0 };
        const load = env.loadAndSettlePreset, apply = env.applyPresetPlan;
        env.loadAndSettlePreset = async (n, o) => { calls.loads.push(n); return load.call(env, n, o); };
        env.applyPresetPlan = async (o) => { calls.applies++; return apply.call(env, o); };
        arrange(env);
        const res = await B.runRestore({ validatedBackup: B.validateBackupForRestore({ ...got, checker }), env, presetIO: IO, effects, options: { mode: 'selected', selectedSlots: [2, 3] } });
        const j = (await lib.restoreJournalGet()).journal;
        if (j) await lib.restoreJournalClear({ backupId: j.backupId, runToken: j.runToken });
        return { res, env, calls };
      };
      const muteOff = (env) => env.trace.filter((t) => t === 'mute:off').length;

      const sw = await run1((env) => {
        const load = env.loadAndSettlePreset;
        env.loadAndSettlePreset = async (n, o) => { const r = await load(n, o); return n === 2 ? { ok: false, refused: true, dirty: true, error: 'Refused.' } : r; };
      });
      check('a refused switch that leaves unsaved edits pauses the restore: no other preset, no return home, Mute stays ON',
        !sw.res.ok && sw.res.pauseState === 'dirty' && sw.calls.loads.join() === '2' && sw.calls.applies === 0 && muteOff(sw.env) === 0,
        { state: sw.res.state, pauseState: sw.res.pauseState, loads: sw.calls.loads, muteOff: muteOff(sw.env) });

      const rb = await run1((env) => {
        const read = env.reloadAndReadBackPreset;
        env.reloadAndReadBackPreset = async (n, o) => { const r = await read.call(env, n, o); return n === 2 ? { ok: false, refused: true, actual: null, error: 'Refused.' } : r; };
      });
      check('a refused read-back is not followed by applying and saving that preset again',
        !rb.res.ok && rb.env.savedSlots.filter((s) => Number(s && s.slot !== undefined ? s.slot : s) === 2).length === 1 && rb.calls.applies === 2,
        { state: rb.res.state, saved: rb.env.savedSlots, applies: rb.calls.applies });

      for (const [answer, what] of [[{ ok: false, actual: null, error: 'Could not read back.' }, 'a read-back that never came'], [{ ok: false, unconfirmed: true, actual: null, error: 'Not confirmed.' }, 'an unanswered reload']]) {
        const u = await run1((env) => {
          const read = env.reloadAndReadBackPreset;
          env.reloadAndReadBackPreset = async (n, o) => { const r = await read.call(env, n, o); return n === 2 ? answer : r; };
        });
        check(what + ' is not followed by applying and saving that preset again', !u.res.ok && u.calls.applies === 2, { state: u.res.state, applies: u.calls.applies });
      }
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }

  console.log(`restore-test: ${passed}/${passed + failed} passed`);
  if (failed > 0) process.exit(1);
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
