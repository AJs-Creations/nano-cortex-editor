#!/usr/bin/env node
'use strict';

// Unit tests for single-preset JSON export and import (pro/preset-io.js + src/preset-files.js).
// Runs in plain Node without Electron: npm run test:preset.

const fs = require('fs');
const os = require('os');
const path = require('path');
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
  // ------------------------------------------------------------------ 1. src/preset-files.js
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
      let lastSave = null, nextOpen = target;
      const pf = createPresetFiles({
        formatDir,
        chooseSave: async (opts) => { lastSave = opts; return target; },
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
      const huge = path.join(tmp, 'huge.json');
      fs.writeFileSync(huge, Buffer.alloc(4 * 1024 * 1024 + 5, 0x20));
      nextOpen = huge;
      const openedHuge = await pf.handle('open');
      check('preset-files open flags files over 4 MB as tooLarge without OOM', openedHuge.ok && openedHuge.tooLarge === true);
      nextOpen = null;
      const cancelled = await pf.handle('open');
      check('preset-files open handles dialog cancel', cancelled.canceled === true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }

  // ------------------------------------------------------------------ 2. serializePreset & schema validation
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
    appVersion: '1.3.1',
    exportedAt: new Date('2026-12-20T12:00:00Z'),
    isDemo: false,
    effects,
    checker,
    captureCloudIdFn: captureCloudId,
  });
  const checked = checker.check(exp.json);
  check('exported preset passes NanoPresetFormat checker with 0 errors and 0 warnings',
    exp.ok && checked.ok && checked.errors.length === 0 && checked.warnings.length === 0,
    { ok: exp.ok, err: exp.error, errors: checked.errors, warnings: checked.warnings });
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

  // ------------------------------------------------------------------ 4. planImport matching (capture hash/name, cab+mic+pos, missing warnings)
  {
    // Target pedal has 412 V30 in slot 3 (NOT slotHint 1!) and Silver Jubilee Ch1 in slot 4 (NOT slotHint 1!)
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
      micsByCab: {},
      tempoLocked: false,
      tempoRange: { min: 40, max: 240, decimals: true },
    };
    const plan = IO.planImport({ preset: exp.data.preset, pedal: pedalMoved, effects });
    check('capture matches by hash/name into slot 4 (not stale slotHint 1)', plan.capture.action === 'select-slot' && plan.capture.slot === 4);
    check('cab matches by name into slot 3 (not stale slotHint 1) and plans mic+pos Ribbon 160 pos 4 with shared-slot warning',
      plan.cab.action === 'select-slot' && plan.cab.slot === 3 && plan.cab.micChange && plan.cab.micChange.mic === 'Ribbon 160' && plan.cab.micChange.position === 4 && plan.warnings.some((w) => /slot 3/.test(w)));
    check('switched-off effects post1 & post2 are planned to be applied with all params and on:false',
      plan.effects.post1.action === 'apply' && plan.effects.post1.on === false && plan.effects.post1.params.length > 0
      && plan.effects.post2.action === 'apply' && plan.effects.post2.on === false && plan.effects.post2.params.find((p) => p.name === 'Mix').value === 28);
    check('null slot pre2 explicitly plans clear (never assumes target preset is blank)', plan.effects.pre2.action === 'clear' && plan.effects.pre2.on === false);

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

  // ------------------------------------------------------------------ 5. applyImportPlan: round-trip, never saves, never queries off FX, preset-switch & disconnect aborts, read-back diffs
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
      micsByCab: {},
      tempoLocked: false,
      tempoRange: { min: 40, max: 240, decimals: true },
    };
    const plan = IO.planImport({ preset: exp.data.preset, pedal, effects });
    const log = [];
    let fileBusyDuringWrites = true, saveCalled = false, offParamReadCalled = false, markedUnsaved = false;
    const mockActual = {
      gate: { on: false, raw: 108 },
      amp: { gain: 0, bass: 0, mid: 0, treble: 0, level: 0 },
      capture: { on: false, name: '', volumeDb: 0 },
      cab: { on: false, name: '', mic: '', position: 1, toneKnown: true, levelDb: 0, highPassHz: 20, lowPassHz: 20000 },
      effects: Object.fromEntries(IO.SLOTS.map((s) => [s, { model: 'None', on: false, paramsKnown: true, params: [] }])),
      tempo: 120,
    };
    let busy = false;
    const makeEnv = ({ lockAfter = Infinity, lockReason = 'preset-switched', mutateReadBack = null } = {}) => {
      let writeCount = 0;
      const tick = () => { writeCount++; if (!busy) fileBusyDuringWrites = false; };
      return {
        isLocked: () => (writeCount >= lockAfter ? lockReason : ''),
        setFileBusy: (v) => { busy = Boolean(v); },
        setGate: async (on, raw) => { tick(); log.push(['gate', on, raw]); mockActual.gate = { on, raw }; return true; },
        setAmp: async (k, raw) => { tick(); log.push(['amp', k, raw]); mockActual.amp[k] = raw; return true; },
        setCaptureSlot: async (slot) => { tick(); log.push(['capSlot', slot]); mockActual.capture.on = slot > 0; mockActual.capture.name = pedal.captureSlots.get(slot) || ''; return true; },
        setCaptureVolume: async (db) => { tick(); log.push(['capVol', db]); mockActual.capture.volumeDb = db; return true; },
        setCabSlot: async (slot) => { tick(); log.push(['cabSlot', slot]); mockActual.cab.on = slot > 0; mockActual.cab.name = pedal.cabSlots.get(slot) || ''; return true; },
        setCabMic: async (mic, pos) => { tick(); log.push(['cabMic', mic, pos]); mockActual.cab.mic = mic; mockActual.cab.position = pos; return true; },
        setCabTone: async (t) => { tick(); log.push(['cabTone', t.levelDb, t.highPassHz, t.lowPassHz]); Object.assign(mockActual.cab, t); return true; },
        getBlockOn: (slot) => mockActual.effects[slot].on,
        setBlockOn: async (slot, on) => { tick(); log.push(['fxOn', slot, on]); mockActual.effects[slot].on = on; return true; },
        clearBlock: async (slot) => { tick(); log.push(['fxClear', slot]); mockActual.effects[slot] = { model: 'None', on: false, paramsKnown: true, params: [] }; return true; },
        setBlockModel: async (slot, model) => { tick(); log.push(['fxModel', slot, model]); mockActual.effects[slot].model = model; mockActual.effects[slot].params = []; return true; },
        setBlockParam: async (slot, p) => { tick(); log.push(['fxParam', slot, p.name, p.value]); mockActual.effects[slot].params.push({ name: p.name, value: p.value }); return true; },
        markBlockParamsKnown: (slot) => { mockActual.effects[slot].paramsKnown = true; },
        setTempo: async (bpm) => { tick(); log.push(['tempo', bpm]); mockActual.tempo = bpm; return true; },
        setExpression: async (e) => { tick(); log.push(['exp', Object.keys(e.sweeps).length, Object.keys(e.switches).length]); return true; },
        readBack: async () => { if (mutateReadBack) mutateReadBack(mockActual); return { ok: true, actual: mockActual }; },
        markUnsaved: () => { markedUnsaved = true; },
      };
    };

    const res = await IO.applyImportPlan({ plan, env: makeEnv() });
    check('round-trip applyImportPlan succeeds with 0 diffs, 0 failed, fileBusy held during writes, marked unsaved, never saves',
      res.ok && res.diffs.length === 0 && res.failed.length === 0 && fileBusyDuringWrites && markedUnsaved && !saveCalled && !offParamReadCalled,
      { ok: res.ok, diffs: res.diffs, failed: res.failed, fileBusyDuringWrites, markedUnsaved });
    check('switched-off post2 (Analog Delay) had its model + Mix=28 written and ended OFF',
      log.some((e) => e[0] === 'fxModel' && e[1] === 'post2' && e[2] === 'Analog Delay')
      && log.some((e) => e[0] === 'fxParam' && e[1] === 'post2' && e[2] === 'Mix' && e[3] === 28)
      && mockActual.effects.post2.on === false);
    check('cab mic + position preserved on read-back (Ribbon 160, pos 4)',
      mockActual.cab.name === '412 V30' && mockActual.cab.mic === 'Ribbon 160' && mockActual.cab.position === 4);

    // Read-back diff detection: pedal refused a model and kept a different amp gain
    const resDiff = await IO.applyImportPlan({
      plan,
      env: makeEnv({ mutateReadBack: (a) => { a.amp.gain = 10; a.effects.post3.model = 'Room'; } }),
    });
    check('read-back diff detection reports mismatched amp gain and refused FX model',
      resDiff.ok && resDiff.diffs.some((d) => /Amp gain/.test(d)) && resDiff.diffs.some((d) => /post3/.test(d)),
      resDiff.diffs);

    // Preset switch before first write stops immediately with 0 writes
    log.length = 0; markedUnsaved = false;
    const resPreSwitch = await IO.applyImportPlan({ plan, env: makeEnv({ lockAfter: 0, lockReason: 'preset-switched' }) });
    check('preset switch before first write stops immediately with 0 writes sent',
      !resPreSwitch.ok && resPreSwitch.aborted === 'preset-switched' && log.length === 0 && !markedUnsaved && !busy,
      { aborted: resPreSwitch.aborted, writes: log.length, busy });

    // Preset switch mid-import stops immediately
    log.length = 0; markedUnsaved = false;
    const resSwitched = await IO.applyImportPlan({ plan, env: makeEnv({ lockAfter: 3, lockReason: 'preset-switched' }) });
    check('preset switch mid-import stops immediately (at most 3 writes), does not mark unsaved, reports remaining',
      !resSwitched.ok && resSwitched.aborted === 'preset-switched' && log.length === 3 && resSwitched.remaining.length > 0 && !markedUnsaved && !busy,
      { aborted: resSwitched.aborted, writes: log.length, remaining: resSwitched.remaining.length, busy });

    // Disconnect mid-import stops immediately
    log.length = 0; markedUnsaved = false;
    const resDisc = await IO.applyImportPlan({ plan, env: makeEnv({ lockAfter: 2, lockReason: 'disconnected' }) });
    check('disconnect mid-import stops immediately (at most 2 writes), clears fileBusy',
      !resDisc.ok && resDisc.aborted === 'disconnected' && log.length === 2 && !busy,
      { aborted: resDisc.aborted, writes: log.length, busy });
  }

  console.log(`\n${passed}/${passed + failed} passed`);
  process.exitCode = failed ? 1 : 0;
}

run().catch((err) => { console.error(err); process.exitCode = 1; });
