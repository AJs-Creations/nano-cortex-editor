#!/usr/bin/env node
'use strict';

// Unit tests for single-preset JSON export and import (pro/preset-io.js + src/preset-files.js).
// Runs in plain Node without Electron: npm run test:preset.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const F = require('../pro/preset-format');
const IO = require('../pro/preset-io');
const { createPresetFiles, sanitizePresetFilename, loadFormat, MAX_PRESET_BYTES } = require('../src/preset-files');
const {
  createPresetLibrary, defaultLibraryDir, isAllowedLibraryFilename, isValidRiffWave,
  checkNoCaptureOrPrivacyViolation, writeAtomicFile, buildLockCommandSpec, isLockReadyOutput, spawnFlockHolder, ID_RE,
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
    paramsLoaded: opts.paramsLoaded !== undefined ? opts.paramsLoaded : true,
    paramsFromCache: Boolean(opts.paramsFromCache),
    importedModel: opts.importedModel || null,
    importedPreset: opts.importedPreset || null,
  };
}

function sampleState() {
  return {
    firmware: '2.3.0',
    presetTempo: 118.5,
    gate: { on: true },
    amp: { gain: 178, bass: 120, mid: 145, treble: 162, level: 138 },
    capture: { on: true, fromLibrary: false },
    captureVolumeDb: -3.2,
    currentCapture: { name: 'Silver Jubilee Ch1', id: 'a'.repeat(64) },
    captureNames: new Map([[1, 'Silver Jubilee Ch1'], [2, '5150 Lead'], [3, 'JP2C Ch3']]),
    cabIR: { on: true, fromLibrary: false, mic: 'Ribbon 160', position: 4, levelDb: -1.5, highPassHz: 95, lowPassHz: 7800, micsByCab: {} },
    currentIR: { shortName: '412 V30', fullName: 'Factory/Ribbon 160/412 V30' },
    irNames: new Map([[1, '412 V30'], [2, '412 Greenback'], [3, '412 Recto']]),
    library: {
      factory: [{ index: 0, name: 'Silver Jubilee Ch1', hash: 'a'.repeat(64), author: 'Neural DSP', description: '' }],
      user: [{ index: 0, name: 'Cloud Boutique', hash: 'b'.repeat(64), author: 'ToneMaker', description: '0d3f6c2a-1b4e-4c8d-9a7f-5e2b8c1d0a01' }],
      irFactory: [{ index: 0, name: '412 V30' }, { index: 1, name: '412 Greenback' }],
      irUser: [{ index: 0, name: 'OwnHammer 412 Mix' }],
    },
    blocks: {
      pre1: makeBlock('Green 808', true, { Overdrive: 3.5, Tone: 6.2, Level: 65 }),
      pre2: makeBlock('None', false),
      post1: makeBlock('Chorus 229T', false, { Mix: 40, Rate: 1.4, Depth: 55 }),   // switched OFF with known params
      post2: makeBlock('Analog Delay', false, { Mix: 28, Feedback: 35, 'Delay Time': 420, Sync: 0 }),   // switched OFF with known params
      post3: makeBlock('Hall', true, { Mix: 22, Decay: 2.8, 'Pre Delay': 24 }),
    },
    exp: {
      loaded: true,
      preset: 2,
      ranges: {
        gain: { on: true, min: 25, max: 75, inverted: false },
        level: { on: true, min: 10, max: 90, inverted: true },
      },
      bypass: {
        post2: { on: true, mode: 'heelToe', inverted: false, delay: 600, latch: false },
        pre1: { on: true, mode: 'switch', inverted: true, delay: 0, latch: true },
      },
    },
  };
}

async function run() {
  // ------------------------------------------------------------------ 1. src/preset-files.js (safe bounded I/O)
  {
    check('sanitizePresetFilename strips illegal chars, trims, avoids Windows reserved names, adds .nano-preset.json',
      sanitizePresetFilename('JP2C: Lead / Solo?') === 'JP2C Lead Solo.nano-preset.json'
      && sanitizePresetFilename('CON') === 'CON-preset.nano-preset.json'
      && sanitizePresetFilename('NUL') === 'NUL-preset.nano-preset.json'
      && sanitizePresetFilename('   ') === 'preset.nano-preset.json'
      && sanitizePresetFilename('My Tone.nano-preset.json') === 'My Tone.nano-preset.json',
      [sanitizePresetFilename('JP2C: Lead / Solo?'), sanitizePresetFilename('CON'), sanitizePresetFilename('My Tone.nano-preset.json')]);

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nano-preset-files-'));
    try {
      const target = path.join(tmp, 'saved.nano-preset.json');
      let lastSave = null, nextSave = target, nextOpen = target;
      const pf = createPresetFiles({
        formatDir,
        chooseSave: async (opts) => { lastSave = opts; return nextSave; },
        chooseOpen: async () => nextOpen,
      });
      const fmt = await pf.handle('format');
      check('preset-files format returns presetSchema, backupSchema and effects', fmt.ok && fmt.presetSchema.title && fmt.backupSchema.title && fmt.effects.effects.length > 0);
      const exp = await pf.handle('export', { suggestedName: 'Blues: Club?', json: '{"ok":true}\n' });
      check('preset-files export uses sanitized defaultName and writes UTF-8 JSON', exp.ok && lastSave.defaultName === 'Blues Club.nano-preset.json' && fs.readFileSync(target, 'utf8') === '{"ok":true}\n');
      const tooBig = await pf.handle('export', { suggestedName: 'Big', json: 'x'.repeat(MAX_PRESET_BYTES + 10) });
      check('preset-files export refuses payloads larger than 256 KB', !tooBig.ok && /256 KB/.test(tooBig.error));
      const opened = await pf.handle('open');
      check('preset-files open returns filename and exact bytes', opened.ok && opened.name === 'saved.nano-preset.json' && Buffer.from(opened.bytes).toString('utf8') === '{"ok":true}\n');

      // Bounded read: oversized file > 4 MB
      const huge = path.join(tmp, 'huge.json');
      fs.writeFileSync(huge, Buffer.alloc(4 * 1024 * 1024 + 5, 0x20));
      nextOpen = huge;
      const openedHuge = await pf.handle('open');
      check('preset-files open flags files over 4 MB as tooLarge via bounded fd read', openedHuge.ok && openedHuge.tooLarge === true);

      // Dot-segments rejected on open and save (use raw path strings so path.join doesn't normalize them away)
      nextOpen = tmp + path.sep + 'sub' + path.sep + '..' + path.sep + 'saved.nano-preset.json';
      const openDot = await pf.handle('open');
      nextSave = tmp + path.sep + '.' + path.sep + 'dot-out.nano-preset.json';
      const saveDot = await pf.handle('export', { suggestedName: 'x', json: '{}' });
      check('preset-files rejects dot-segments (./..) on both open and export',
        !openDot.ok && /\.\.|"\."/.test(openDot.error) && !saveDot.ok && /\.\.|"\."/.test(saveDot.error),
        [openDot.error, saveDot.error]);

      // Symlink target & symlink parent dir rejected on open and save
      const symFile = path.join(tmp, 'link.nano-preset.json');
      fs.symlinkSync(target, symFile);
      nextOpen = symFile;
      const openSym = await pf.handle('open');
      nextSave = symFile;
      const saveSym = await pf.handle('export', { suggestedName: 'x', json: '{}' });
      const realSub = path.join(tmp, 'real-sub'); fs.mkdirSync(realSub);
      const symDir = path.join(tmp, 'sym-sub'); fs.symlinkSync(realSub, symDir);
      nextSave = path.join(symDir, 'out.nano-preset.json');
      const saveSymDir = await pf.handle('export', { suggestedName: 'x', json: '{}' });
      check('preset-files rejects symlinks (file and parent folder) on both open and export',
        !openSym.ok && /symbolic link/i.test(openSym.error)
        && !saveSym.ok && /symbolic link/i.test(saveSym.error)
        && !saveSymDir.ok && /symbolic link/i.test(saveSymDir.error),
        [openSym.error, saveSym.error, saveSymDir.error]);

      // Non-regular files (directory and POSIX FIFO) rejected cleanly without hanging
      nextOpen = realSub;
      const openDir = await pf.handle('open');
      let fifoOk = true, fifoErr = '';
      if (process.platform !== 'win32') {
        const fifo = path.join(tmp, 'pipe.json');
        execFileSync('mkfifo', [fifo]);
        nextOpen = fifo;
        const openFifo = await pf.handle('open');
        fifoOk = !openFifo.ok && /regular/i.test(openFifo.error);
        fifoErr = openFifo.error;
      }
      check('preset-files rejects non-regular files (directory and POSIX FIFO) without hanging',
        !openDir.ok && /regular/i.test(openDir.error) && fifoOk,
        [openDir.error, fifoErr]);

      nextOpen = null;
      const cancelled = await pf.handle('open');
      check('preset-files open handles dialog cancel', cancelled.canceled === true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }

  // ------------------------------------------------------------------ 2. serializePreset & lossy export refusal (Finding 5)
  const st = sampleState();
  const exp = IO.serializePreset({
    formatVersion: F.VERSION,
    state: st,
    presetNumber: 2,
    presetName: 'Blues Club',
    presetEmpty: false,
    activeCaptureSlot: 1,
    activeIRSlot: 1,
    selectedIRIsFactory: true,
    cabToneKnown: () => true,
    gateRaw: 148,
    gatePercent: 40,
    gateExactRaw: 148,
    appVersion: '1.3.1',
    exportedAt: new Date('2026-12-20T12:00:00Z'),
    isDemo: false,
    effects,
    checker,
    captureCloudIdFn: captureCloudId,
  });
  const checked = checker.check(exp.json);
  check('exported preset passes NanoPresetFormat checker with 0 errors and 0 warnings',
    exp.ok && checked.ok && checked.errors.length === 0 && checked.warnings.length === 0 && exp.notices.length === 0,
    { ok: exp.ok, err: exp.error, errors: checked.errors, warnings: checked.warnings, notices: exp.notices });
  check('exported preset references capture only (no audio, no wav, no serial/pedal name) and keeps cab mic + position',
    exp.data.format === 'nano-preset'
    && exp.data.formatVersion === F.VERSION
    && exp.data.preset.capture.name === 'Silver Jubilee Ch1'
    && exp.data.preset.capture.hash === 'a'.repeat(64)
    && exp.data.preset.capture.source === 'factory'
    && !('cns' in exp.data.preset.capture)
    && !('wav' in exp.data.preset.cab)
    && exp.data.preset.cab.mic === 'Ribbon 160'
    && exp.data.preset.cab.position === 4
    && exp.data.preset.effects.post2.on === false
    && exp.data.preset.effects.post2.params.Mix.value === 28
    && exp.data.preset.expression.sweeps.captureVolume.inverted === true
    && exp.data.preset.expression.switches.pre1.latch === true);

  // Finding 5: refuse lossy exports when gate, cab tone, or tempo are unknown; warn on fractional gate raw rounding
  {
    const noGate = IO.serializePreset({
      formatVersion: F.VERSION, state: st, presetNumber: 2, presetName: 'No Gate',
      activeCaptureSlot: 1, activeIRSlot: 1, selectedIRIsFactory: true, cabToneKnown: () => true,
      gateRaw: null, gatePercent: null, isDemo: false, effects, checker,
    });
    const noCabTone = IO.serializePreset({
      formatVersion: F.VERSION, state: st, presetNumber: 2, presetName: 'No Cab Tone',
      activeCaptureSlot: 1, activeIRSlot: 1, selectedIRIsFactory: true, cabToneKnown: (k) => k !== 'level',
      gateRaw: 148, gatePercent: 40, isDemo: false, effects, checker,
    });
    const stNoTempo = { ...sampleState(), presetTempo: null };
    const noTempo = IO.serializePreset({
      formatVersion: F.VERSION, state: stNoTempo, presetNumber: 2, presetName: 'No Tempo',
      activeCaptureSlot: 1, activeIRSlot: 1, selectedIRIsFactory: true, cabToneKnown: () => true,
      gateRaw: 148, gatePercent: 40, isDemo: false, effects, checker,
    });
    const fracGate = IO.serializePreset({
      formatVersion: F.VERSION, state: st, presetNumber: 2, presetName: 'Frac Gate',
      activeCaptureSlot: 1, activeIRSlot: 1, selectedIRIsFactory: true, cabToneKnown: () => true,
      gateRaw: 128, gatePercent: 20, gateExactRaw: 128.42, isDemo: false, effects, checker,
    });
    check('lossy export refused when gate, cab tone, or tempo is unknown (never invents defaults)',
      !noGate.ok && /gate reduction/i.test(noGate.error)
      && !noCabTone.ok && /cab level/i.test(noCabTone.error)
      && !noTempo.ok && /tempo/i.test(noTempo.error),
      [noGate.error, noCabTone.error, noTempo.error]);
    check('fractional gate raw rounding surfaces an explicit warning notice on export',
      fracGate.ok && fracGate.notices.some((n) => /128\.42.*rounded to whole byte 128/.test(n)),
      fracGate.notices);
  }

  // A cab played from the library (or bypassed): the pedal reports no level and filters, and the state still holds the last cab's.
  {
    const stale = sampleState();
    Object.assign(stale.cabIR, { on: true, fromLibrary: false, levelDb: -3, highPassHz: 120, lowPassHz: 6000 });
    const base = {
      formatVersion: F.VERSION, state: stale, presetNumber: 2, presetName: 'Slot Cab',
      activeCaptureSlot: 1, activeIRSlot: 1, selectedIRIsFactory: true, cabToneKnown: () => true,
      gateRaw: 148, gatePercent: 40, isDemo: false, backupMode: true, effects, checker,
    };
    const first = IO.serializePreset(base);
    Object.assign(stale.cabIR, { fromLibrary: true });   // the next preset: only the reference changes, the numbers stay
    const unknown = { activeIRSlot: null, cabToneKnown: () => false };
    const lib = IO.serializePreset({ ...base, ...unknown, presetName: 'Library Cab' });
    const single = IO.serializePreset({ ...base, ...unknown, presetName: 'Library Cab', backupMode: false });
    Object.assign(stale.cabIR, { fromLibrary: false, on: false });
    const off = IO.serializePreset({ ...base, ...unknown, presetName: 'Cab Off', backupMode: false });
    const tone = (r) => r.ok && (({ level, highPass, lowPass, 'x-toneUnread': unread }) => ({ level, highPass, lowPass, unread }))(r.data.preset.cab);
    const placeholders = JSON.stringify({ level: { value: 0, unit: 'dB' }, highPass: { value: 20, unit: 'Hz' }, lowPass: { value: 20000, unit: 'Hz' }, unread: true });
    check('a cab in a slot keeps its reported level and filters (-3 dB, 120 Hz, 6000 Hz), unmarked',
      first.ok && first.data.preset.cab.level.value === -3 && first.data.preset.cab.highPass.value === 120
      && first.data.preset.cab.lowPass.value === 6000 && !('x-toneUnread' in first.data.preset.cab), tone(first));
    check('backup of a library cab after it: x-toneUnread with the native placeholders and no raw, never the last cab’s tone',
      JSON.stringify(tone(lib)) === placeholders && checker.check(lib.json).ok && checker.check(lib.json).warnings.length === 0
      && lib.notices.some((n) => /marked unread/.test(n)), { tone: tone(lib), notices: lib.notices });
    check('a bypassed cab exports the same marker; a single export of a library cab that is on is still refused (as native)',
      JSON.stringify(tone(off)) === placeholders && !single.ok && /cab level/i.test(single.error), { off: tone(off) || off.error, single: single.error });
  }

  // Off effect with unread params on a real pedal -> exports unread:true with NO params property
  {
    const stUnread = sampleState();
    stUnread.blocks.post2 = makeBlock('Analog Delay', false, {}, { paramsLoaded: false });
    const r = IO.serializePreset({
      formatVersion: F.VERSION, state: stUnread, presetNumber: 2, presetName: 'Unread Off FX',
      activeCaptureSlot: 1, activeIRSlot: 1, selectedIRIsFactory: true, cabToneKnown: () => true,
      gateRaw: 128, gatePercent: 20, isDemo: false, effects, checker,
    });
    const c = checker.check(r.json);
    check('switched-off effect with unread params exports unread:true and no params (schema-valid)',
      r.ok && c.ok && r.data.preset.effects.post2.unread === true && !('params' in r.data.preset.effects.post2) && c.warnings.some((w) => w.code === 'effect.defaults'),
      { err: r.error, fx: r.data && r.data.preset.effects.post2, warnings: c.warnings });
  }

  // Out-of-range gate raw (82), newer-firmware unknown effect (0x7E), preset literally named "Empty", and empty preset
  {
    const stEdge = sampleState();
    stEdge.blocks.pre2 = { model: 'None', unknownId: '7E', on: true, params: [] };
    stEdge.currentIR = { shortName: 'OwnHammer 412 Mix', fullName: 'OwnHammer 412 Mix' };
    const rNamedEmpty = IO.serializePreset({
      formatVersion: F.VERSION, state: stEdge, presetNumber: 5, presetName: 'Empty', presetEmpty: false,
      activeCaptureSlot: 1, activeIRSlot: null, selectedIRIsFactory: false, cabToneKnown: () => true,
      gateRaw: 82, gatePercent: null, isDemo: true, effects, checker,
    });
    const cEdge = checker.check(rNamedEmpty.json);
    check('preset literally named "Empty" keeps its name; out-of-range gate raw=82, unknown effect id=126, user IR without mic all pass schema',
      rNamedEmpty.ok && cEdge.ok
      && rNamedEmpty.data.preset.name === 'Empty'
      && rNamedEmpty.data.preset.gate.reduction.value === null
      && rNamedEmpty.data.preset.gate.reduction.raw === 82
      && !('unit' in rNamedEmpty.data.preset.gate.reduction)
      && rNamedEmpty.data.preset.effects.pre2.model === null
      && rNamedEmpty.data.preset.effects.pre2.id === 126
      && rNamedEmpty.data.preset.cab.source === 'pedal'
      && rNamedEmpty.data.preset.cab.mic === null
      && rNamedEmpty.data.preset.cab.position === null,
      { err: rNamedEmpty.error, errors: cEdge.errors, preset: rNamedEmpty.data && rNamedEmpty.data.preset });

    const rEmptySlot = IO.serializePreset({
      formatVersion: F.VERSION, state: stEdge, presetNumber: 30, presetName: null, presetEmpty: true,
      activeCaptureSlot: 1, activeIRSlot: null, selectedIRIsFactory: false, cabToneKnown: () => true,
      gateRaw: 128, gatePercent: 20, isDemo: true, effects, checker,
    });
    check('empty preset exports "Preset 30" and preserves all actual blocks (never assumed blank)',
      rEmptySlot.ok && rEmptySlot.data.preset.name === 'Preset 30' && rEmptySlot.data.preset.effects.pre1.model === 'Green 808');
  }

  // ------------------------------------------------------------------ 3. validation errors
  {
    const badJson = IO.validatePresetFile('{ not json', checker);
    const badVer = IO.validatePresetFile(exp.json.replace(F.VERSION, '9.9'), checker);
    const backup = fs.readFileSync(path.join(formatDir, 'examples', 'whole-pedal.nano-backup.json'));
    const backupRes = IO.validatePresetFile(backup, checker);
    check('invalid JSON rejected with file.notJson', !badJson.ok && badJson.errors.some((e) => e.code === 'file.notJson'));
    check('wrong formatVersion rejected with format.version', !badVer.ok && badVer.errors.some((e) => e.code === 'format.version'));
    check('nano-backup rejected for single-preset import with clear message', !backupRes.ok && /whole-pedal backup/i.test(backupRes.errors[0].message));
  }

  // ------------------------------------------------------------------ 4. planImport matching (capture hash/name, cab+mic+pos, bypassed refs, null FX, missing warnings)
  {
    const pedalMoved = {
      captureSlots: new Map([[1, '5150 Lead'], [2, 'JP2C Ch3'], [4, 'Silver Jubilee Ch1']]),
      cabSlots: new Map([[1, '412 Greenback'], [2, '412 Recto'], [3, '412 V30']]),
      libraryFactory: [{ name: 'Silver Jubilee Ch1', hash: 'a'.repeat(64) }],
      libraryUser: [],
      irFactory: [{ name: '412 V30' }, { name: '412 Greenback' }],
      irUser: [],
      currentCapture: { name: '5150 Lead', id: '' },
      activeCaptureSlot: 1,
      currentCab: { slot: 1, name: '412 Greenback', mic: 'Dynamic 57', position: 1 },
      currentEffects: { pre1: { model: 'OD250', on: true }, pre2: { model: 'Utility Gate', on: true }, post1: { model: 'None', on: false }, post2: { model: 'None', on: false }, post3: { model: 'None', on: false } },
      micsByCab: {},
      tempoLocked: false,
      tempoRange: { min: 40, max: 240, decimals: true },
    };
    const plan = IO.planImport({ preset: exp.data.preset, pedal: pedalMoved, effects });
    check('capture matches by hash/name into slot 4 (not stale slotHint 1)', plan.capture.action === 'select-slot' && plan.capture.slot === 4);
    check('cab matches by name into slot 3 (not stale slotHint 1) and flags persistent shared-slot mic change for explicit opt-in',
      plan.cab.action === 'select-slot' && plan.cab.slot === 3 && plan.hasSharedCabMicChange
      && plan.cab.micChange.mic === 'Ribbon 160' && plan.cab.micChange.position === 4
      && plan.warnings.some((w) => /slot 3/.test(w)));
    check('switched-off effects post1 & post2 are planned to be applied with all params and on:false',
      plan.effects.post1.action === 'apply' && plan.effects.post1.on === false && plan.effects.post1.params.length > 0
      && plan.effects.post2.action === 'apply' && plan.effects.post2.on === false && plan.effects.post2.params.find((p) => p.name === 'Mix').value === 28);
    check('null slot pre2 warns honestly when firmware cannot clear existing Utility Gate to empty',
      plan.effects.pre2.action === 'clear' && plan.effects.pre2.existingModel === 'Utility Gate'
      && plan.warnings.some((w) => /Utility Gate/.test(w) && /cannot clear/i.test(w)));

    // Finding 4: bypassed capture & bypassed cab references are STILL resolved to their matching slots!
    const pBypass = JSON.parse(exp.json).preset;
    pBypass.capture.on = false;
    pBypass.cab.on = false;
    const bypassPlan = IO.planImport({ preset: pBypass, pedal: pedalMoved, effects });
    check('bypassed capture and bypassed cab still resolve their referenced slots (select-then-bypass)',
      bypassPlan.capture.action === 'select-then-bypass' && bypassPlan.capture.slot === 4
      && bypassPlan.cab.action === 'select-then-bypass' && bypassPlan.cab.slot === 3);

    // Missing capture & cab: never silently substitute slotHint!
    const pedalMissing = {
      ...pedalMoved,
      captureSlots: new Map([[1, 'Other Amp']]),
      cabSlots: new Map([[1, 'Other Cab']]),
      libraryFactory: [],
      irFactory: [],
    };
    const missingPlan = IO.planImport({ preset: exp.data.preset, pedal: pedalMissing, effects });
    check('missing capture and cab warn clearly and NEVER substitute slotHint',
      missingPlan.capture.action === 'missing' && /not on this pedal/.test(missingPlan.capture.message)
      && missingPlan.cab.action === 'missing' && /not on this pedal/.test(missingPlan.cab.message)
      && missingPlan.needsChoice === true);
  }

  // ------------------------------------------------------------------ 5. applyImportPlan & strict read-back (Findings 1, 3, 4)
  {
    const pedal = {
      captureSlots: new Map([[1, '5150 Lead'], [4, 'Silver Jubilee Ch1']]),
      cabSlots: new Map([[1, '412 Greenback'], [3, '412 V30']]),
      libraryFactory: [{ name: 'Silver Jubilee Ch1', hash: 'a'.repeat(64) }],
      libraryUser: [],
      irFactory: [{ name: '412 V30' }, { name: '412 Greenback' }],
      irUser: [],
      currentCapture: { name: '5150 Lead', id: '' },
      activeCaptureSlot: 1,
      currentCab: { slot: 1, name: '412 Greenback', mic: 'Dynamic 57', position: 1 },
      currentEffects: { pre1: { model: 'OD250', on: true }, pre2: { model: 'Utility Gate', on: true }, post1: { model: 'None', on: false }, post2: { model: 'None', on: false }, post3: { model: 'None', on: false } },
      micsByCab: {},
      tempoLocked: false,
      tempoRange: { min: 40, max: 240, decimals: true },
    };
    const plan = IO.planImport({ preset: exp.data.preset, pedal, effects });
    const makeMock = ({ lockAfter = Infinity, lockReason = 'preset-switched', failCabSlot = false, failCabMic = false, confirmCab = true, failFxModel = null, failParam = null, mutateReadBack = null } = {}) => {
      const log = [];
      let writeCount = 0, busy = false, fileBusyDuringWrites = true, markedUnsaved = false;
      const markedKnown = [];
      const actual = {
        gate: { on: false, raw: 108 },
        amp: { gain: 0, bass: 0, mid: 0, treble: 0, level: 0 },
        capture: { on: false, name: '', volumeDb: 0 },
        cab: { on: false, name: '', mic: 'Dynamic 57', position: 1, micVerified: true, toneKnown: true, levelDb: 0, highPassHz: 20, lowPassHz: 20000 },
        effects: Object.fromEntries(IO.SLOTS.map((s) => [s, { model: 'None', on: false, paramsFresh: false, params: [] }])),
        tempo: 120,
        expression: { fresh: true, sweeps: {}, switches: {} },
      };
      const tick = () => { writeCount++; if (!busy) fileBusyDuringWrites = false; };
      const env = {
        isLocked: () => (writeCount >= lockAfter ? lockReason : ''),
        setFileBusy: (v) => { busy = Boolean(v); },
        setGate: async (on, raw) => { tick(); log.push(['gate', on, raw]); actual.gate = { on, raw }; return true; },
        setAmp: async (k, raw) => { tick(); log.push(['amp', k, raw]); actual.amp[k] = raw; return true; },
        setCaptureSlot: async (slot) => { tick(); log.push(['capSlot', slot]); actual.capture.on = slot > 0; actual.capture.name = pedal.captureSlots.get(slot) || ''; return true; },
        setCaptureVolume: async (db) => { tick(); log.push(['capVol', db]); actual.capture.volumeDb = db; return true; },
        setCabSlot: async (slot) => {
          tick(); log.push(['cabSlot', slot]);
          if (failCabSlot && slot > 0) return false;
          actual.cab.on = slot > 0; actual.cab.name = pedal.cabSlots.get(slot) || '';
          return true;
        },
        confirmCabSlot: async (slot, name) => { log.push(['confirmCab', slot, name]); return confirmCab; },
        setCabMic: async (mic, pos) => {
          tick(); log.push(['cabMic', mic, pos]);
          if (failCabMic) return false;
          actual.cab.mic = mic; actual.cab.position = pos;
          return true;
        },
        setCabTone: async (t) => { tick(); log.push(['cabTone', t.levelDb, t.highPassHz, t.lowPassHz]); Object.assign(actual.cab, t); return true; },
        getBlockOn: (slot) => actual.effects[slot].on,
        setBlockOn: async (slot, on) => { tick(); log.push(['fxOn', slot, on]); actual.effects[slot].on = on; actual.effects[slot].paramsFresh = on; return true; },
        clearBlock: async (slot) => { tick(); log.push(['fxClear', slot]); actual.effects[slot].on = false; return true; },
        setBlockModel: async (slot, model) => {
          tick(); log.push(['fxModel', slot, model]);
          if (failFxModel && failFxModel === slot) return false;
          actual.effects[slot].model = model; actual.effects[slot].params = [];
          return true;
        },
        setBlockParam: async (slot, p) => {
          tick(); log.push(['fxParam', slot, p.name, p.value]);
          if (failParam && failParam === slot + ':' + p.name) return false;
          actual.effects[slot].params.push({ name: p.name, value: p.value });
          return true;
        },
        markBlockParamsKnown: (slot, model) => { markedKnown.push([slot, model]); },
        setTempo: async (bpm) => { tick(); log.push(['tempo', bpm]); actual.tempo = bpm; return true; },
        setExpression: async (e) => {
          tick(); log.push(['exp', Object.keys(e.sweeps).length, Object.keys(e.switches).length]);
          actual.expression = { fresh: true, sweeps: e.sweeps, switches: e.switches };
          return true;
        },
        readBack: async () => { if (mutateReadBack) mutateReadBack(actual); return { ok: true, actual }; },
        markUnsaved: () => { markedUnsaved = true; },
      };
      return { env, log, actual, markedKnown, state: () => ({ fileBusyDuringWrites, markedUnsaved, busy }) };
    };

    // Finding 1 (P0): default live-edit import does NOT mutate persistent shared cab slot mic!
    {
      const m = makeMock();
      const res = await IO.applyImportPlan({ plan, env: m.env });
      check('default live-edit import skips persistent shared cab mic write, reports it in skipped, reports null-FX firmware limitation, 0 diffs, marked unsaved',
        res.ok && res.diffs.length === 0 && res.failed.length === 0
        && !m.log.some((e) => e[0] === 'cabMic')
        && res.skipped.some((s) => /Cab microphone.*shared slot 3.*not changed/i.test(s))
        && res.skipped.some((s) => /pre2.*cannot clear.*Utility Gate/i.test(s))
        && m.state().fileBusyDuringWrites && m.state().markedUnsaved,
        { diffs: res.diffs, failed: res.failed, skipped: res.skipped });
      check('switched-off post2 (Analog Delay) had its model + Mix=28 written and ended OFF',
        m.log.some((e) => e[0] === 'fxModel' && e[1] === 'post2' && e[2] === 'Analog Delay')
        && m.log.some((e) => e[0] === 'fxParam' && e[1] === 'post2' && e[2] === 'Mix' && e[3] === 28)
        && m.actual.effects.post2.on === false);
    }

    // A cab tone that is unread in the file is never written, in every way the cab can be resolved, and never a difference.
    for (const [what, change, opts] of [
      ['slot cab', {}],
      ['bypassed cab', { on: false }],
      ['bypassed cab without a name', { on: false, name: null }],
      ['missing cab, kept', { name: 'Nowhere Cab', source: 'unknown' }],
      ['missing cab, switched off', { name: 'Nowhere Cab', source: 'unknown' }, { missingCab: 'bypass' }],
      ['bypassed missing cab', { on: false, name: 'Nowhere Cab', source: 'unknown' }],
      ['slot cab without tone fields', { level: null, highPass: undefined, lowPass: { value: null }, 'x-toneUnread': undefined }],
    ]) {
      const preset = structuredClone(exp.data.preset);
      Object.assign(preset.cab, {
        level: { value: 0, unit: 'dB' }, highPass: { value: 20, unit: 'Hz' }, lowPass: { value: 20000, unit: 'Hz' }, 'x-toneUnread': true,
      }, change);
      const m = makeMock();
      Object.assign(m.actual.cab, { levelDb: -7, highPassHz: 300, lowPassHz: 4000 });   // the pedal's own, freshly read
      const res = await IO.applyImportPlan({ plan: IO.planImport({ preset, pedal, effects }), options: opts, env: m.env });
      check('unread cab tone (' + what + '): no level or filter write, listed as skipped, read-back without a difference',
        res.ok && res.verified && !m.log.some((e) => e[0] === 'cabTone') && m.actual.cab.levelDb === -7
        && res.skipped.filter((s) => /Cab level and filters were unread/.test(s)).length === 1,
        { log: m.log.filter((e) => /cab/i.test(e[0])), skipped: res.skipped, diffs: res.diffs, failed: res.failed });
    }

    // Finding 1 (P0): opt-in applyCabMic=true with failed setCabSlot or unconfirmed confirmCabSlot sends ZERO cabMic writes!
    {
      const mFail = makeMock({ failCabSlot: true });
      const rFail = await IO.applyImportPlan({ plan, options: { applyCabMic: true }, env: mFail.env });
      check('failed cab-slot select sends ZERO cabMic writes even with applyCabMic=true',
        !mFail.log.some((e) => e[0] === 'cabMic')
        && rFail.failed.some((f) => /Cab slot 3/.test(f))
        && rFail.skipped.some((s) => /selecting cab slot 3 failed/i.test(s)),
        { failed: rFail.failed, skipped: rFail.skipped });

      const mUnconf = makeMock({ confirmCab: false });
      const rUnconf = await IO.applyImportPlan({ plan, options: { applyCabMic: true }, env: mUnconf.env });
      check('unconfirmed cab-slot select sends ZERO cabMic writes even with applyCabMic=true',
        !mUnconf.log.some((e) => e[0] === 'cabMic')
        && rUnconf.skipped.some((s) => /could not be confirmed/i.test(s)),
        { skipped: rUnconf.skipped });

      const mOptIn = makeMock({ confirmCab: true });
      const rOptIn = await IO.applyImportPlan({ plan, options: { applyCabMic: true }, env: mOptIn.env });
      check('opt-in applyCabMic=true with confirmed cab slot writes cabMic and preserves Ribbon 160 pos 4 on read-back',
        rOptIn.ok && rOptIn.diffs.length === 0
        && mOptIn.log.some((e) => e[0] === 'confirmCab' && e[1] === 3)
        && mOptIn.log.some((e) => e[0] === 'cabMic' && e[1] === 'Ribbon 160' && e[2] === 4)
        && mOptIn.actual.cab.mic === 'Ribbon 160' && mOptIn.actual.cab.position === 4,
        { diffs: rOptIn.diffs });
    }

    // Finding 3 (P1): dropped FX write -> failed (not applied); missing mic/pos, short FX array, unread ON FX, missing cab tone, absent expression -> ALL reported in diffs!
    {
      const mDrop = makeMock({ failParam: 'pre1:Tone' });
      const rDrop = await IO.applyImportPlan({ plan, env: mDrop.env });
      check('dropped FX param write is recorded in failed (not applied) and reported on read-back',
        rDrop.failed.includes('pre1 Green 808 Tone')
        && !rDrop.applied.includes('pre1 Green 808 Tone')
        && rDrop.diffs.some((d) => /pre1.*Tone.*missing/i.test(d)),
        { failed: rDrop.failed, diffs: rDrop.diffs });

      const mPartial = makeMock({
        mutateReadBack: (a) => {
          a.cab.micVerified = false;
          a.cab.toneKnown = false;
          a.effects.pre1.params = a.effects.pre1.params.slice(0, 1);   // short array!
          a.effects.post3.paramsFresh = false;                         // unread ON FX!
          a.expression = { fresh: false, sweeps: {}, switches: {} };   // absent expression reply!
        },
      });
      const rPartial = await IO.applyImportPlan({ plan, options: { applyCabMic: true }, env: mPartial.env });
      check('missing mic/pos, unverified cab tone, short FX param array, unread ON FX, and absent expression reply are ALL reported explicitly in diffs',
        rPartial.diffs.some((d) => /Cab microphone could not be verified/.test(d))
        && rPartial.diffs.some((d) => /Cab mic position could not be verified/.test(d))
        && rPartial.diffs.some((d) => /Cab level and filters could not be verified/.test(d))
        && rPartial.diffs.some((d) => /pre1.*incomplete/.test(d))
        && rPartial.diffs.some((d) => /post3.*no fresh reply/.test(d))
        && rPartial.diffs.some((d) => /Expression assignments could not be verified/.test(d)),
        rPartial.diffs);
    }

    // Finding 4 (P1): bypassed capture & bypassed cab execute select-then-bypass cleanly!
    {
      const pBypass = JSON.parse(exp.json).preset;
      pBypass.capture.on = false; pBypass.cab.on = false;
      const bypassPlan = IO.planImport({ preset: pBypass, pedal, effects });
      const mBy = makeMock();
      const rBy = await IO.applyImportPlan({ plan: bypassPlan, env: mBy.env });
      const capSlots = mBy.log.filter((e) => e[0] === 'capSlot').map((e) => e[1]);
      const cabSlots = mBy.log.filter((e) => e[0] === 'cabSlot').map((e) => e[1]);
      check('bypassed capture & cab apply referenced slot then bypass (4->0, 3->0) without mutating shared mic',
        rBy.ok && JSON.stringify(capSlots) === '[4,0]' && JSON.stringify(cabSlots) === '[3,0]'
        && !mBy.log.some((e) => e[0] === 'cabMic'),
        { capSlots, cabSlots, diffs: rBy.diffs });
    }

    // Round-2 Findings 4 & 5 (P1): failed mic restores cab bypass, failed FX model skips params & enable, failed param never marks known, abort after persistent mic reports persistentChanges!
    {
      const pBypass = JSON.parse(exp.json).preset;
      pBypass.capture.on = false; pBypass.cab.on = false;
      const bypassPlan = IO.planImport({ preset: pBypass, pedal, effects });
      const mFailMic = makeMock({ confirmCab: true, failCabMic: true });
      const rFailMic = await IO.applyImportPlan({ plan: bypassPlan, options: { applyCabMic: true }, env: mFailMic.env });
      const cabSlots = mFailMic.log.filter((e) => e[0] === 'cabSlot').map((e) => e[1]);
      check('failed cab mic write on bypassed cab STILL restores bypass (3->0) and records failure',
        rFailMic.ok && JSON.stringify(cabSlots) === '[3,0]' && mFailMic.actual.cab.on === false
        && rFailMic.failed.some((f) => /Cab slot 3/.test(f)),
        { cabSlots, on: mFailMic.actual.cab.on, failed: rFailMic.failed });

      const mFailModel = makeMock({ failFxModel: 'pre1' });
      const rFailModel = await IO.applyImportPlan({ plan, env: mFailModel.env });
      check('failed FX model selection skips ALL dependent params, skips markBlockParamsKnown, and skips enabling pre1',
        !mFailModel.log.some((e) => e[0] === 'fxParam' && e[1] === 'pre1')
        && !mFailModel.markedKnown.some(([s]) => s === 'pre1')
        && !mFailModel.log.some((e) => e[0] === 'fxOn' && e[1] === 'pre1' && e[2] === true)
        && rFailModel.failed.some((f) => /pre1 model/.test(f))
        && rFailModel.skipped.some((s) => /pre1: skipped .* parameter/i.test(s)),
        { pre1Logs: mFailModel.log.filter((e) => e[1] === 'pre1'), markedKnown: mFailModel.markedKnown, skipped: rFailModel.skipped });

      const mFailParam = makeMock({ failParam: 'post2:Mix' });
      const rFailParam = await IO.applyImportPlan({ plan, env: mFailParam.env });
      check('failed FX param write does NOT call markBlockParamsKnown for that slot (other healthy slots still marked)',
        !mFailParam.markedKnown.some(([s]) => s === 'post2')
        && mFailParam.markedKnown.some(([s]) => s === 'pre1')
        && rFailParam.failed.includes('post2 Analog Delay Mix'),
        { markedKnown: mFailParam.markedKnown, failed: rFailParam.failed });

      // Lock after cabMic has gone out (gate=1, 5 amp=6, capSlot=7, capVol=8, cabSlot=9, cabMic=10 -> lockAfter 11)
      const mAbortAfterMic = makeMock({ confirmCab: true, lockAfter: 11, lockReason: 'preset-switched' });
      const rAbortAfterMic = await IO.applyImportPlan({ plan, options: { applyCabMic: true }, env: mAbortAfterMic.env });
      check('abort AFTER persistent cab mic write reports persistentChanges honestly (non-empty)',
        !rAbortAfterMic.ok && rAbortAfterMic.aborted === 'preset-switched'
        && Array.isArray(rAbortAfterMic.persistentChanges) && rAbortAfterMic.persistentChanges.length === 1
        && /shared cab slot 3/i.test(rAbortAfterMic.persistentChanges[0]),
        { aborted: rAbortAfterMic.aborted, persistentChanges: rAbortAfterMic.persistentChanges });
    }

    // Preset switch before first write, mid-import, and disconnect mid-import
    {
      const m0 = makeMock({ lockAfter: 0, lockReason: 'preset-switched' });
      const r0 = await IO.applyImportPlan({ plan, env: m0.env });
      check('preset switch before first write stops immediately with 0 writes sent',
        !r0.ok && r0.aborted === 'preset-switched' && m0.log.length === 0 && !m0.state().markedUnsaved && !m0.state().busy);

      const m3 = makeMock({ lockAfter: 3, lockReason: 'preset-switched' });
      const r3 = await IO.applyImportPlan({ plan, env: m3.env });
      check('preset switch mid-import stops immediately (at most 3 writes), does not mark unsaved, reports remaining',
        !r3.ok && r3.aborted === 'preset-switched' && m3.log.length === 3 && r3.remaining.length > 0 && !m3.state().markedUnsaved && !m3.state().busy);

      const mDisc = makeMock({ lockAfter: 2, lockReason: 'disconnected' });
      const rDisc = await IO.applyImportPlan({ plan, env: mDisc.env });
      check('disconnect mid-import stops immediately (at most 2 writes), clears fileBusy',
        !rDisc.ok && rDisc.aborted === 'disconnected' && mDisc.log.length === 2 && !mDisc.state().busy);
    }
  }

  // ------------------------------------------------------------------ 6. live-sync FX param trailer bounds check
  {
    const vm = require('vm');
    const liveSrc = fs.readFileSync(path.join(__dirname, '..', 'pro', 'live-sync.js'), 'utf8');
    const state = {
      selectedPreset: 3, pendingParamBlock: 'pre1', pendingParamTimer: null,
      blocks: { pre1: { model: 'Green 808', paramsLoaded: false, paramsFromCache: false, params: [{ index: 0 }, { index: 1 }, { index: 2 }] } },
      protocol: {}, exp: {}, gate: {}, amp: {}, capture: {}, cabIR: {},
    };
    const ctx = {
      window: {}, state, blockSlotConfig: { pre1: { modelSlot: 0 } },
      fxReads: { current: null, answered() {}, switchOf() {} },
      FX_BLOCK_KEYS: ['pre1', 'pre2', 'post1', 'post2', 'post3'],
      parseProtoFields: () => ({}), clamp: (x, a, b) => Math.max(a, Math.min(b, x)),
      captureDbToRaw: (x) => x, captureRawToDb: (x) => x, normalizedToParamValue: (_p, v) => v, paramValueToNormalized: () => 0,
      render: () => {}, log: () => {}, setTimeout, clearTimeout, Date, Map, Set, Math, Number, Boolean, Array, Object, Uint8Array, DataView,
      requestNextFXParamRefresh: () => {},
    };
    ctx.window = ctx;
    ctx.handleFXParamRefreshResponse = function (data) {
      const b = state.blocks[state.pendingParamBlock];
      if (!b || 6 + data[5] > data.length) return;
      b.paramsLoaded = true; b.paramsFromCache = false;
      state.pendingParamBlock = null;
    };
    vm.runInNewContext(liveSrc, ctx);

    // Truncated: declares 12B (3 floats) but only has 8B (2 floats) + 4B trailer 8A 00 00 00
    const twoF = new Uint8Array(new Float32Array([0.5, 0.4]).buffer);
    ctx.handleFXParamRefreshResponse(Uint8Array.from([16, 0xC0, 0x08, 0x06, 0x22, 0x0C, ...twoF, 0x8A, 0x00, 0x00, 0x00]));
    check('live-sync rejects truncated FX param reply whose declared length overlaps the 4-byte trailer (0 indices fresh)',
      state.blocks.pre1.paramsLoaded === false && !state.blocks.pre1.paramsFreshByIndex,
      { loaded: state.blocks.pre1.paramsLoaded, fresh: state.blocks.pre1.paramsFreshByIndex });

    // Valid 1-float partial (4B before 4B trailer)
    state.pendingParamBlock = 'pre1';
    const oneF = new Uint8Array(new Float32Array([0.5]).buffer);
    ctx.handleFXParamRefreshResponse(Uint8Array.from([12, 0xC0, 0x08, 0x06, 0x22, 0x04, ...oneF, 0x8A, 0x00, 0x00, 0x00]));
    check('live-sync valid 1-float FX reply (08 06 22 prefix) stamps ONLY wireIndex 0 fresh before trailer',
      state.blocks.pre1.paramsLoaded === true
      && state.blocks.pre1.paramsFreshByIndex instanceof Map
      && JSON.stringify(Array.from(state.blocks.pre1.paramsFreshByIndex.keys())) === '[0]',
      { loaded: state.blocks.pre1.paramsLoaded, keys: state.blocks.pre1.paramsFreshByIndex && Array.from(state.blocks.pre1.paramsFreshByIndex.keys()) });
  }

  // ------------------------------------------------------------------ 7. Phase A serializePreset & applyExpression=false options
  {
    const expNoRaw = IO.serializePreset({
      formatVersion: F.VERSION,
      state: sampleState(),
      presetNumber: 2,
      presetName: 'Hand Readable',
      activeCaptureSlot: 1,
      activeIRSlot: 1,
      selectedIRIsFactory: true,
      cabToneKnown: () => true,
      gateRaw: 148,
      gatePercent: 40,
      isDemo: false,
      includeRaw: false,
      includeExpression: false,
      meta: { author: 'Tester', description: 'Phase A export' },
      effects,
      checker,
    });
    const cNoRaw = checker.check(expNoRaw.json);
    check('serializePreset supports includeRaw:false, includeExpression:false, meta, and passes schema check',
      expNoRaw.ok && cNoRaw.ok && cNoRaw.errors.length === 0
      && !('raw' in expNoRaw.data.preset.amp.gain)
      && !('raw' in expNoRaw.data.preset.cab.level)
      && !('expression' in expNoRaw.data.preset)
      && expNoRaw.data.meta && expNoRaw.data.meta.author === 'Tester' && expNoRaw.data.meta.description === 'Phase A export'
      && Array.isArray(expNoRaw.unreadSlots) && expNoRaw.unreadSlots.length === 0,
      { ok: expNoRaw.ok, err: expNoRaw.error, errors: cNoRaw.errors });

    // Out-of-range gate raw=82 (value:null) preserves raw even when includeRaw:false so schema stays valid
    const expRawGate = IO.serializePreset({
      formatVersion: F.VERSION,
      state: sampleState(),
      presetNumber: 2,
      presetName: 'Out Of Range Gate',
      activeCaptureSlot: 1,
      activeIRSlot: 1,
      selectedIRIsFactory: true,
      cabToneKnown: () => true,
      gateRaw: 82,
      gatePercent: null,
      isDemo: false,
      includeRaw: false,
      includeExpression: true,
      effects,
      checker,
    });
    check('includeRaw:false preserves gate raw=82 when value is null and preserves expression heel/toe raw',
      expRawGate.ok && expRawGate.data.preset.gate.reduction.raw === 82
      && expRawGate.data.preset.expression.sweeps.gain.heel.raw >= 0);

    // applyExpression:false skips expression write and passes read-back with 0 diffs
    const pedal = {
      captureSlots: new Map([[1, 'Silver Jubilee Ch1']]),
      cabSlots: new Map([[1, '412 V30']]),
      libraryFactory: [{ name: 'Silver Jubilee Ch1', hash: 'a'.repeat(64) }],
      libraryUser: [],
      irFactory: [{ name: '412 V30' }],
      irUser: [],
      currentCapture: { name: 'Silver Jubilee Ch1', id: 'a'.repeat(64) },
      activeCaptureSlot: 1,
      currentCab: { slot: 1, name: '412 V30', mic: 'Ribbon 160', position: 4 },
      currentEffects: Object.fromEntries(IO.SLOTS.map((s) => [s, { model: 'None', on: false }])),
      micsByCab: {},
      tempoLocked: false,
      tempoRange: { min: 40, max: 240, decimals: true },
    };
    const plan = IO.planImport({ preset: exp.data.preset, pedal, effects });
    let expWritten = false;
    const actual = {
      gate: { on: false, raw: 108 },
      amp: { gain: 0, bass: 0, mid: 0, treble: 0, level: 0 },
      capture: { on: false, name: '', volumeDb: 0 },
      cab: { on: false, name: '', mic: 'Ribbon 160', position: 4, micVerified: true, toneKnown: true, levelDb: 0, highPassHz: 20, lowPassHz: 20000 },
      effects: Object.fromEntries(IO.SLOTS.map((s) => [s, { model: 'None', on: false, paramsFresh: false, params: [] }])),
      tempo: 120,
      expression: { fresh: false, sweeps: {}, switches: {} },
    };
    const env = {
      isLocked: () => '',
      setFileBusy: () => {},
      setGate: async (on, raw) => { actual.gate = { on, raw }; return true; },
      setAmp: async (k, raw) => { actual.amp[k] = raw; return true; },
      setCaptureSlot: async (slot) => { actual.capture.on = slot > 0; actual.capture.name = pedal.captureSlots.get(slot) || ''; return true; },
      setCaptureVolume: async (db) => { actual.capture.volumeDb = db; return true; },
      setCabSlot: async (slot) => { actual.cab.on = slot > 0; actual.cab.name = pedal.cabSlots.get(slot) || ''; return true; },
      confirmCabSlot: async () => true,
      setCabMic: async () => true,
      setCabTone: async (t) => { Object.assign(actual.cab, t); return true; },
      getBlockOn: (slot) => actual.effects[slot].on,
      setBlockOn: async (slot, on) => { actual.effects[slot].on = on; actual.effects[slot].paramsFresh = on; return true; },
      clearBlock: async (slot) => { actual.effects[slot].on = false; return true; },
      setBlockModel: async (slot, model) => { actual.effects[slot].model = model; actual.effects[slot].params = []; return true; },
      setBlockParam: async (slot, p) => { actual.effects[slot].params.push({ name: p.name, value: p.value }); return true; },
      markBlockParamsKnown: () => {},
      setTempo: async (bpm) => { actual.tempo = bpm; return true; },
      setExpression: async () => { expWritten = true; return true; },
      readBack: async () => ({ ok: true, actual }),
      markUnsaved: () => {},
    };
    const resNoExp = await IO.applyImportPlan({ plan, options: { applyExpression: false, applyCabMic: false }, env });
    check('applyImportPlan with applyExpression:false sends 0 expression writes, records skip note, and passes read-back',
      resNoExp.ok && !expWritten && resNoExp.diffs.length === 0
      && resNoExp.skipped.some((s) => /apply_expression is off/i.test(s)),
      { expWritten, diffs: resNoExp.diffs, skipped: resNoExp.skipped });
  }

  // ------------------------------------------------------------------ 8. src/preset-library.js (shared local library store)
  {
    // Platform default folder resolution (Decision #3)
    check('defaultLibraryDir matches macOS, Windows, and Linux XDG/fallback conventions',
      defaultLibraryDir({ platform: 'darwin', home: '/Users/alice' }) === path.join('/Users/alice', 'Documents', 'Nano Cortex Library')
      && defaultLibraryDir({ platform: 'win32', home: 'C:\\Users\\alice', env: { USERPROFILE: 'C:\\Users\\alice' } }) === path.join('C:\\Users\\alice', 'Documents', 'Nano Cortex Library')
      && defaultLibraryDir({ platform: 'linux', home: '/home/alice', env: { XDG_DOCUMENTS_DIR: '/home/alice/Docs' } }) === path.join('/home/alice/Docs', 'Nano Cortex Library')
      && defaultLibraryDir({ platform: 'linux', home: '/home/alice', env: { XDG_CONFIG_HOME: '/nonexistent-dir' } }) === path.join('/home/alice', 'Documents', 'Nano Cortex Library'));

    // Hard capture & WAV guards
    const validMinimalWav = (() => {
      const b = Buffer.alloc(48);
      b.write('RIFF', 0, 'ascii'); b.writeUInt32LE(40, 4); b.write('WAVE', 8, 'ascii');
      b.write('fmt ', 12, 'ascii'); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20);
      b.writeUInt16LE(1, 22); b.writeUInt32LE(48000, 24); b.writeUInt32LE(96000, 28);
      b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34);
      b.write('data', 36, 'ascii'); b.writeUInt32LE(4, 40);
      return b;
    })();
    check('library filename & WAV header guards reject .cns/.nam/.bin/.aidata and non-WAVE files',
      !isAllowedLibraryFilename('preset', 'amp.cns')
      && !isAllowedLibraryFilename('preset', 'amp.nam')
      && !isAllowedLibraryFilename('preset', 'amp.bin')
      && !isAllowedLibraryFilename('preset', 'amp.aidata')
      && !isAllowedLibraryFilename('preset', '../escape.nano-preset.json')
      && isAllowedLibraryFilename('preset', 'blues-club-9f2c1a7b.nano-preset.json')
      && isAllowedLibraryFilename('ir', '0123456789abcdef0123456789abcdef.wav')
      && !isAllowedLibraryFilename('ir', 'model.cns')
      && isValidRiffWave(validMinimalWav)
      && !isValidRiffWave(Buffer.from('RIFF\x24\x00\x00\x00WAVEfmt ', 'latin1'))
      && !isValidRiffWave(Buffer.from('NOTAWAVE1234', 'latin1')));

    const baseDoc = JSON.parse(exp.json);
    const withCaptureBlob = structuredClone(baseDoc);
    withCaptureBlob.preset.capture.cns = 'AAAA';
    const withWeights = structuredClone(baseDoc);
    withWeights['x-blob-floats'] = Array.from({ length: 100 }, (_, i) => i * 0.01);
    const withSerial = structuredClone(baseDoc);
    withSerial.origin.serialNumber = 'NP00AM279';
    check('capture payload, raw weight array, and serial number privacy guards reject forbidden JSON',
      /capture/i.test(checkNoCaptureOrPrivacyViolation(withCaptureBlob))
      && /numeric array/i.test(checkNoCaptureOrPrivacyViolation(withWeights))
      && /serial/i.test(checkNoCaptureOrPrivacyViolation(withSerial))
      && checkNoCaptureOrPrivacyViolation(baseDoc) === '');

    const tmpLib = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'nano-lib-test-'));
    try {
      const libRoot = path.join(tmpLib, 'Nano Cortex Library');
      const lib = createPresetLibrary({ dir: libRoot, formatDir });

      // Initial empty list creates exact folder tree
      const emptyList = await lib.list();
      check('library creates exact §2.1 folder tree (index.json, presets/, backups/, irs/, .trash/)',
        emptyList.ok && emptyList.library_ready === true && emptyList.total === 0
        && fs.existsSync(path.join(libRoot, 'index.json'))
        && fs.statSync(path.join(libRoot, 'presets')).isDirectory()
        && fs.statSync(path.join(libRoot, 'backups')).isDirectory()
        && fs.statSync(path.join(libRoot, 'irs')).isDirectory()
        && fs.statSync(path.join(libRoot, '.trash')).isDirectory());

      // Save preset with sidecar metadata (tags, folder, favorite, notes) — sidecar never leaks into .nano-preset.json!
      const s1 = await lib.save({
        preset: baseDoc,
        tags: ['Blues', 'Live', 'blues'],   // deduped case-insensitively
        folder: 'Live Set',
        notes: 'Bridge pickup, roll tone back slightly',
        favorite: true,
      });
      const s2 = await lib.save({
        preset: baseDoc,
        name: 'Blues Club Bright',
        tags: ['Studio', 'Clean'],
        folder: 'Studio',
        favorite: false,
      });
      check('library save creates unique opaque IDs (p_<8hex>), never overwrites, dedupes tags, and leaves no .tmp files',
        s1.ok && s2.ok && ID_RE.test(s1.id) && ID_RE.test(s2.id) && s1.id !== s2.id
        && JSON.stringify(s1.tags) === '["Blues","Live"]'
        && s1.folder === 'Live Set' && s2.name === 'Blues Club Bright'
        && fs.readdirSync(path.join(libRoot, 'presets')).filter((f) => f.includes('.tmp')).length === 0,
        { s1, s2 });

      // Sidecar metadata stays strictly in index.json, never inside .nano-preset.json (Decision #5)
      const indexJson = JSON.parse(fs.readFileSync(path.join(libRoot, 'index.json'), 'utf8'));
      const savedFileRaw = JSON.parse(fs.readFileSync(path.join(libRoot, indexJson.entries[s1.id].file), 'utf8'));
      check('tags/folder/favorite/notes live in index.json sidecar only (not inside .nano-preset.json)',
        indexJson.schemaVersion === 1
        && indexJson.entries[s1.id].favorite === true
        && indexJson.entries[s1.id].folder === 'Live Set'
        && indexJson.entries[s1.id].notes === 'Bridge pickup, roll tone back slightly'
        && !('tags' in savedFileRaw) && !('folder' in savedFileRaw) && !('favorite' in savedFileRaw) && !('notes' in savedFileRaw)
        && savedFileRaw.formatVersion === '1.0-draft.1');

      // Save strips cab.wav and rejects capture payloads / serials / oversized / invalid
      const cloudPreset = JSON.parse(fs.readFileSync(path.join(formatDir, 'examples', 'cloud-references.nano-preset.json'), 'utf8'));
      const sCloud = await lib.save({ preset: cloudPreset, tags: ['Cloud'] });
      const gotCloud = await lib.get({ library_id: sCloud.id });
      const rejCap = await lib.save({ preset: withCaptureBlob });
      const rejWeights = await lib.save({ preset: withWeights });
      const rejSerial = await lib.save({ preset: withSerial });
      const rejBad = await lib.save({ preset: { format: 'nano-preset', formatVersion: '1.0-draft.1', preset: { name: 'Bad' } } });
      const bigPreset = structuredClone(baseDoc);
      bigPreset.meta = { description: 'x'.repeat(260 * 1024) };
      const rejHuge = await lib.save({ preset: bigPreset });
      check('library save strips cab.wav and rejects capture blobs, raw weights, serial numbers, invalid schemas, and >256KB files',
        sCloud.ok && !('wav' in gotCloud.preset.preset.cab) && sCloud.warnings.some((w) => /Stripped cab\.wav/i.test(w))
        && !rejCap.ok && !rejWeights.ok && !rejSerial.ok && !rejBad.ok && !rejHuge.ok && /256 KB/.test(rejHuge.error),
        { sCloud, rejCap: rejCap.error, rejWeights: rejWeights.error, rejSerial: rejSerial.error, rejHuge: rejHuge.error });

      // Offline get (with and without raw), list (sort & pagination), search (text, tag, folder, capture, cab, effect, source, favorite)
      const gRaw = await lib.get({ library_id: s1.id, include_raw: true });
      const gNoRaw = await lib.get({ library_id: s1.id, include_raw: false });
      const lName = await lib.list({ sort: 'name', limit: 2, offset: 0 });
      const qTag = await lib.search({ tag: 'live' });
      const qFolder = await lib.search({ folder: 'studio' });
      const qFav = await lib.search({ favorite: true });
      const qFx = await lib.search({ effect: 'green 808' });
      const qSrc = await lib.search({ source: 'cloud' });
      const qText = await lib.search({ query: 'bridge pickup' });
      const gBadId = await lib.get({ library_id: '../evil' });
      check('offline list, get (raw & no-raw), and search (query/tag/folder/effect/source/favorite) work cleanly and reject bad IDs',
        gRaw.ok && gRaw.preset.preset.amp.gain.raw === 178
        && gNoRaw.ok && !('raw' in gNoRaw.preset.preset.amp.gain)
        && lName.ok && lName.total === 3 && lName.presets.length === 2 && lName.presets[0].name === 'Blues Club'
        && qTag.ok && qTag.total === 1 && qTag.presets[0].id === s1.id
        && qFolder.ok && qFolder.total === 1 && qFolder.presets[0].id === s2.id
        && qFav.ok && qFav.total === 1 && qFav.presets[0].id === s1.id
        && qFx.ok && qFx.total === 3
        && qSrc.ok && qSrc.total === 1 && qSrc.presets[0].id === sCloud.id
        && qText.ok && qText.total === 1 && qText.presets[0].id === s1.id
        && !gBadId.ok && /library_id/i.test(gBadId.error),
        { lTotal: lName.total, qTag: qTag.total, qFolder: qFolder.total, qFav: qFav.total, qSrc: qSrc.total, qText: qText.total });

      // Resilience: corrupted index.json preserves original as index.json.corrupt-* before rebuilding from presets/
      const corruptPayload = '{ corrupted json payload';
      fs.writeFileSync(path.join(libRoot, 'index.json'), corruptPayload);
      const rebuilt = await lib.list();
      const corruptBackups = fs.readdirSync(libRoot).filter((f) => f.startsWith('index.json.corrupt-'));
      check('corrupted index.json is preserved as index.json.corrupt-* before rebuilding from presets/',
        rebuilt.ok && rebuilt.total === 3 && rebuilt.presets.some((p) => p.id === s1.id)
        && corruptBackups.length === 1
        && fs.readFileSync(path.join(libRoot, corruptBackups[0]), 'utf8') === corruptPayload,
        { rebuilt: rebuilt.total, corruptBackups });

      // Finding 1: refuse newer schemaVersion > 1 without modifying index.json, refuse unreadable/oversized index.json, and enforce 16 MiB write cap
      {
        const newerRoot = path.join(tmpLib, 'newer-schema-lib');
        fs.mkdirSync(path.join(newerRoot, 'presets'), { recursive: true });
        const newerContent = JSON.stringify({ schemaVersion: 2, updatedAt: '2027-01-01T00:00:00Z', folders: [], entries: {} }) + '\n';
        fs.writeFileSync(path.join(newerRoot, 'index.json'), newerContent);
        const newerLib = createPresetLibrary({ dir: newerRoot, formatDir });
        const newerList = await newerLib.list();
        const newerSave = await newerLib.save({ preset: baseDoc });
        check('Finding 1: refuses newer index.json schemaVersion > 1 without modifying index.json',
          !newerList.ok && /schemaVersion|newer/i.test(newerList.error || '')
          && !newerSave.ok && /schemaVersion|newer/i.test(newerSave.error || '')
          && fs.readFileSync(path.join(newerRoot, 'index.json'), 'utf8') === newerContent,
          { newerList, newerSave });

        const bigIdxRoot = path.join(tmpLib, 'oversized-index-lib');
        fs.mkdirSync(path.join(bigIdxRoot, 'presets'), { recursive: true });
        fs.writeFileSync(path.join(bigIdxRoot, 'index.json'), Buffer.alloc(16 * 1024 * 1024 + 16, 0x20));
        const bigIdxLib = createPresetLibrary({ dir: bigIdxRoot, formatDir });
        const bigIdxRes = await bigIdxLib.list();
        check('Finding 1: refuses oversized (>16 MiB) index.json without modifying it',
          !bigIdxRes.ok && /16 MiB|exceeds|limit/i.test(bigIdxRes.error || '')
          && fs.statSync(path.join(bigIdxRoot, 'index.json')).size === 16 * 1024 * 1024 + 16,
          bigIdxRes);

        const capWriteRoot = path.join(tmpLib, 'cap-write-lib');
        const capWriteLib = createPresetLibrary({ dir: capWriteRoot, formatDir, maxIndexBytes: 200 });
        const capWriteRes = await capWriteLib.save({ preset: baseDoc, notes: 'a'.repeat(300) });
        check('Finding 1: enforces index byte cap before writing index.json and rolls back preset file',
          !capWriteRes.ok && /limit|exceed/i.test(capWriteRes.error || '')
          && (!fs.existsSync(path.join(capWriteRoot, 'presets')) || fs.readdirSync(path.join(capWriteRoot, 'presets')).length === 0),
          capWriteRes);
      }

      // Finding 2: unreadable preset file during scan fails safely without dropping metadata from index.json
      if (process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0) {
        const unreadableRoot = path.join(tmpLib, 'unreadable-scan-lib');
        const uLib = createPresetLibrary({ dir: unreadableRoot, formatDir });
        const uSaved = await uLib.save({ preset: baseDoc, tags: ['KeepMe'], notes: 'Important' });
        const uIdxBefore = fs.readFileSync(path.join(unreadableRoot, 'index.json'), 'utf8');
        const uEntryFile = JSON.parse(uIdxBefore).entries[uSaved.id].file;
        const uFull = path.join(unreadableRoot, uEntryFile);
        // Bump mtime slightly and make file unreadable (0o000) so sync must read it and hits EACCES
        const now = new Date(Date.now() + 2000);
        fs.utimesSync(uFull, now, now);
        fs.chmodSync(uFull, 0o000);
        const uRes = await uLib.list();
        fs.chmodSync(uFull, 0o644);
        check('Finding 2: unreadable preset file fails safely without rewriting index.json or dropping metadata',
          !uRes.ok && fs.readFileSync(path.join(unreadableRoot, 'index.json'), 'utf8') === uIdxBefore,
          uRes);
      }

      // Finding 3: two-pass exact-match priority — alphabetically earlier duplicate never steals original ID/notes
      {
        const dupRoot = path.join(tmpLib, 'dup-priority-lib');
        const dupLib = createPresetLibrary({ dir: dupRoot, formatDir });
        const orig = await dupLib.save({ preset: baseDoc, name: 'Zebra Original', tags: ['OrigTag'], notes: 'Keep on original' });
        const idxBefore = JSON.parse(fs.readFileSync(path.join(dupRoot, 'index.json'), 'utf8'));
        const origFile = path.join(dupRoot, idxBefore.entries[orig.id].file);
        // Drop an identical copy whose filename sorts BEFORE zebra-original-... AND bump orig mtime so both are hashed
        const earlyCopy = path.join(dupRoot, 'presets', 'aaa-copy-deadbeef.nano-preset.json');
        fs.copyFileSync(origFile, earlyCopy);
        const future = new Date(Date.now() + 2000);
        fs.utimesSync(origFile, future, future);
        const afterDup = await dupLib.list();
        const gotOrig = await dupLib.get({ library_id: orig.id });
        const idxAfter = JSON.parse(fs.readFileSync(path.join(dupRoot, 'index.json'), 'utf8'));
        check('Finding 3: alphabetically earlier duplicate never steals original ID, tags, or notes',
          afterDup.ok && afterDup.total === 2
          && gotOrig.ok && gotOrig.notes === 'Keep on original' && gotOrig.tags.includes('OrigTag')
          && idxAfter.entries[orig.id].file === idxBefore.entries[orig.id].file
          && idxAfter.entries['p_deadbeef'] && idxAfter.entries['p_deadbeef'].notes === '',
          { origId: orig.id, origFileAfter: idxAfter.entries[orig.id] && idxAfter.entries[orig.id].file, copyEntry: idxAfter.entries['p_deadbeef'] });
      }

      // Finding 4: shared cross-process .index.lock uses persistent file + real OS flock(LOCK_EX) (aligned with Mac LibraryStore.swift)
      if (process.platform !== 'win32') {
        const { spawn } = require('child_process');
        const lockRoot = path.join(tmpLib, 'lock-lib');
        const lockLib = createPresetLibrary({ dir: lockRoot, formatDir, lockTimeoutMs: 350 });
        await lockLib.list();
        const lockFile = path.join(lockRoot, '.index.lock');
        const lockExistsAfterList = fs.existsSync(lockFile);
        const lockInoBefore = lockExistsAfterList ? fs.statSync(lockFile).ino : -1;

        // Hold a real kernel fcntl.flock(LOCK_EX) from an independent Python process (exact lock Mac LibraryStore.swift uses!)
        const holdPy = 'import fcntl, os, sys; fd = os.open(sys.argv[1], os.O_RDWR | os.O_CREAT, 0o600); fcntl.flock(fd, fcntl.LOCK_EX); sys.stdout.write("HELD\\n"); sys.stdout.flush(); sys.stdin.read()';
        const holder = spawn('python3', ['-c', holdPy, lockFile], { stdio: ['pipe', 'pipe', 'pipe'] });
        const holderClosed = new Promise((r) => holder.on('close', r));
        await new Promise((resolve, reject) => {
          let buf = '';
          holder.stdout.on('data', (d) => { buf += d.toString(); if (buf.includes('HELD')) resolve(); });
          holder.on('error', reject);
          holder.on('exit', (code) => reject(new Error('holder exited early: ' + code)));
        });
        const lockInoHeld = fs.statSync(lockFile).ino;
        const blockedRes = await lockLib.save({ preset: baseDoc, name: 'Blocked By Flock' });
        const lockInoAfterTimeout = fs.existsSync(lockFile) ? fs.statSync(lockFile).ino : -1;

        // Start a save that waits for holder to release flock after 100ms
        const waitingLib = createPresetLibrary({ dir: lockRoot, formatDir, lockTimeoutMs: 2000 });
        const pendingSave = waitingLib.save({ preset: baseDoc, name: 'After Flock Freed' });
        setTimeout(() => { holder.stdin.end(); }, 100);
        const unblockedRes = await pendingSave;
        await holderClosed;
        const lockInoAfterRelease = fs.existsSync(lockFile) ? fs.statSync(lockFile).ino : -1;

        check('Round-3 Finding 1: persistent .index.lock waits on real kernel fcntl.flock(LOCK_EX) and NEVER unlinks .index.lock',
          lockExistsAfterList && lockInoBefore === lockInoHeld
          && !blockedRes.ok && /lock/i.test(blockedRes.error || '')
          && lockInoAfterTimeout === lockInoHeld
          && unblockedRes.ok
          && lockInoAfterRelease === lockInoHeld,
          { lockExistsAfterList, lockInoBefore, lockInoHeld, lockInoAfterTimeout, lockInoAfterRelease, blockedRes, unblockedRes });
      }

      // Round-3 Finding 2: two-pass (file, sha256) matching on swap + multi-entry fallback queue when two identical files are renamed
      {
        const swapRoot = path.join(tmpLib, 'swap-lib');
        const swapLib = createPresetLibrary({ dir: swapRoot, formatDir });
        const docA = structuredClone(baseDoc); docA.preset.name = 'Sound Alpha'; docA.preset.amp.gain = { value: 2.0, raw: 51 };
        const docB = structuredClone(baseDoc); docB.preset.name = 'Sound Beta'; docB.preset.amp.gain = { value: 8.0, raw: 204 };
        const sa = await swapLib.save({ preset: docA, notes: 'Notes for Alpha', tags: ['AlphaTag'] });
        const sb = await swapLib.save({ preset: docB, notes: 'Notes for Beta', tags: ['BetaTag'] });
        const idxSwapBefore = JSON.parse(fs.readFileSync(path.join(swapRoot, 'index.json'), 'utf8'));
        const fileA = path.join(swapRoot, idxSwapBefore.entries[sa.id].file);
        const fileB = path.join(swapRoot, idxSwapBefore.entries[sb.id].file);
        const bytesA = fs.readFileSync(fileA);
        const bytesB = fs.readFileSync(fileB);
        // Swap contents of fileA and fileB keeping same filenames (and same mtime!)
        const statA = fs.statSync(fileA), statB = fs.statSync(fileB);
        fs.writeFileSync(fileA, bytesB); fs.utimesSync(fileA, statA.atime, statA.mtime);
        fs.writeFileSync(fileB, bytesA); fs.utimesSync(fileB, statB.atime, statB.mtime);
        const gotA = await swapLib.get({ library_id: sa.id });
        const gotB = await swapLib.get({ library_id: sb.id });
        check('Round-3 Finding 2a: swapping two preset files preserves each sound’s ID and notes (exact file+sha256 pass 1)',
          gotA.ok && gotA.name === 'Sound Alpha' && gotA.notes === 'Notes for Alpha' && gotA.preset.preset.amp.gain.raw === 51
          && gotB.ok && gotB.name === 'Sound Beta' && gotB.notes === 'Notes for Beta' && gotB.preset.preset.amp.gain.raw === 204,
          { gotA: gotA.ok ? { name: gotA.name, notes: gotA.notes, gain: gotA.preset.preset.amp.gain.raw } : gotA.error, gotB: gotB.ok ? { name: gotB.name, notes: gotB.notes, gain: gotB.preset.preset.amp.gain.raw } : gotB.error });

        // Two identical files both renamed -> BOTH sets of notes preserved via multi-entry fallback queue!
        const dupRenRoot = path.join(tmpLib, 'dup-rename-lib');
        const dupRenLib = createPresetLibrary({ dir: dupRenRoot, formatDir });
        const d1 = await dupRenLib.save({ preset: docA, notes: 'First twin notes', tags: ['Twin1'] });
        const d2 = await dupRenLib.save({ preset: docA, notes: 'Second twin notes', tags: ['Twin2'] });
        const idxTwin = JSON.parse(fs.readFileSync(path.join(dupRenRoot, 'index.json'), 'utf8'));
        fs.renameSync(path.join(dupRenRoot, idxTwin.entries[d1.id].file), path.join(dupRenRoot, 'presets', 'renamed-one-1111aaaa.nano-preset.json'));
        fs.renameSync(path.join(dupRenRoot, idxTwin.entries[d2.id].file), path.join(dupRenRoot, 'presets', 'renamed-two-2222bbbb.nano-preset.json'));
        const g1 = await dupRenLib.get({ library_id: d1.id });
        const g2 = await dupRenLib.get({ library_id: d2.id });
        const notesSet = new Set([g1.ok && g1.notes, g2.ok && g2.notes]);
        check('Round-3 Finding 2b: renaming two identical presets preserves BOTH IDs and BOTH sets of notes via fallback queue',
          g1.ok && g2.ok && notesSet.has('First twin notes') && notesSet.has('Second twin notes'),
          { g1: g1.ok ? g1.notes : g1.error, g2: g2.ok ? g2.notes : g2.error });
      }

      // Round-3 Finding 3: invalid UTF-8 inside index.json AND malformed v1 index entry preserve index.json.corrupt-* before rebuilding
      {
        const utf8Root = path.join(tmpLib, 'bad-utf8-index-lib');
        const utf8Lib = createPresetLibrary({ dir: utf8Root, formatDir });
        await utf8Lib.save({ preset: baseDoc });
        const badUtf8Buf = Buffer.concat([Buffer.from('{"schemaVersion":1,"updatedAt":"2026-12-21T00:00:00Z","folders":[],"entries":{"bad":"'), Buffer.from([0xff, 0xfe]), Buffer.from('"}}\n')]);
        fs.writeFileSync(path.join(utf8Root, 'index.json'), badUtf8Buf);
        const rUtf8 = await utf8Lib.list();
        const utf8Backups = fs.readdirSync(utf8Root).filter((f) => f.startsWith('index.json.corrupt-'));

        const badShapeRoot = path.join(tmpLib, 'bad-shape-v1-lib');
        const badShapeLib = createPresetLibrary({ dir: badShapeRoot, formatDir });
        await badShapeLib.save({ preset: baseDoc });
        const badShapeText = JSON.stringify({ schemaVersion: 1, updatedAt: '2026-12-21T00:00:00Z', folders: [], entries: { not_valid_id: { file: '../escape.json' } } }) + '\n';
        fs.writeFileSync(path.join(badShapeRoot, 'index.json'), badShapeText);
        const rShape = await badShapeLib.list();
        const shapeBackups = fs.readdirSync(badShapeRoot).filter((f) => f.startsWith('index.json.corrupt-'));

        check('Round-3 Finding 3: invalid UTF-8 and malformed v1 index.json entries both preserve index.json.corrupt-* before rebuilding',
          rUtf8.ok && utf8Backups.length === 1 && Buffer.compare(fs.readFileSync(path.join(utf8Root, utf8Backups[0])), badUtf8Buf) === 0
          && rShape.ok && shapeBackups.length === 1 && fs.readFileSync(path.join(badShapeRoot, shapeBackups[0]), 'utf8') === badShapeText,
          { utf8Backups, shapeBackups, rUtf8: rUtf8.ok, rShape: rShape.ok });
      }

      // Round-3 Finding 4: get() re-verifies sha256 + forbidden/private fields even on same-mtime replacement on disk
      {
        const tampRoot = path.join(tmpLib, 'tamper-get-lib');
        const tampLib = createPresetLibrary({ dir: tampRoot, formatDir });
        const savedClean = await tampLib.save({ preset: baseDoc, name: 'Clean Before Tamper' });
        const idxTamp = JSON.parse(fs.readFileSync(path.join(tampRoot, 'index.json'), 'utf8'));
        const presetPath = path.join(tampRoot, idxTamp.entries[savedClean.id].file);
        const stOrig = fs.statSync(presetPath);
        const tamperedDoc = JSON.parse(fs.readFileSync(presetPath, 'utf8'));
        tamperedDoc.origin.serial_number = 'NP00AM279';
        fs.writeFileSync(presetPath, JSON.stringify(tamperedDoc, null, 2) + '\n');
        // Force index.json mtimeMs to match the tampered file's exact stat mtimeMs (simulating same-mtime replacement!)
        idxTamp.entries[savedClean.id].mtimeMs = fs.statSync(presetPath).mtimeMs;
        fs.writeFileSync(path.join(tampRoot, 'index.json'), JSON.stringify(idxTamp, null, 2) + '\n');
        const getTampered = await tampLib.get({ library_id: savedClean.id });
        check('Round-3 Finding 4: get() rejects same-mtime tampered preset containing serial_number / forbidden extra fields',
          !getTampered.ok,
          getTampered);
      }

      // Round-3 Finding 5 + Round-4 Finding 3: fsync error fails closed (unlinks temp, never publishes) and no-link FS fails closed without replacing destination created in the gap
      {
        const noLinkDir = path.join(tmpLib, 'no-link-fallback');
        fs.mkdirSync(noLinkDir, { recursive: true });
        const dest = path.join(noLinkDir, 'pub.nano-preset.json');
        const fsyncDest = path.join(noLinkDir, 'fsync-fail.nano-preset.json');
        const gapDest = path.join(noLinkDir, 'gap-race.nano-preset.json');

        // 1. fsync failure must fail closed, unlink temp, and never publish fsyncDest
        const origOpen = fs.promises.open;
        let resFsyncFail;
        fs.promises.open = async (p, flags, mode) => {
          const fh = await origOpen.call(fs.promises, p, flags, mode);
          if (p.includes('.fsync-fail.nano-preset.json.tmp-')) {
            fh.sync = async () => { const e = new Error('simulated EIO on fsync'); e.code = 'EIO'; throw e; };
          }
          return fh;
        };
        try {
          resFsyncFail = await writeAtomicFile(fsyncDest, Buffer.from('{"fsync":false}\n'), { noOverwrite: true });
        } finally {
          fs.promises.open = origOpen;
        }

        // 2. Destination created in the gap before link() is refused via EEXIST (original bytes untouched!)
        const origLink = fs.promises.link;
        let resGapRace, resNoLink;
        fs.promises.link = async (tmpP, targetP) => {
          if (targetP === gapDest) {
            fs.writeFileSync(gapDest, '{"created":"in-gap"}\n');
            return origLink.call(fs.promises, tmpP, targetP);
          }
          if (targetP === dest) {
            fs.writeFileSync(dest, '{"created":"in-no-link-gap"}\n');
            const e = new Error('not supported'); e.code = 'ENOTSUP'; throw e;
          }
          return origLink.call(fs.promises, tmpP, targetP);
        };
        try {
          resGapRace = await writeAtomicFile(gapDest, Buffer.from('{"overwrite":"gap"}\n'), { noOverwrite: true });
          resNoLink = await writeAtomicFile(dest, Buffer.from('{"overwrite":"nolink"}\n'), { noOverwrite: true });
        } finally {
          fs.promises.link = origLink;
        }
        check('Round-4 Finding 3: fsync failure fails closed, gap-created destination is refused, and no-link FS fails closed without replacing destination',
          !resFsyncFail.ok && !fs.existsSync(fsyncDest)
          && !resGapRace.ok && resGapRace.exists === true && fs.readFileSync(gapDest, 'utf8') === '{"created":"in-gap"}\n'
          && !resNoLink.ok && fs.readFileSync(dest, 'utf8') === '{"created":"in-no-link-gap"}\n'
          && fs.readdirSync(noLinkDir).filter((f) => f.includes('.tmp-')).length === 0,
          { resFsyncFail, resGapRace, resNoLink, fsyncExists: fs.existsSync(fsyncDest) });
      }

      // Round-4 Finding 1: Mac index.json v1 shape parity (accepts notes:null preserving tags & favorites; rejects missing timestamps / empty summary)
      {
        const macRoot = path.join(tmpLib, 'mac-index-parity-lib');
        const macLib = createPresetLibrary({ dir: macRoot, formatDir });
        const macSaved = await macLib.save({ preset: baseDoc, tags: ['MacTag', 'Live'], folder: 'Mac Folder', favorite: true, notes: '' });
        const macIdxPath = path.join(macRoot, 'index.json');
        const macIdx = JSON.parse(fs.readFileSync(macIdxPath, 'utf8'));
        // Simulate Mac LibraryStore.swift writing notes: null
        macIdx.entries[macSaved.id].notes = null;
        fs.writeFileSync(macIdxPath, JSON.stringify(macIdx, null, 2) + '\n');
        const macGot = await macLib.get({ library_id: macSaved.id });
        const macCorrupts = fs.readdirSync(macRoot).filter((f) => f.startsWith('index.json.corrupt-'));

        // Missing required timestamps (addedAt/updatedAt) or empty summary:{} must be treated as malformed v1 & backed up before rebuild!
        const missingTsRoot = path.join(tmpLib, 'missing-ts-index-lib');
        const missingTsLib = createPresetLibrary({ dir: missingTsRoot, formatDir });
        const tsSaved = await missingTsLib.save({ preset: baseDoc });
        const tsIdxPath = path.join(missingTsRoot, 'index.json');
        const tsIdx = JSON.parse(fs.readFileSync(tsIdxPath, 'utf8'));
        delete tsIdx.entries[tsSaved.id].addedAt;
        tsIdx.entries[tsSaved.id].summary = {};
        const brokenTsText = JSON.stringify(tsIdx, null, 2) + '\n';
        fs.writeFileSync(tsIdxPath, brokenTsText);
        const tsList = await missingTsLib.list();
        const tsBackups = fs.readdirSync(missingTsRoot).filter((f) => f.startsWith('index.json.corrupt-'));
        const rebuiltTsIdx = JSON.parse(fs.readFileSync(tsIdxPath, 'utf8'));
        const rebuiltEntry = rebuiltTsIdx.entries[tsSaved.id];

        check('Round-4 Finding 1: Mac notes:null preserves tags & favorites with 0 corrupt backups; missing timestamps / empty summary trigger corrupt backup + full rebuild',
          macGot.ok && macGot.favorite === true && JSON.stringify(macGot.tags) === '["MacTag","Live"]' && macGot.folder === 'Mac Folder' && macGot.notes === '' && macCorrupts.length === 0
          && tsList.ok && tsBackups.length === 1 && fs.readFileSync(path.join(missingTsRoot, tsBackups[0]), 'utf8') === brokenTsText
          && rebuiltEntry && typeof rebuiltEntry.addedAt === 'string' && typeof rebuiltEntry.updatedAt === 'string'
          && rebuiltEntry.summary && typeof rebuiltEntry.summary.formatVersion === 'string' && Array.isArray(rebuiltEntry.summary.effects),
          { macGot: macGot.ok ? { fav: macGot.favorite, tags: macGot.tags, notes: macGot.notes } : macGot.error, macCorrupts, tsBackups });
      }

      // Round-4 Finding 2: Windows PowerShell lock uses env-bound parameters (never raw -Command args) and handles CRLF output
      {
        const { EventEmitter } = require('events');
        const winPath = "C:\\Users\\Alice O'Neil\\Documents\\Nano Cortex Library\\.index.lock";
        const winSpec = typeof buildLockCommandSpec === 'function' ? buildLockCommandSpec('win32', winPath, 1234) : null;
        const crlfOk = typeof isLockReadyOutput === 'function'
          && isLockReadyOutput('LOCKED\r\n')
          && isLockReadyOutput('LOCKED\n')
          && !isLockReadyOutput('LOCKED')
          && !isLockReadyOutput('UNLOCKED\r\n');
        let spawnedCrlfOk = false;
        if (typeof spawnFlockHolder === 'function') {
          const fakeSpawn = (_cmd, _args, _opts) => {
            const child = new EventEmitter();
            child.stdout = new EventEmitter();
            child.stderr = new EventEmitter();
            child.stdin = { end() { child.emit('close', 0); } };
            child.kill = () => { child.emit('close', 0); };
            setTimeout(() => child.stdout.emit('data', Buffer.from('LOCKED\r\n', 'utf8')), 10);
            return child;
          };
          const h = await spawnFlockHolder(winPath, 500, { platform: 'win32', spawnFn: fakeSpawn });
          spawnedCrlfOk = Boolean(h && h.ok);
          if (h && h.child) h.child.stdin.end();
        }
        check('Round-4 Finding 2: Windows PowerShell lock binds path/timeout via env vars (no raw -Command args) and parses CRLF LOCKED\\r\\n',
          winSpec && winSpec.length === 1
          && winSpec[0].cmd === 'powershell.exe'
          && winSpec[0].args.length === 4 && winSpec[0].args[2] === '-Command'
          && !winSpec[0].args.includes(winPath)
          && winSpec[0].env && winSpec[0].env.NANO_LOCK_PATH === winPath && winSpec[0].env.NANO_LOCK_TIMEOUT_MS === '1234'
          && crlfOk && spawnedCrlfOk,
          { winSpec, crlfOk, spawnedCrlfOk });
      }

      // Finding 5: reject underscore/hyphen forbidden extra fields (serial_number, capture_data, inline tags, unknown fields)
      {
        const withSerialUnderscore = structuredClone(baseDoc);
        withSerialUnderscore.origin.serial_number = 'NP00AM279';
        const withCaptureData = structuredClone(baseDoc);
        withCaptureData.preset.capture.capture_data = 'base64blob';
        const withInlineTags = structuredClone(baseDoc);
        withInlineTags.tags = ['should-not-be-in-preset-json'];
        const withExtraUnknown = structuredClone(baseDoc);
        withExtraUnknown.preset.extra_field = 'unexpected';
        const r1 = await lib.save({ preset: withSerialUnderscore });
        const r2 = await lib.save({ preset: withCaptureData });
        const r3 = await lib.save({ preset: withInlineTags });
        const r4 = await lib.save({ preset: withExtraUnknown });
        check('Finding 5: library save rejects serial_number, capture_data, inline tags, and arbitrary extra fields',
          !r1.ok && !r2.ok && !r3.ok && !r4.ok,
          { r1: r1.error, r2: r2.error, r3: r3.error, r4: r4.error });
      }

      // Finding 6: kernel-atomic no-replace preset publication never clobbers an existing file
      {
        const existingPath = path.join(tmpLib, 'no-replace.nano-preset.json');
        fs.writeFileSync(existingPath, '{"keep":"original"}\n');
        const noRepRes = await writeAtomicFile(existingPath, Buffer.from('{"overwrite":"bad"}\n'), { noOverwrite: true });
        check('Finding 6: writeAtomicFile(noOverwrite:true) refuses to replace existing file and preserves original bytes',
          !noRepRes.ok && noRepRes.exists === true
          && fs.readFileSync(existingPath, 'utf8') === '{"keep":"original"}\n'
          && fs.readdirSync(tmpLib).filter((f) => f.startsWith('.no-replace.nano-preset.json.tmp-')).length === 0,
          noRepRes);
      }

      // Finding 7: strict untrimmed ^p_[0-9a-f]{8}$ ID validation (no whitespace, no trailing newline, no uppercase)
      {
        const badIds = [s1.id + '\n', ' ' + s1.id, s1.id + ' ', s1.id.toUpperCase(), 'p_1234567', 'p_123456789', 'p_zzzzzzzz'];
        const results = await Promise.all(badIds.map((id) => lib.get({ library_id: id })));
        check('Finding 7: library get rejects untrimmed, trailing-newline, uppercase, or wrong-length library_id values',
          results.every((r) => !r.ok && /library_id/i.test(r.error || '')),
          results.map((r, i) => [badIds[i], r.ok, r.error]));
      }

      // Finding 9 & 10: honest applied status (total write failure / absent read-back) and undecodable / unread active FX
      {
        const stUndecodable = sampleState();
        stUndecodable.blocks.pre2 = { model: 'None', unknownId: 'ZZZ-NOT-HEX', on: true, params: [] };
        const resUndec = IO.serializePreset({
          formatVersion: F.VERSION, state: stUndecodable, presetNumber: 2, presetName: 'Undecodable FX',
          activeCaptureSlot: 1, activeIRSlot: 1, selectedIRIsFactory: true, cabToneKnown: () => true,
          gateRaw: 128, gatePercent: 20, isDemo: false, effects, checker,
        });
        const stActiveUnread = sampleState();
        stActiveUnread.blocks.post2 = makeBlock('Analog Delay', true, {}, { paramsLoaded: false });
        const resActiveUnread = IO.serializePreset({
          formatVersion: F.VERSION, state: stActiveUnread, presetNumber: 2, presetName: 'Active Unread FX',
          activeCaptureSlot: 1, activeIRSlot: 1, selectedIRIsFactory: true, cabToneKnown: () => true,
          gateRaw: 128, gatePercent: 20, isDemo: false, effects, checker,
        });
        const resActivePartial = IO.serializePreset({
          formatVersion: F.VERSION, state: stActiveUnread, presetNumber: 2, presetName: 'Active Unread Partial',
          activeCaptureSlot: 1, activeIRSlot: 1, selectedIRIsFactory: true, cabToneKnown: () => true,
          gateRaw: 128, gatePercent: 20, isDemo: false, allowPartial: true, effects, checker,
        });
        check('Finding 10: undecodable effect id refuses lossy export; active unread FX refuses by default and never mislabels as switched off when allowPartial:true',
          !resUndec.ok && /undecodable/i.test(resUndec.error || '')
          && !resActiveUnread.ok && /active|switched on/i.test(resActiveUnread.error || '')
          && resActivePartial.ok && resActivePartial.data.preset.effects.post2.on === true && resActivePartial.data.preset.effects.post2.unread === true
          && resActivePartial.notices.some((n) => /active/i.test(n) && !/switched off/i.test(n)),
          { resUndec, resActiveUnread, resActivePartial: resActivePartial.ok ? resActivePartial.notices : resActivePartial.error });

        // Finding 9: total write failure -> ok:false; absent read-back -> readBackOk:false, verified:false
        const pedalStub = {
          captureSlots: new Map([[1, 'Silver Jubilee Ch1']]), cabSlots: new Map([[1, '412 V30']]),
          libraryFactory: [{ name: 'Silver Jubilee Ch1', hash: 'a'.repeat(64) }], libraryUser: [],
          irFactory: [{ name: '412 V30' }], irUser: [],
          currentCapture: { name: 'Silver Jubilee Ch1', id: 'a'.repeat(64) }, activeCaptureSlot: 1,
          currentCab: { slot: 1, name: '412 V30', mic: 'Ribbon 160', position: 4 },
          currentEffects: Object.fromEntries(IO.SLOTS.map((s) => [s, { model: 'None', on: false }])),
          micsByCab: {}, tempoLocked: false, tempoRange: { min: 40, max: 240, decimals: true },
        };
        const p9 = IO.planImport({ preset: exp.data.preset, pedal: pedalStub, effects });
        let markedUnsavedFail = false;
        const failAllEnv = {
          isLocked: () => '', setFileBusy: () => {},
          setGate: async () => false, setAmp: async () => false,
          setCaptureSlot: async () => false, setCaptureVolume: async () => false,
          setCabSlot: async () => false, confirmCabSlot: async () => false, setCabMic: async () => false, setCabTone: async () => false,
          getBlockOn: () => false, setBlockOn: async () => false, clearBlock: async () => false, setBlockModel: async () => false, setBlockParam: async () => false,
          markBlockParamsKnown: () => {}, setTempo: async () => false, setExpression: async () => false,
          readBack: async () => ({ ok: false, actual: null }),
          markUnsaved: () => { markedUnsavedFail = true; },
        };
        const rTotalFail = await IO.applyImportPlan({ plan: p9, options: { applyExpression: false }, env: failAllEnv });
        const totalFailMarked = markedUnsavedFail;
        const noReadBackEnv = {
          ...failAllEnv,
          setGate: async () => true, setAmp: async () => true, setCaptureSlot: async () => true, setCaptureVolume: async () => true,
          setCabSlot: async () => true, setCabTone: async () => true, setBlockOn: async () => true, clearBlock: async () => true,
          setBlockModel: async () => true, setBlockParam: async () => true, setTempo: async () => true,
          readBack: async () => ({ ok: false, actual: null }),
          markUnsaved: () => {},
        };
        const rNoRb = await IO.applyImportPlan({ plan: p9, options: { applyExpression: false }, env: noReadBackEnv });
        check('Finding 9: total write failure returns ok:false (never marks unsaved); absent read-back reports readBackOk:false and verified:false',
          !rTotalFail.ok && !totalFailMarked && rTotalFail.failed.length > 0 && rTotalFail.applied.length === 0
          && rNoRb.readBackOk === false && rNoRb.verified === false,
          { rTotalFail: { ok: rTotalFail.ok, applied: rTotalFail.applied.length, failed: rTotalFail.failed.length, totalFailMarked }, rNoRb: { ok: rNoRb.ok, readBackOk: rNoRb.readBackOk, verified: rNoRb.verified } });
      }

      // Security: symlink, dot-segment, and FIFO rejection
      const dotLib = createPresetLibrary({ dir: tmpLib + path.sep + '..' + path.sep + 'escape', formatDir });
      const dotRes = await dotLib.list();
      const symTarget = path.join(tmpLib, 'real-dir'); fs.mkdirSync(symTarget);
      const symRoot = path.join(tmpLib, 'sym-lib'); fs.symlinkSync(symTarget, symRoot);
      const symLib = createPresetLibrary({ dir: symRoot, formatDir });
      const symRes = await symLib.list();

      // Symlink preset file and POSIX FIFO inside presets/ are ignored by sync and refused if targeted
      const outside = path.join(tmpLib, 'outside.nano-preset.json');
      fs.writeFileSync(outside, exp.json);
      fs.symlinkSync(outside, path.join(libRoot, 'presets', 'sneaky-deadbeef.nano-preset.json'));
      let fifoSkipped = true;
      if (process.platform !== 'win32') {
        const fifoPreset = path.join(libRoot, 'presets', 'pipe-cafebabe.nano-preset.json');
        execFileSync('mkfifo', [fifoPreset]);
      }
      const afterSneaky = await lib.list();
      fifoSkipped = afterSneaky.ok && !afterSneaky.presets.some((p) => p.id === 'p_deadbeef' || p.id === 'p_cafebabe');
      check('library refuses dot-segment roots, symlink roots, and ignores symlink & FIFO entries in presets/',
        !dotRes.ok && !symRes.ok && /symbolic link/i.test(symRes.error) && fifoSkipped,
        { dot: dotRes.error, sym: symRes.error, count: afterSneaky.total });
    } finally {
      fs.rmSync(tmpLib, { recursive: true, force: true });
    }
  }

  // ------------------------------------------------------------------ the pedal's own effect floats
  {
    const rawState = sampleState();
    rawState.blocks.post2 = makeBlock('Analog Delay', true);
    const sync = rawState.blocks.post2.params.find((p) => p.name === 'Sync Note');
    Object.assign(sync, { value: 7, pedalValue: 7, pedalRaw: 0.5 });
    const run = () => IO.serializePreset({
      formatVersion: F.VERSION, state: rawState, presetNumber: 2, presetName: 'Raw floats', activeCaptureSlot: 1, activeIRSlot: 1,
      selectedIRIsFactory: true, cabToneKnown: () => true, gateRaw: 128, gatePercent: 20, isDemo: false, effects, checker,
    });
    const kept = run(), keptCheck = checker.check(kept.json);
    check('the pedal’s Sync Note float 0.5 is exported as 0.5 and passes the format check without warnings',
      kept.ok && keptCheck.ok && keptCheck.warnings.length === 0 && kept.data.preset.effects.post2.params['Sync Note'].raw === 0.5,
      { err: kept.error, warnings: keptCheck.warnings, p: kept.data && kept.data.preset.effects.post2.params['Sync Note'] });
    const plan = IO.planImport({ preset: kept.data.preset, pedal: {}, effects });
    const planned = plan.effects.post2.params.find((p) => p.name === 'Sync Note');
    check('… and an import plans that float as exact', planned.raw === 0.5 && planned.exact === true, planned);
    sync.value = 8;
    const edited = run().data.preset.effects.post2.params['Sync Note'];
    check('… and an edited value is exported with its own raw', Math.abs(edited.raw - 8 / 13) < 1e-6, edited);
  }

  console.log(`\n${passed}/${passed + failed} passed`);
  process.exitCode = failed ? 1 : 0;
}

run().catch((err) => { console.error(err); process.exitCode = 1; });
