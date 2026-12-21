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

  console.log(`\n${passed}/${passed + failed} passed`);
  process.exitCode = failed ? 1 : 0;
}

run().catch((err) => { console.error(err); process.exitCode = 1; });
