// Nano Cortex Editor — single-preset JSON export and import (format/FORMAT.md, nano-preset).
// Uses pro/preset-format.js (NanoPresetFormat) as the single source of truth for validation, curves, and version.
// Pure core (no DOM, no Electron): runs in both the editor page (window.NanoPresetIO) and Node (for unit tests).
//
// Invariants:
//   - Export references captures/cabs only (never saves audio/WAV files, serial numbers, or pedal names), includes
//     factory cab microphone + position, refuses lossy export when required gate/cab/tempo values are unknown, and
//     surfaces an explicit notice if a fractional gate raw value from a state dump was rounded.
//   - Import applies every part of the sound as unsaved live edits — NEVER auto-saves (no type-3 Save frame) and
//     NEVER silently sends persistent shared cab-slot mic/position writes (opt-in only, and only after confirmed
//     slot selection).
//   - Switched-off blocks/effects (and bypassed capture/cab references) are applied WITHOUT ever asking the pedal
//     for values of an effect that is switched off (type 137 on an off effect can crash a real pedal).
//   - Null FX slots are switched off and reported honestly when firmware cannot clear an existing model to empty.
//   - Respects the preset-change lock (isLocked()): if the pedal switches presets or disconnects mid-import, stops
//     immediately before the next write and reports clearly what was applied and what was not sent.
//   - Read-back comparison requires fresh pedal replies (never comparing optimistic local writes against themselves)
//     and reports dropped writes, missing mic/position, short/unverified FX arrays, and absent expression replies.
((root) => {
  'use strict';

  const SLOTS = Object.freeze(['pre1', 'pre2', 'post1', 'post2', 'post3']);
  const AMP_KEYS = Object.freeze(['gain', 'bass', 'mid', 'treble', 'level']);
  const CAB_MICS = Object.freeze(['Condenser 184', 'Condenser 414', 'Dynamic 421', 'Dynamic 57', 'Ribbon 160']);
  const HASH_RE = /^[0-9a-f]{64}$/;
  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
  const CAB_ZERO_DB = 0.66212219, CAB_LEVEL_POWER = 0.2841331, CAB_FILTER_POWER = 1.68;
  const GATE_RAW_MIN = 108, GATE_RAW_MAX = 208;
  const SWEEP_KEYS = Object.freeze([
    ['gain', 'gain'], ['bass', 'bass'], ['mid', 'mid'], ['treble', 'treble'],
    ['level', 'captureVolume'], ['gate', 'gate'],
    ['pre1', 'pre1'], ['pre2', 'pre2'], ['post1', 'post1'], ['post2', 'post2'], ['post3', 'post3'],
  ]);
  const SWITCH_KEYS = Object.freeze(['capture', 'cab', 'gate', 'pre1', 'pre2', 'post1', 'post2', 'post3']);

  const own = (o, k) => Boolean(o) && Object.prototype.hasOwnProperty.call(o, k);
  const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));
  const clamp01 = (n) => clamp(Number(n), 0, 1);
  const sameName = (a, b) => {
    const x = String(a || '').trim().toLowerCase();
    return x !== '' && x === String(b || '').trim().toLowerCase();
  };
  const raw01 = (n) => {
    const c = clamp01(n);
    if (!Number.isFinite(c) || c <= 0) return 0;
    if (c >= 1) return 1;
    return Number(c.toPrecision(9));
  };
  const roundStep = (v, step) => Number((Math.round(Number(v) / step) * step).toFixed(6));

  function decodeVarintHex(hexStr) {
    const clean = String(hexStr || '').trim();
    if (!clean || clean.length % 2 !== 0 || !/^[0-9a-f]+$/i.test(clean)) return null;
    const bytes = clean.match(/../g).map((h) => parseInt(h, 16));
    let n = 0;
    for (let i = 0; i < bytes.length; i++) n += (bytes[i] & 0x7f) * (2 ** (7 * i));
    return Number.isInteger(n) && n >= 1 && n <= 2147483647 ? n : null;
  }

  function trimUtf8Bytes(str, maxBytes) {
    const enc = new TextEncoder();
    let out = '';
    for (const ch of String(str || '')) {
      if (enc.encode(out + ch).length > maxBytes) break;
      out += ch;
    }
    return out;
  }

  function captureDbToRaw(db) {
    const d = clamp(Number(db) || 0, -24, 12);
    return d <= 0 ? Math.round(((d + 24) / 24) * 128) : Math.round(128 + (d / 12) * 127);
  }
  function captureRawToDb(raw) {
    const r = clamp(Math.round(Number(raw) || 0), 0, 255);
    return r <= 128 ? (r / 128) * 24 - 24 : ((r - 128) / 127) * 12;
  }
  function cabLevelDbToRaw(db) {
    const d = clamp(Number(db) || 0, -96, 12);
    if (d <= -96) return 0;
    if (d >= 12) return 1;
    if (d <= 0) return CAB_ZERO_DB * Math.pow((d + 96) / 96, 1 / CAB_LEVEL_POWER);
    return CAB_ZERO_DB + (d / 12) * (1 - CAB_ZERO_DB);
  }
  function cabLevelRawToDb(r) {
    const c = clamp01(r);
    return c <= CAB_ZERO_DB ? Math.pow(c / CAB_ZERO_DB, CAB_LEVEL_POWER) * 96 - 96 : ((c - CAB_ZERO_DB) / (1 - CAB_ZERO_DB)) * 12;
  }
  function cabFilterHzToRaw(hz, min, max) {
    const v = clamp(Number(hz), min, max);
    const share = clamp01((v - min) / (max - min));
    return Math.pow(share, 1 / CAB_FILTER_POWER);
  }
  function cabFilterRawToHz(r, min, max) {
    return min + Math.pow(clamp01(r), CAB_FILTER_POWER) * (max - min);
  }
  function paramValueToRaw(paramSpec, value) {
    if (paramSpec.options) {
      const idx = typeof value === 'number'
        ? clamp(Math.round(value), 0, paramSpec.options.length - 1)
        : Math.max(0, paramSpec.options.findIndex((o) => sameName(o, value)));
      return raw01(idx / Math.max(1, paramSpec.options.length - 1));
    }
    const share = clamp01((Number(value) - paramSpec.min) / (paramSpec.max - paramSpec.min));
    const c = paramSpec.curve;
    if (c && c.power) return raw01(Math.pow(share, 1 / c.power));
    if (c && c.reversePower) return raw01(1 - Math.pow(1 - share, 1 / c.reversePower));
    return raw01(share);
  }
  function shownParam(paramSpec, raw) {
    const r = clamp01(raw);
    if (paramSpec.options) return paramSpec.options[Math.round(r * (paramSpec.options.length - 1))];
    const c = paramSpec.curve;
    const share = c && c.power ? Math.pow(r, c.power) : c && c.reversePower ? 1 - Math.pow(1 - r, c.reversePower) : r;
    return paramSpec.min + share * (paramSpec.max - paramSpec.min);
  }

  function indexEffects(effectsTable) {
    const byId = new Map();
    const byName = new Map();
    for (const e of (effectsTable && effectsTable.effects) || []) {
      byId.set(e.id, e);
      byName.set(e.name.toLowerCase(), e);
      for (const alias of e.aliases || []) byName.set(alias.toLowerCase(), e);
    }
    return { byId, byName };
  }

  function normHash(v) {
    const s = String(v || '').trim().toLowerCase();
    return HASH_RE.test(s) ? s : null;
  }
  function normUuid(v) {
    const s = String(v || '').trim().toLowerCase();
    return UUID_RE.test(s) ? s : null;
  }

  function stripRawFromPreset(doc) {
    const clone = structuredClone(doc);
    const p = clone && clone.preset;
    if (!p || typeof p !== 'object') return clone;
    const dropRaw = (obj) => {
      if (obj && typeof obj === 'object' && obj.value !== undefined && obj.value !== null && 'raw' in obj) delete obj.raw;
    };
    if (p.gate) dropRaw(p.gate.reduction);
    if (p.amp) for (const k of AMP_KEYS) dropRaw(p.amp[k]);
    if (p.capture) dropRaw(p.capture.volume);
    if (p.cab) {
      dropRaw(p.cab.level);
      dropRaw(p.cab.highPass);
      dropRaw(p.cab.lowPass);
    }
    if (p.effects) {
      for (const slot of SLOTS) {
        const fx = p.effects[slot];
        if (fx && fx.params && typeof fx.params === 'object') {
          for (const v of Object.values(fx.params)) dropRaw(v);
        }
      }
    }
    return clone;
  }

  // ------------------------------------------------------------------ 1. export (serialize current preset)
  // Builds a valid nano-preset JSON string from the current editor/pedal state and validates it with `checker`.
  // Refuses lossy export when required gate, cab tone, or tempo values are unknown rather than inventing defaults.
  // A cab tone the pedal doesn't report (cab bypassed; in a backup also a cab played straight from the library) is
  // marked `x-toneUnread: true`, as the native edition does: placeholders without raw, which import and restore skip.
  function serializePreset({
    formatVersion,
    state,
    presetNumber,
    presetName,
    presetEmpty = false,
    activeCaptureSlot = null,
    activeIRSlot = null,
    selectedIRIsFactory = false,
    cabToneKnown = null,
    gateRaw = null,
    gatePercent = null,
    gateExactRaw = null,
    appVersion = null,
    exportedAt = null,
    isDemo = false,
    includeRaw = true,
    includeExpression = true,
    allowPartial = false,
    backupMode = false,
    meta = null,
    effects,
    checker,
    captureCloudIdFn = null,
  }) {
    const notices = [];
    const allowPartialEff = Boolean(allowPartial || backupMode);
    const { byName } = indexEffects(effects);
    const version = formatVersion || (root.NanoPresetFormat && root.NanoPresetFormat.VERSION) || '1.0-draft.1';

    // Name: never treat a preset named "Empty" as blank; fall back to "Preset N" only when empty/missing.
    let rawName = (!presetEmpty && presetName && String(presetName).trim()) ? String(presetName).trim() : ('Preset ' + (presetNumber || 1));
    rawName = trimUtf8Bytes(rawName, 64).trim() || ('Preset ' + (presetNumber || 1));

    // Tempo: refuse if unknown rather than silently inventing 120 BPM.
    const rawTempo = Number(state.presetTempo);
    if (!Number.isFinite(rawTempo) || rawTempo < 30 || rawTempo > 300) {
      return { ok: false, error: 'Cannot export: the preset tempo has not been reported by the pedal yet. Refresh the pedal state and try again.' };
    }
    const tempoVal = Math.round(rawTempo * 10) / 10;

    // Gate: refuse if unknown rather than inventing 0% / raw 108; warn if fractional raw was rounded.
    let gRaw = Number.isInteger(gateRaw) ? clamp(gateRaw, 0, 255) : null;
    if (gRaw === null && gatePercent !== null && gatePercent !== undefined && Number.isFinite(Number(gatePercent))) {
      gRaw = clamp(Math.round(Number(gatePercent)) + GATE_RAW_MIN, GATE_RAW_MIN, GATE_RAW_MAX);
    }
    if (gRaw === null) {
      return { ok: false, error: 'Cannot export: the pedal has not reported the gate reduction yet. Refresh the pedal state and try again.' };
    }
    if (gateExactRaw !== null && gateExactRaw !== undefined && Number.isFinite(Number(gateExactRaw)) && Math.abs(Number(gateExactRaw) - gRaw) > 1e-3) {
      notices.push('Gate reduction raw value (' + Number(Number(gateExactRaw).toFixed(3)) + ') was rounded to whole byte ' + gRaw + ' for the preset format.');
    }
    const gateReduction = gRaw >= GATE_RAW_MIN && gRaw <= GATE_RAW_MAX
      ? { value: gRaw - GATE_RAW_MIN, unit: '%', raw: gRaw }
      : { value: null, raw: gRaw };

    // Amp knobs
    const amp = {};
    for (const k of AMP_KEYS) {
      const r = clamp(Math.round(Number(state.amp && state.amp[k]) || 0), 0, 255);
      amp[k] = { value: clamp(roundStep(r / 25.5, 0.1), 0, 10), raw: r };
    }

    // Capture (reference only — never audio)
    const capOn = Boolean(state.capture && state.capture.on);
    const capFromLib = Boolean(state.capture && state.capture.fromLibrary);
    const capSlotHint = !capFromLib && Number.isInteger(activeCaptureSlot) && activeCaptureSlot >= 1 && activeCaptureSlot <= 25 ? activeCaptureSlot : null;
    const capSlotName = capSlotHint && state.captureNames && typeof state.captureNames.get === 'function' ? state.captureNames.get(capSlotHint) : '';
    const capName = String((state.currentCapture && state.currentCapture.name) || capSlotName || '').trim() || null;
    let capHash = normHash(state.currentCapture && state.currentCapture.id);
    const libFactory = (state.library && state.library.factory) || [];
    const libUser = (state.library && state.library.user) || [];
    const findLibCap = (list) => list.find((it) => (capHash && normHash(it.hash) === capHash) || (capName && sameName(it.name, capName)));
    const facHit = findLibCap(libFactory);
    const usrHit = facHit ? null : findLibCap(libUser);
    const libHit = facHit || usrHit || null;
    if (!capHash && libHit) capHash = normHash(libHit.hash);
    const cloudId = libHit && captureCloudIdFn ? normUuid(captureCloudIdFn(libHit.description)) : null;
    const capSource = cloudId ? 'cloud' : facHit ? 'factory' : usrHit ? 'pedal' : 'unknown';
    const capAuthor = libHit && libHit.author ? String(libHit.author).trim() || null : null;
    const capVolRaw = captureDbToRaw(state.captureVolumeDb || 0);
    const capVolVal = clamp(roundStep(captureRawToDb(capVolRaw), 0.1), -24, 12);
    if (capOn && !capName && !capHash) {
      return { ok: false, error: 'The current capture name is not known yet. Refresh the pedal state and try again.' };
    }
    const capture = {
      on: capOn,
      source: capSource,
      name: capName,
      hash: capHash,
      cloudId,
      author: capAuthor,
      slotHint: capSlotHint,
      fromLibrary: capFromLib,
      volume: { value: capVolVal, unit: 'dB', raw: capVolRaw },
    };

    // Cab / IR (reference + factory mic & position; never WAV; refuse lossy unknown cab tone)
    const cabOn = Boolean(state.cabIR && state.cabIR.on);
    const cabFromLib = Boolean(state.cabIR && state.cabIR.fromLibrary);
    const cabSlotHint = !cabFromLib && Number.isInteger(activeIRSlot) && activeIRSlot >= 1 && activeIRSlot <= 5 ? activeIRSlot : null;
    const cabSlotName = cabSlotHint && state.irNames && typeof state.irNames.get === 'function' ? state.irNames.get(cabSlotHint) : '';
    const cabName = String((state.currentIR && state.currentIR.shortName) || cabSlotName || '').trim() || null;
    const irFactory = (state.library && state.library.irFactory) || [];
    const irUser = (state.library && state.library.irUser) || [];
    const irFacHit = cabName ? irFactory.find((it) => sameName(it.name, cabName)) : null;
    const irUsrHit = !irFacHit && cabName ? irUser.find((it) => sameName(it.name, cabName)) : null;
    const isFactoryCab = Boolean(irFacHit || selectedIRIsFactory);
    const cabSource = isFactoryCab ? 'factory' : irUsrHit ? 'pedal' : 'unknown';
    if (cabOn && !cabName) {
      return { ok: false, error: 'The current cab / IR name is not known yet. Refresh the pedal state and try again.' };
    }
    const micName = isFactoryCab && state.cabIR && state.cabIR.mic ? String(state.cabIR.mic).trim() || null : null;
    const micPosRaw = Number(state.cabIR && state.cabIR.position);
    const micPos = isFactoryCab && Number.isInteger(micPosRaw) && micPosRaw >= 1 && micPosRaw <= 6 ? micPosRaw : null;

    const toneKnown = (k) => (typeof cabToneKnown === 'function' ? Boolean(cabToneKnown(k)) : true);
    const missingCab = [];
    if (!toneKnown('level') || !Number.isFinite(Number(state.cabIR && state.cabIR.levelDb))) missingCab.push('level');
    if (!toneKnown('highPass') || !Number.isFinite(Number(state.cabIR && state.cabIR.highPassHz))) missingCab.push('high pass');
    if (!toneKnown('lowPass') || !Number.isFinite(Number(state.cabIR && state.cabIR.lowPassHz))) missingCab.push('low pass');
    const cabToneUnread = missingCab.length > 0;
    if (cabToneUnread) {
      if (!cabOn || (backupMode && cabFromLib)) {
        // `state.cabIR` still holds the last cab's numbers here: never write them.
        notices.push('Cab level and filters are not reported by the pedal when the cab is ' + (!cabOn ? 'bypassed' : 'played straight from the library') + '; they were marked unread, so importing keeps the pedal’s own values.');
      } else {
        return {
          ok: false,
          error: 'Cannot export: cab ' + missingCab.join(', ') + (missingCab.length === 1 ? ' is' : ' are')
            + ' not known from the pedal yet (the pedal does not report them while a cab is loaded straight from the library). Refresh or set those values before exporting.',
        };
      }
    }
    let cabToneOut;
    if (cabToneUnread) {
      cabToneOut = {
        level: { value: 0, unit: 'dB' },
        highPass: { value: 20, unit: 'Hz' },
        lowPass: { value: 20000, unit: 'Hz' },
        'x-toneUnread': true,
      };
    } else {
      const lvlRaw = raw01(cabLevelDbToRaw(Number(state.cabIR.levelDb)));
      const hpRaw = raw01(cabFilterHzToRaw(Number(state.cabIR.highPassHz), 20, 800));
      const lpRaw = raw01(cabFilterHzToRaw(Number(state.cabIR.lowPassHz), 1000, 20000));
      cabToneOut = {
        level: { value: clamp(roundStep(cabLevelRawToDb(lvlRaw), 0.1), -96, 12), unit: 'dB', raw: lvlRaw },
        highPass: { value: clamp(Math.round(cabFilterRawToHz(hpRaw, 20, 800)), 20, 800), unit: 'Hz', raw: hpRaw },
        lowPass: { value: clamp(Math.round(cabFilterRawToHz(lpRaw, 1000, 20000)), 1000, 20000), unit: 'Hz', raw: lpRaw },
      };
    }
    const cab = {
      on: cabOn,
      source: cabSource,
      name: cabName,
      cloudId: null,
      slotHint: cabSlotHint,
      fromLibrary: cabFromLib,
      mic: micName,
      position: micPos,
      ...cabToneOut,
    };

    // Effects (pre1..post3) — never query off effects; never silently drop undecodable effects or mislabel active unread FX as off.
    const effectsOut = {};
    let hasPartialUnread = false;
    for (const slot of SLOTS) {
      const b = state.blocks && state.blocks[slot];
      if (!b || (b.model === 'None' && !b.unknownId)) {
        effectsOut[slot] = null;
        continue;
      }
      if (b.unknownId) {
        const id = decodeVarintHex(b.unknownId);
        if (!id) {
          return { ok: false, error: 'Cannot export: effect in ' + slot + ' has an undecodable effect id (“' + String(b.unknownId) + '”).' };
        }
        const isOn = Boolean(b.on);
        effectsOut[slot] = { model: null, id, on: isOn, unread: true };
        if (isOn) {
          hasPartialUnread = true;
          notices.push('Unknown newer-firmware effect (id ' + id + ') in ' + slot + ' is active (on) and its values could not be read (partial).');
        }
        continue;
      }
      const def = byName.get(String(b.model || '').toLowerCase());
      if (!def) {
        return { ok: false, error: 'Effect “' + b.model + '” in ' + slot + ' is not in the format table.' };
      }
      const paramsKnown = Boolean(
        (isDemo && (backupMode ? Boolean(b.on) : true))
        || (b.paramsLoaded && !b.paramsFromCache)
        || (b.importedModel === b.model && b.importedPreset === presetNumber)
      );
      if (!paramsKnown) {
        if (b.on) {
          if (!allowPartialEff) {
            return {
              ok: false,
              error: 'Cannot export: active effect “' + def.name + '” (' + slot + ') is switched on, but its parameter values have not been read from the pedal yet. Refresh the pedal state and try again.',
            };
          }
          hasPartialUnread = true;
          effectsOut[slot] = { model: def.name, id: def.id, on: true, unread: true };
          notices.push(def.name + ' (' + slot + ') is active (on), but its values were not read from the pedal; exported as unread (partial).');
          continue;
        }
        effectsOut[slot] = { model: def.name, id: def.id, on: false, unread: true };
        notices.push(def.name + ' (' + slot + ') is switched off and its values were not read from the pedal; exported as unread.');
        continue;
      }
      const paramsOut = {};
      for (const pSpec of def.params) {
        const cp = (b.params || []).find((x) => sameName(x.name, pSpec.name));
        const val = cp !== undefined ? cp.value : (pSpec.options ? pSpec.options.indexOf(pSpec.default) : pSpec.default);
        // The pedal's own float when it was read and the value is untouched: the rounded value would not give it back.
        const exact = cp !== undefined && Number.isFinite(cp.pedalRaw) && cp.value === cp.pedalValue;
        const r = exact ? clamp01(cp.pedalRaw) : paramValueToRaw(pSpec, val);
        const s = shownParam(pSpec, r);
        if (pSpec.options) {
          paramsOut[pSpec.name] = { value: s, raw: r };
        } else {
          const rounded = clamp(roundStep(s, pSpec.step), pSpec.min, pSpec.max);
          paramsOut[pSpec.name] = pSpec.unit ? { value: rounded, unit: pSpec.unit, raw: r } : { value: rounded, raw: r };
        }
      }
      effectsOut[slot] = { model: def.name, id: def.id, on: Boolean(b.on), params: paramsOut };
    }

    // Expression assignments (included only when requested and loaded for this preset)
    let expression = null;
    if (includeExpression && state.exp && state.exp.loaded && state.exp.preset === presetNumber) {
      const sweeps = {};
      for (const [coreKey, fmtKey] of SWEEP_KEYS) {
        const r = state.exp.ranges && state.exp.ranges[coreKey];
        if (!r || !r.on) continue;
        sweeps[fmtKey] = {
          heel: { raw: clamp(Math.round(clamp(Number(r.min) || 0, 0, 100) * 255 / 100), 0, 255) },
          toe: { raw: clamp(Math.round(clamp(Number(r.max) || 0, 0, 100) * 255 / 100), 0, 255) },
          inverted: Boolean(r.inverted),
        };
      }
      const switches = {};
      for (const k of SWITCH_KEYS) {
        const sw = state.exp.bypass && state.exp.bypass[k];
        if (!sw || !sw.on) continue;
        if (sw.mode === 'switch') {
          switches[k] = { mode: 'switch', inverted: Boolean(sw.inverted), latch: Boolean(sw.latch) };
        } else if (sw.mode === 'stop') {
          switches[k] = { mode: 'stop', delayMs: clamp(Math.round(Number(sw.delay) || 0), 0, 2000) };
        } else {
          switches[k] = { mode: 'heelToe', inverted: Boolean(sw.inverted), delayMs: clamp(Math.round(Number(sw.delay) || 0), 0, 2000) };
        }
      }
      expression = { sweeps, switches };
    }

    const metaOut = meta && typeof meta === 'object' ? (() => {
      const m = {};
      if (typeof meta.author === 'string' && meta.author.trim()) m.author = meta.author.trim();
      if (typeof meta.description === 'string' && meta.description.trim()) m.description = meta.description.trim();
      return Object.keys(m).length ? m : null;
    })() : null;

    const iso = (exportedAt instanceof Date ? exportedAt : new Date(exportedAt || Date.now())).toISOString().replace(/\.\d{3}Z$/, 'Z');
    let data = {
      format: 'nano-preset',
      formatVersion: version,
      origin: {
        app: 'Nano Cortex Editor',
        appVersion: appVersion || null,
        firmware: (state.firmware && String(state.firmware).trim()) || null,
        exportedAt: iso,
      },
      preset: {
        name: rawName,
        tempo: { value: tempoVal, unit: 'BPM' },
        gate: { on: Boolean(state.gate && state.gate.on), reduction: gateReduction },
        amp,
        capture,
        cab,
        effects: effectsOut,
        ...(expression !== null ? { expression } : {}),
        incomplete: ['irPhase', 'usbMidiOut'],
      },
      ...(metaOut ? { meta: metaOut } : {}),
    };

    if (!includeRaw) data = stripRawFromPreset(data);

    const unreadSlots = SLOTS.filter((slot) => Boolean(effectsOut[slot] && effectsOut[slot].unread));
    const bypassedUnreadSlots = SLOTS.filter((slot) => Boolean(effectsOut[slot] && effectsOut[slot].unread && !effectsOut[slot].on));
    const json = JSON.stringify(data, null, 2) + '\n';
    let warnings = [];
    if (checker) {
      const checked = checker.check(json);
      if (!checked.ok) {
        return {
          ok: false,
          error: 'Export self-check failed: ' + checked.errors.map((e) => (e.path ? e.path + ': ' : '') + e.message).join(' '),
          errors: checked.errors,
        };
      }
      warnings = checked.warnings || [];
    }
    const backupStatus = hasPartialUnread || expression === null || (cabOn && isFactoryCab && !(micName && micPos)) ? 'partial' : 'ok';
    return { ok: true, data, json, suggestedName: rawName, notices, unreadSlots, bypassedUnreadSlots, warnings, backupStatus };
  }

  // ------------------------------------------------------------------ 2. validate imported file
  function validatePresetFile(fileBytesOrText, checker) {
    const res = checker.check(fileBytesOrText);
    if (!res.ok) {
      return { ok: false, kind: res.kind, data: null, preset: null, errors: res.errors, warnings: res.warnings };
    }
    if (res.kind !== 'preset' || !res.data || !res.data.preset) {
      return {
        ok: false,
        kind: res.kind,
        data: null,
        preset: null,
        errors: [{
          code: 'format.unknown',
          path: 'format',
          message: res.kind === 'backup'
            ? 'This is a whole-pedal backup file (nano-backup), not a single preset file (nano-preset).'
            : 'This is not a single-preset (nano-preset) file.',
        }],
        warnings: res.warnings || [],
      };
    }
    return { ok: true, kind: 'preset', data: res.data, preset: res.data.preset, errors: [], warnings: res.warnings || [] };
  }

  // ------------------------------------------------------------------ 3. plan import against this pedal
  // Resolves capture & cab references even when bypassed (on: false) so the bypassed slot reference is preserved.
  function resolveCapture({ capture, pedal }) {
    const volRaw = capture.volume.raw !== undefined
      ? clamp(Math.round(capture.volume.raw), 0, 255)
      : captureDbToRaw(capture.volume.value);
    const volumeDb = captureRawToDb(volRaw);
    const wantOn = Boolean(capture.on);
    const wantHash = normHash(capture.hash);
    const wantName = capture.name ? String(capture.name).trim() : '';

    if (!wantOn && !wantName && !wantHash) {
      return { action: 'bypass', on: false, volumeRaw: volRaw, volumeDb, name: null };
    }

    const slots = pedal.captureSlots || new Map();   // slotNumber -> name
    const slotCount = Math.max(25, ...[...slots.keys()]);
    const libAll = [...(pedal.libraryFactory || []), ...(pedal.libraryUser || [])];

    // 1. Match by hash first (via currently active capture or library hash -> slot name)
    let hashName = null;
    if (wantHash) {
      if (pedal.currentCapture && normHash(pedal.currentCapture.id) === wantHash && pedal.activeCaptureSlot) {
        return {
          action: wantOn ? 'select-slot' : 'select-then-bypass',
          on: wantOn,
          slot: pedal.activeCaptureSlot,
          name: pedal.currentCapture.name || wantName,
          matchedBy: 'hash',
          volumeRaw: volRaw,
          volumeDb,
        };
      }
      const libByHash = libAll.find((it) => normHash(it.hash) === wantHash);
      if (libByHash) hashName = libByHash.name;
    }

    // 2. Match capture slots by exact name (never select slotHint unless that slot holds the matched capture)
    const findSlotsByName = (name) => {
      if (!name) return [];
      const hits = [];
      for (let i = 1; i <= slotCount; i++) if (sameName(slots.get(i), name)) hits.push(i);
      return hits;
    };
    const matchedSlots = (hashName && findSlotsByName(hashName).length) ? findSlotsByName(hashName) : findSlotsByName(wantName);
    if (matchedSlots.length) {
      const slot = capture.slotHint && matchedSlots.includes(capture.slotHint) ? capture.slotHint : matchedSlots[0];
      return {
        action: wantOn ? 'select-slot' : 'select-then-bypass',
        on: wantOn,
        slot,
        name: slots.get(slot) || wantName,
        matchedBy: hashName ? 'hash' : 'name',
        volumeRaw: volRaw,
        volumeDb,
      };
    }

    // 3. Not in any slot — check pedal library (do NOT silently load/overwrite a slot!)
    const libHit = (wantHash && libAll.find((it) => normHash(it.hash) === wantHash))
      || (wantName && libAll.find((it) => sameName(it.name, wantName)))
      || null;
    const label = wantName || (wantHash ? wantHash.slice(0, 12) + '…' : 'unnamed capture');
    const message = libHit
      ? 'Capture “' + libHit.name + '” is in the pedal’s library but not loaded into any capture slot. Loading it into a slot would change every preset using that slot.'
      : 'Capture “' + label + '” is not on this pedal' + (capture.source === 'cloud' && capture.cloudId ? ' (Cortex Cloud ID ' + capture.cloudId + ')' : '') + '.';
    return {
      action: wantOn ? 'missing' : 'bypass-missing',
      reason: libHit ? 'in-library' : 'not-on-pedal',
      on: wantOn,
      name: libHit ? libHit.name : label,
      cloudId: capture.cloudId || null,
      volumeRaw: volRaw,
      volumeDb,
      message,
    };
  }

  // The file doesn't know the cab's level and filters: marked `x-toneUnread` (its values are placeholders), or not there.
  function cabToneIsUnread(cab) {
    const has = (c) => Boolean(c && ((c.raw !== undefined && c.raw !== null) || (c.value !== undefined && c.value !== null)));
    return !cab || cab['x-toneUnread'] === true || !has(cab.level) || !has(cab.highPass) || !has(cab.lowPass);
  }

  function cabToneFrom(cab) {
    if (cabToneIsUnread(cab)) return null;
    const levelRaw = cab.level.raw !== undefined ? clamp01(cab.level.raw) : cabLevelDbToRaw(cab.level.value);
    const hpRaw = cab.highPass.raw !== undefined ? clamp01(cab.highPass.raw) : cabFilterHzToRaw(cab.highPass.value, 20, 800);
    const lpRaw = cab.lowPass.raw !== undefined ? clamp01(cab.lowPass.raw) : cabFilterHzToRaw(cab.lowPass.value, 1000, 20000);
    return {
      levelDb: clamp(cabLevelRawToDb(levelRaw), -96, 12),
      highPassHz: clamp(Math.round(cabFilterRawToHz(hpRaw, 20, 800)), 20, 800),
      lowPassHz: clamp(Math.round(cabFilterRawToHz(lpRaw, 1000, 20000)), 1000, 20000),
      levelRaw, hpRaw, lpRaw,
    };
  }

  function resolveCab({ cab, pedal }) {
    const tone = cabToneFrom(cab);   // null: unread, so no level or filter write goes out and none is compared
    const wantOn = Boolean(cab.on);
    const wantName = cab.name ? String(cab.name).trim() : '';

    if (!wantOn && !wantName) {
      return { action: 'bypass', on: false, name: null, tone, micChange: null, micWarning: null };
    }

    const slots = pedal.cabSlots || new Map();   // slotNumber 1..5 -> name
    const slotCount = Math.max(5, ...[...slots.keys()]);
    const irFactory = pedal.irFactory || [];
    const irUser = pedal.irUser || [];
    const matchedSlots = [];
    for (let i = 1; i <= slotCount; i++) if (sameName(slots.get(i), wantName)) matchedSlots.push(i);

    const cur = pedal.currentCab || {};
    const wantFactory = cab.source === 'factory' || irFactory.some((it) => sameName(it.name, wantName));
    const wantMic = wantFactory && cab.mic ? String(cab.mic).trim() : null;
    const wantPos = wantFactory && Number.isInteger(cab.position) ? clamp(cab.position, 1, 6) : null;

    if (matchedSlots.length) {
      // Match by cab + mic + pos first when the currently active slot already matches all three!
      let slot = null;
      const curSlot = cur.slot;
      const curExactMicPos = Boolean(
        curSlot && matchedSlots.includes(curSlot)
        && (!wantMic || sameName(cur.mic, wantMic))
        && (!wantPos || Number(cur.position) === wantPos)
      );
      if (curExactMicPos) slot = curSlot;
      else if (cab.slotHint && matchedSlots.includes(cab.slotHint)) slot = cab.slotHint;
      else if (curSlot && matchedSlots.includes(curSlot)) slot = curSlot;
      else slot = matchedSlots[0];

      let micChange = null;
      let micWarning = null;
      if (wantFactory && (wantMic || wantPos)) {
        const knownMics = (pedal.micsByCab && pedal.micsByCab[wantName.toLowerCase()]) || CAB_MICS;
        const resolvedMic = wantMic ? knownMics.find((m) => sameName(m, wantMic)) : null;
        if (wantMic && !resolvedMic) {
          micWarning = 'Microphone “' + wantMic + '” is not available for cab “' + wantName + '”; kept the slot’s current microphone.';
        } else if (!curExactMicPos) {
          const targetMic = resolvedMic || cur.mic || knownMics[0];
          const targetPos = wantPos || Number(cur.position) || 1;
          micChange = {
            slot,
            cabName: slots.get(slot) || wantName,
            mic: targetMic,
            position: targetPos,
            sharedSlotWarning: 'Cab slot ' + slot + ' (“' + (slots.get(slot) || wantName) + '”) microphone (' + targetMic + ', position ' + targetPos
              + ') is stored persistently in the shared cab slot and affects every preset using slot ' + slot + '.',
          };
        }
      }
      return {
        action: wantOn ? 'select-slot' : 'select-then-bypass',
        on: wantOn,
        slot,
        name: slots.get(slot) || wantName,
        factory: wantFactory,
        wantMic: micChange ? micChange.mic : (curExactMicPos ? wantMic : null),
        wantPos: micChange ? micChange.position : (curExactMicPos ? wantPos : null),
        micChange,
        micWarning,
        tone,
      };
    }

    const inLib = irFactory.some((it) => sameName(it.name, wantName)) || irUser.some((it) => sameName(it.name, wantName));
    const message = inLib
      ? 'Cab / IR “' + wantName + '” is in the pedal’s library but not loaded into any cab slot (1–5). Loading it into a slot would change every preset using that slot.'
      : 'Cab / IR “' + (wantName || 'unnamed cab') + '” is not on this pedal' + (cab.source === 'cloud' && cab.cloudId ? ' (Cortex Cloud ID ' + cab.cloudId + ')' : '') + '.';
    return {
      action: wantOn ? 'missing' : 'bypass-missing',
      reason: inLib ? 'in-library' : 'not-on-pedal',
      on: wantOn,
      name: wantName || 'unnamed cab',
      factory: wantFactory,
      wantMic,
      wantPos,
      cloudId: cab.cloudId || null,
      tone,
      micChange: null,
      micWarning: null,
      message,
    };
  }

  function planImport({ preset, pedal, effects, formatWarnings = [] }) {
    const { byId, byName } = indexEffects(effects);
    const warnings = formatWarnings.map((w) => (w.path ? w.path + ': ' : '') + w.message);
    const skipped = [];

    // Gate
    const gateRaw = preset.gate.reduction.raw !== undefined
      ? clamp(Math.round(preset.gate.reduction.raw), 0, 255)
      : clamp(Math.round(preset.gate.reduction.value) + GATE_RAW_MIN, GATE_RAW_MIN, GATE_RAW_MAX);
    const gate = { on: Boolean(preset.gate.on), raw: gateRaw, percent: gateRaw >= GATE_RAW_MIN && gateRaw <= GATE_RAW_MAX ? gateRaw - GATE_RAW_MIN : null };

    // Amp
    const amp = {};
    for (const k of AMP_KEYS) {
      const v = preset.amp[k];
      amp[k] = v.raw !== undefined ? clamp(Math.round(v.raw), 0, 255) : clamp(Math.round(Number(v.value) * 25.5), 0, 255);
    }

    // Capture & Cab
    const capture = resolveCapture({ capture: preset.capture, pedal });
    const cab = resolveCab({ cab: preset.cab, pedal });
    if (capture.action === 'bypass-missing') warnings.push(capture.message + ' Capture will be switched off.');
    if (!cab.tone) skipped.push('Cab level and filters were unread in the file, so the pedal’s own values were kept.');
    if (cab.action === 'bypass-missing') warnings.push(cab.message + ' Cab / IR will be switched off.');
    if (cab.micWarning) warnings.push(cab.micWarning);
    if (cab.micChange && cab.micChange.sharedSlotWarning) warnings.push(cab.micChange.sharedSlotWarning);

    // Effects (all 5 slots, including switched-off blocks and null/cleared slots)
    const currentEffects = (pedal && pedal.currentEffects) || {};
    const fxPlans = {};
    for (const slot of SLOTS) {
      const fx = preset.effects[slot];
      if (!fx) {
        const existing = currentEffects[slot];
        const existingModel = existing && existing.model && existing.model !== 'None' ? existing.model : null;
        fxPlans[slot] = { slot, action: 'clear', on: false, existingModel };
        if (existingModel) {
          warnings.push(slot + ': switched off, but Nano Cortex firmware cannot clear an existing effect (“' + existingModel + '”) to empty; re-enabling it will restore “' + existingModel + '”.');
        }
        continue;
      }
      const def = (fx.model && byName.get(String(fx.model).toLowerCase())) || (fx.id && byId.get(fx.id)) || null;
      if (!def) {
        fxPlans[slot] = { slot, action: 'skip-newer', id: fx.id, on: Boolean(fx.on) };
        skipped.push(slot + ': unknown newer-firmware effect (id ' + fx.id + ') left untouched.');
        continue;
      }
      if (fx.unread) {
        fxPlans[slot] = { slot, action: 'apply', model: def.name, id: def.id, on: Boolean(fx.on), unread: true, params: [] };
        skipped.push(slot + ' (“' + def.name + '”): parameters were unread in the file, so defaults were kept.');
        continue;
      }
      const params = [];
      for (const pSpec of def.params) {
        const has = fx.params && own(fx.params, pSpec.name);
        if (has) {
          const entry = fx.params[pSpec.name];
          const r = entry.raw !== undefined ? clamp01(entry.raw) : paramValueToRaw(pSpec, entry.value);
          const value = pSpec.options
            ? Math.round(r * (pSpec.options.length - 1))
            : clamp(roundStep(shownParam(pSpec, r), pSpec.step), pSpec.min, pSpec.max);
          params.push({ name: pSpec.name, wireIndex: pSpec.wireIndex, raw: r, value, isEnum: Boolean(pSpec.options), spec: pSpec, exact: entry.raw !== undefined });
        } else {
          const r = paramValueToRaw(pSpec, pSpec.default);
          const value = pSpec.options ? pSpec.options.indexOf(pSpec.default) : pSpec.default;
          params.push({ name: pSpec.name, wireIndex: pSpec.wireIndex, raw: r, value, isEnum: Boolean(pSpec.options), spec: pSpec, defaulted: true });
        }
      }
      fxPlans[slot] = { slot, action: 'apply', model: def.name, id: def.id, on: Boolean(fx.on), unread: false, params };
    }

    // Tempo
    let tempo = { action: 'apply', bpm: preset.tempo.value };
    if (pedal.tempoLocked) {
      tempo = { action: 'skip', bpm: preset.tempo.value, reason: 'External MIDI clock controls tempo on the pedal.' };
      skipped.push('Tempo (' + preset.tempo.value + ' BPM) skipped: controlled by external MIDI clock.');
    } else if (pedal.tempoRange) {
      const { min, max, decimals } = pedal.tempoRange;
      if (preset.tempo.value < min || preset.tempo.value > max) {
        tempo = { action: 'skip', bpm: preset.tempo.value, reason: 'Outside this firmware’s tempo range (' + min + '–' + max + ' BPM).' };
        skipped.push('Tempo (' + preset.tempo.value + ' BPM) skipped: outside this firmware’s ' + min + '–' + max + ' BPM range.');
      } else {
        tempo = { action: 'apply', bpm: decimals ? Math.round(preset.tempo.value * 10) / 10 : Math.round(preset.tempo.value) };
      }
    }

    // Expression
    let expression = null;
    if (preset.expression && typeof preset.expression === 'object') {
      const sweeps = {};
      for (const [coreKey, fmtKey] of SWEEP_KEYS) {
        const s = preset.expression.sweeps && preset.expression.sweeps[fmtKey];
        if (s) sweeps[coreKey] = { on: true, heelRaw: clamp(s.heel.raw, 0, 255), toeRaw: clamp(s.toe.raw, 0, 255), inverted: Boolean(s.inverted) };
      }
      const switches = {};
      for (const k of SWITCH_KEYS) {
        const sw = preset.expression.switches && preset.expression.switches[k];
        if (sw) switches[k] = { on: true, mode: sw.mode, inverted: Boolean(sw.inverted), delayMs: sw.delayMs !== undefined ? clamp(sw.delayMs, 0, 2000) : 600, latch: Boolean(sw.latch) };
      }
      expression = { action: 'apply', sweeps, switches };
    }

    return {
      preset,
      gate,
      amp,
      capture,
      cab,
      effects: fxPlans,
      tempo,
      expression,
      warnings,
      skipped,
      needsChoice: capture.action === 'missing' || cab.action === 'missing',
      hasSharedCabMicChange: Boolean(cab.micChange),
    };
  }

  // ------------------------------------------------------------------ 4. apply plan (guarded live edits, no Save)
  // `options`:
  //   missingCapture: 'keep' | 'bypass' (default 'keep')
  //   missingCab: 'keep' | 'bypass' (default 'keep')
  //   applyCabMic: boolean (default FALSE — live-edit import never silently mutates a persistent shared cab slot!)
  //   applyExpression: boolean (default true for direct file import; MCP import_preset passes false by default)
  async function applyImportPlan({ plan, options = {}, env }) {
    const missingCapture = options.missingCapture || 'keep';
    const missingCab = options.missingCab || 'keep';
    const applyCabMic = Boolean(options.applyCabMic);
    const applyExpression = options.applyExpression !== undefined ? Boolean(options.applyExpression) : true;
    const applied = [];
    const skipped = [...(plan.skipped || [])];
    const failed = [];

    const steps = [];
    const addStep = (label, run) => steps.push({ label, run });

    // Gate
    addStep('Gate ' + (plan.gate.on ? 'on' : 'off') + ' (' + (plan.gate.percent !== null ? plan.gate.percent + '%' : 'raw ' + plan.gate.raw) + ')', () => env.setGate(plan.gate.on, plan.gate.raw));

    // Amp knobs
    for (const k of AMP_KEYS) {
      addStep('Amp ' + k + ' = ' + (plan.amp[k] / 25.5).toFixed(1), () => env.setAmp(k, plan.amp[k]));
    }

    // Capture (including bypassed capture slot reference!)
    let appliedCapture = false;
    if (plan.capture.action === 'bypass') {
      appliedCapture = true;
      addStep('Capture off', () => env.setCaptureSlot(0));
    } else if (plan.capture.action === 'select-slot') {
      appliedCapture = true;
      addStep('Capture slot ' + plan.capture.slot + ' (“' + plan.capture.name + '”)', () => env.setCaptureSlot(plan.capture.slot));
    } else if (plan.capture.action === 'select-then-bypass') {
      appliedCapture = true;
      addStep('Capture slot ' + plan.capture.slot + ' (“' + plan.capture.name + '”) then off', async () => {
        const sOk = await env.setCaptureSlot(plan.capture.slot);
        if (env.isLocked()) return false;
        const bOk = await env.setCaptureSlot(0);
        return sOk !== false && bOk !== false;
      });
    } else if (plan.capture.action === 'bypass-missing') {
      appliedCapture = true;
      addStep('Capture off (missing bypassed “' + plan.capture.name + '”)', () => env.setCaptureSlot(0));
      skipped.push(plan.capture.message + ' Capture was switched off.');
    } else if (plan.capture.action === 'missing') {
      if (missingCapture === 'bypass') {
        appliedCapture = true;
        addStep('Capture off (missing “' + plan.capture.name + '”)', () => env.setCaptureSlot(0));
        skipped.push('Capture “' + plan.capture.name + '” is not on this pedal; switched capture off.');
      } else {
        skipped.push('Capture “' + plan.capture.name + '” is not on this pedal; kept the current capture.');
      }
    }
    addStep('Capture volume ' + plan.capture.volumeDb.toFixed(1) + ' dB', () => env.setCaptureVolume(plan.capture.volumeDb));

    // Cab / IR (slot -> opt-in confirmed mic/position ONLY -> tone -> bypass if off)
    let appliedCab = false;
    let appliedCabMic = false;
    let cabSlotSucceeded = false;
    const persistentChanges = [];
    const addCabToneStep = () => {   // unread in the file: nothing to send (planImport lists it as skipped)
      if (plan.cab.tone) addStep('Cab level & filters', () => env.setCabTone(plan.cab.tone));
    };

    const runCabSlotAndOptionalMic = async ({ bypassAfter }) => {
      const slotOk = await env.setCabSlot(plan.cab.slot);
      if (slotOk === false || env.isLocked()) {
        cabSlotSucceeded = false;
        if (plan.cab.micChange) {
          skipped.push('Cab microphone (' + plan.cab.micChange.mic + ', position ' + plan.cab.micChange.position + ') was not sent because selecting cab slot ' + plan.cab.slot + ' failed.');
        }
        return false;
      }
      cabSlotSucceeded = true;

      let micFailed = false;
      if (plan.cab.micChange) {
        const mc = plan.cab.micChange;
        if (!applyCabMic) {
          skipped.push('Cab microphone (' + mc.mic + ', position ' + mc.position + ') on shared slot ' + mc.slot + ' was not changed during live-edit import (requires explicit confirmation).');
        } else {
          // NEVER send a persistent shared cab mic write unless the target slot is confirmed by the pedal!
          const confirmed = typeof env.confirmCabSlot === 'function'
            ? await env.confirmCabSlot(plan.cab.slot, plan.cab.name)
            : false;
          if (env.isLocked()) return false;
          if (!confirmed) {
            skipped.push('Cab microphone (' + mc.mic + ', position ' + mc.position + ') was not sent because cab slot ' + mc.slot + ' could not be confirmed by the pedal.');
          } else {
            const micDesc = 'shared cab slot ' + mc.slot + ' (“' + mc.cabName + '”) microphone (' + mc.mic + ', position ' + mc.position + ')';
            const micOk = await env.setCabMic(mc.mic, mc.position);
            // Track any persistent shared cab-slot write that went out so an abort never falsely promises "Nothing was saved".
            persistentChanges.push(micOk === false
              ? micDesc + ' write was attempted and may have changed on the pedal'
              : micDesc + ' was updated');
            if (env.isLocked()) return false;
            if (micOk === false) {
              micFailed = true;
            } else {
              appliedCabMic = true;
            }
          }
        }
      }

      if (bypassAfter) {
        // Apply tone and ALWAYS restore the intended bypassed state even if the mic write failed.
        const toneOk = plan.cab.tone ? await env.setCabTone(plan.cab.tone) : true;
        if (env.isLocked()) return false;
        const offOk = await env.setCabSlot(0);
        if (env.isLocked()) return false;
        return !micFailed && toneOk !== false && offOk !== false;
      }
      return !micFailed;
    };

    if (plan.cab.action === 'bypass') {
      appliedCab = true;
      addStep('Cab / IR off', () => env.setCabSlot(0));
      addCabToneStep();
    } else if (plan.cab.action === 'select-slot') {
      appliedCab = true;
      addStep('Cab slot ' + plan.cab.slot + ' (“' + plan.cab.name + '”)', () => runCabSlotAndOptionalMic({ bypassAfter: false }));
      addCabToneStep();
    } else if (plan.cab.action === 'select-then-bypass') {
      appliedCab = true;
      addStep('Cab slot ' + plan.cab.slot + ' (“' + plan.cab.name + '”) then off', () => runCabSlotAndOptionalMic({ bypassAfter: true }));
    } else if (plan.cab.action === 'bypass-missing') {
      appliedCab = true;
      addStep('Cab / IR off (missing bypassed “' + plan.cab.name + '”)', () => env.setCabSlot(0));
      addCabToneStep();
      skipped.push(plan.cab.message + ' Cab / IR was switched off.');
    } else if (plan.cab.action === 'missing') {
      if (missingCab === 'bypass') {
        appliedCab = true;
        addStep('Cab / IR off (missing “' + plan.cab.name + '”)', () => env.setCabSlot(0));
        skipped.push('Cab / IR “' + plan.cab.name + '” is not on this pedal; switched cab off.');
      } else {
        skipped.push('Cab / IR “' + plan.cab.name + '” is not on this pedal; kept the current cab.');
      }
      addCabToneStep();
    }

    // All 5 FX slots — INCLUDING switched-off blocks (never querying off effects!)
    const fxModelFailed = new Set();
    const fxParamFailed = new Set();
    const fxParamsSkipNoted = new Set();
    for (const slot of SLOTS) {
      const fx = plan.effects[slot];
      if (fx.action === 'skip-newer') continue;
      if (fx.action === 'clear') {
        addStep(slot + ' off (empty in file)', async () => {
          const ok = await env.clearBlock(slot);
          if (fx.existingModel) {
            skipped.push(slot + ': switched off, but Nano Cortex firmware cannot clear “' + fx.existingModel + '” to empty.');
          }
          return ok;
        });
        continue;
      }
      addStep(slot + ' model “' + fx.model + '”', async () => {
        if (!fx.on && env.getBlockOn(slot)) {
          const offOk = await env.setBlockOn(slot, false);
          if (offOk === false || env.isLocked()) {
            fxModelFailed.add(slot);
            return false;
          }
        }
        const ok = await env.setBlockModel(slot, fx.model);
        if (ok === false) {
          fxModelFailed.add(slot);
          return false;
        }
        return ok;
      });
      if (!fx.unread) {
        for (const p of fx.params) {
          addStep(slot + ' ' + fx.model + ' ' + p.name, async () => {
            if (fxModelFailed.has(slot)) {
              if (!fxParamsSkipNoted.has(slot)) {
                fxParamsSkipNoted.add(slot);
                skipped.push(slot + ': skipped ' + fx.params.length + ' parameter write' + (fx.params.length === 1 ? '' : 's') + ' for “' + fx.model + '” because selecting the effect model failed.');
              }
              return 'skipped';
            }
            const ok = await env.setBlockParam(slot, p);
            if (ok === false) {
              fxParamFailed.add(slot);
              return false;
            }
            return ok;
          });
        }
        addStep(slot + ' record off-block params', () => {
          // Never mark failed model or parameter writes as known values for future export.
          if (fxModelFailed.has(slot) || fxParamFailed.has(slot)) return 'skipped';
          env.markBlockParamsKnown(slot, fx.model);
          return true;
        });
      }
      addStep(slot + ' ' + (fx.on ? 'on' : 'off'), () => {
        if (fxModelFailed.has(slot) && fx.on) {
          skipped.push(slot + ': did not switch on because selecting “' + fx.model + '” failed.');
          return 'skipped';
        }
        return env.setBlockOn(slot, fx.on);
      });
    }

    // Tempo
    if (plan.tempo.action === 'apply') {
      addStep('Tempo ' + plan.tempo.bpm + ' BPM', () => env.setTempo(plan.tempo.bpm));
    }

    // Expression
    if (plan.expression && plan.expression.action === 'apply') {
      if (applyExpression) {
        addStep('Expression assignments', () => env.setExpression(plan.expression));
      } else {
        skipped.push('Expression assignments were not applied (apply_expression is off).');
      }
    }

    env.setFileBusy(true);
    let aborted = null;
    try {
      for (let i = 0; i < steps.length; i++) {
        const lockErr = env.isLocked();
        if (lockErr) {
          aborted = { reason: lockErr, remaining: steps.slice(i).map((s) => s.label) };
          break;
        }
        const ok = await steps[i].run();
        const afterLock = env.isLocked();
        if (afterLock) {
          aborted = { reason: afterLock, remaining: steps.slice(i + 1).map((s) => s.label) };
          break;
        }
        if (ok === 'skipped') {
          // Dependent step skipped after an earlier failure; already recorded in skipped.
        } else if (ok === false) {
          failed.push(steps[i].label);
        } else {
          applied.push(steps[i].label);
        }
      }
    } finally {
      env.setFileBusy(false);
    }

    if (aborted) {
      const msg = aborted.reason === 'disconnected'
        ? 'The connection to the pedal was lost mid-import, so import stopped immediately.'
        : 'The pedal switched to another preset mid-import, so import stopped immediately to avoid editing the wrong preset.';
      return { ok: false, aborted: aborted.reason, message: msg, applied, remaining: aborted.remaining, skipped, failed, diffs: [], persistentChanges };
    }

    // Wait for fresh read-back replies from the pedal and verify every part
    const expectOnFxSlots = SLOTS.filter((s) => plan.effects[s] && plan.effects[s].action === 'apply' && plan.effects[s].on && !plan.effects[s].unread);
    const rb = await env.readBack({
      expression: Boolean(applyExpression && plan.expression && plan.expression.action === 'apply'),
      expectCabTone: Boolean(appliedCab && plan.cab.on && cabSlotSucceeded && plan.cab.tone),
      expectOnFxSlots,
    });
    const lockAfterRead = env.isLocked();
    if (lockAfterRead) {
      const msg = lockAfterRead === 'disconnected'
        ? 'The connection to the pedal was lost while reading back the imported preset.'
        : 'The pedal switched to another preset while reading back the imported preset.';
      return { ok: false, aborted: lockAfterRead, message: msg, applied, remaining: [], skipped, failed, diffs: [], persistentChanges };
    }

    const readBackOk = Boolean(rb && rb.ok && rb.actual);
    const diffs = readBackOk
      ? compareReadBack({ plan, options: { missingCapture, missingCab, applyCabMic, applyExpression }, actual: rb.actual, appliedCapture, appliedCab, appliedCabMic })
      : ['Could not read back a fresh state reply from the pedal to verify the imported preset.'];

    const totalFailure = applied.length === 0 && failed.length > 0;
    if (totalFailure) {
      return {
        ok: false,
        totalFailure: true,
        error: 'Every preset write failed on the pedal (' + failed.length + ' failed), so the preset was not applied.',
        presetName: plan.preset.name,
        applied,
        skipped,
        failed,
        diffs,
        readBackOk,
        verified: false,
        persistentChanges,
      };
    }

    if (applied.length > 0 && env.markUnsaved) env.markUnsaved();

    return {
      ok: true,
      presetName: plan.preset.name,
      applied,
      skipped,
      failed,
      diffs,
      readBackOk,
      verified: Boolean(readBackOk && failed.length === 0 && diffs.length === 0),
      persistentChanges,
    };
  }

  // ------------------------------------------------------------------ 5. read-back comparison (strict fresh-reply checks)
  function compareReadBack({ plan, options = {}, actual, appliedCapture = true, appliedCab = true, appliedCabMic = false }) {
    const diffs = [];
    if (!actual) return ['No fresh pedal state was received to verify the import.'];

    // Gate
    if (Boolean(actual.gate.on) !== Boolean(plan.gate.on)) {
      diffs.push('Gate is ' + (actual.gate.on ? 'on' : 'off') + ' (imported ' + (plan.gate.on ? 'on' : 'off') + ').');
    }
    if (actual.gate.raw === null || actual.gate.raw === undefined) {
      diffs.push('Gate reduction could not be verified from the pedal read-back.');
    } else if (Math.abs(actual.gate.raw - plan.gate.raw) > 1) {
      diffs.push('Gate reduction read back as raw ' + actual.gate.raw + ' (imported raw ' + plan.gate.raw + ').');
    }

    // Amp
    for (const k of AMP_KEYS) {
      if (Math.abs((actual.amp[k] || 0) - plan.amp[k]) > 1) {
        diffs.push('Amp ' + k + ' read back as ' + (actual.amp[k] / 25.5).toFixed(1) + ' (imported ' + (plan.amp[k] / 25.5).toFixed(1) + ').');
      }
    }

    // Capture
    if (appliedCapture) {
      const wantCapOn = plan.capture.action === 'select-slot';
      if (Boolean(actual.capture.on) !== wantCapOn) {
        diffs.push('Capture is ' + (actual.capture.on ? 'on' : 'off') + ' (imported ' + (wantCapOn ? 'on' : 'off') + ').');
      } else if (wantCapOn && plan.capture.name) {
        if (!actual.capture.name) diffs.push('Capture name could not be verified from the pedal read-back.');
        else if (!sameName(actual.capture.name, plan.capture.name)) diffs.push('Capture read back as “' + actual.capture.name + '” (imported “' + plan.capture.name + '”).');
      }
    }
    const actualCapVolRaw = captureDbToRaw(actual.capture.volumeDb || 0);
    if (Math.abs(actualCapVolRaw - plan.capture.volumeRaw) > 1) {
      diffs.push('Capture volume read back as ' + Number(actual.capture.volumeDb || 0).toFixed(1) + ' dB (imported ' + plan.capture.volumeDb.toFixed(1) + ' dB).');
    }

    // Cab (explicitly reports missing mic/position and unverified cab tone!)
    const wantCabOn = appliedCab && plan.cab.action === 'select-slot';
    if (appliedCab) {
      if (Boolean(actual.cab.on) !== wantCabOn) {
        diffs.push('Cab / IR is ' + (actual.cab.on ? 'on' : 'off') + ' (imported ' + (wantCabOn ? 'on' : 'off') + ').');
      } else if (wantCabOn) {
        if (plan.cab.name) {
          if (!actual.cab.name) diffs.push('Cab / IR name could not be verified from the pedal read-back.');
          else if (!sameName(actual.cab.name, plan.cab.name)) diffs.push('Cab / IR read back as “' + actual.cab.name + '” (imported “' + plan.cab.name + '”).');
        }
        // Only check mic/pos when it was expected to match (either already matched or opted in and applied)
        const expectMicPos = plan.cab.factory && (!plan.cab.micChange || appliedCabMic);
        if (expectMicPos && plan.cab.wantMic) {
          if (actual.cab.micVerified === false || !actual.cab.mic) {
            diffs.push('Cab microphone could not be verified from the pedal read-back (expected “' + plan.cab.wantMic + '”).');
          } else if (!sameName(actual.cab.mic, plan.cab.wantMic)) {
            diffs.push('Cab microphone read back as “' + actual.cab.mic + '” (imported “' + plan.cab.wantMic + '”).');
          }
        }
        if (expectMicPos && plan.cab.wantPos) {
          if (actual.cab.micVerified === false || !actual.cab.position) {
            diffs.push('Cab mic position could not be verified from the pedal read-back (expected position ' + plan.cab.wantPos + ').');
          } else if (Number(actual.cab.position) !== Number(plan.cab.wantPos)) {
            diffs.push('Cab mic position read back as ' + actual.cab.position + ' (imported ' + plan.cab.wantPos + ').');
          }
        }
      }
    }
    if (!plan.cab.tone) {
      // Unread in the file: nothing was sent, so there is nothing to compare.
    } else if (wantCabOn && !actual.cab.toneKnown) {
      diffs.push('Cab level and filters could not be verified (no fresh cab settings reply from the pedal).');
    } else if (actual.cab.toneKnown) {
      if (Math.abs((actual.cab.levelDb || 0) - plan.cab.tone.levelDb) > 0.35) {
        diffs.push('Cab level read back as ' + Number(actual.cab.levelDb).toFixed(1) + ' dB (imported ' + plan.cab.tone.levelDb.toFixed(1) + ' dB).');
      }
      if (Math.abs((actual.cab.highPassHz || 0) - plan.cab.tone.highPassHz) > Math.max(5, plan.cab.tone.highPassHz * 0.02)) {
        diffs.push('Cab high pass read back as ' + Math.round(actual.cab.highPassHz) + ' Hz (imported ' + plan.cab.tone.highPassHz + ' Hz).');
      }
      if (Math.abs((actual.cab.lowPassHz || 0) - plan.cab.tone.lowPassHz) > Math.max(20, plan.cab.tone.lowPassHz * 0.02)) {
        diffs.push('Cab low pass read back as ' + Math.round(actual.cab.lowPassHz) + ' Hz (imported ' + plan.cab.tone.lowPassHz + ' Hz).');
      }
    }

    // Effects (require fresh replies for ON effects; detect short/missing FX param arrays!)
    for (const slot of SLOTS) {
      const fx = plan.effects[slot];
      const act = actual.effects && actual.effects[slot];
      if (!act || fx.action === 'skip-newer') continue;
      if (fx.action === 'clear') {
        if (act.on) diffs.push(slot + ' is still on (imported empty / off).');
        continue;
      }
      if (!sameName(act.model, fx.model)) {
        diffs.push(slot + ' read back as “' + (act.model || 'None') + '” (imported “' + fx.model + '”).');
      }
      if (Boolean(act.on) !== Boolean(fx.on)) {
        diffs.push(slot + ' (“' + fx.model + '”) is ' + (act.on ? 'on' : 'off') + ' (imported ' + (fx.on ? 'on' : 'off') + ').');
      }
      if (!fx.unread && fx.params.length > 0) {
        const fresh = act.paramsFresh !== undefined ? Boolean(act.paramsFresh) : Boolean(act.paramsKnown);
        if (fx.on) {
          if (!fresh) {
            diffs.push(slot + ' (“' + fx.model + '”) parameters could not be verified (no fresh reply from the pedal).');
            continue;
          }
          if (!Array.isArray(act.params) || act.params.length < fx.params.length) {
            diffs.push(slot + ' (“' + fx.model + '”) read-back parameter list was incomplete (' + (Array.isArray(act.params) ? act.params.length : 0) + ' of ' + fx.params.length + ').');
          }
          for (const p of fx.params) {
            const ap = Array.isArray(act.params) ? act.params.find((x) => sameName(x.name, p.name)) : null;
            if (!ap) {
              diffs.push(slot + ' ' + fx.model + ' ' + p.name + ' was missing from the pedal read-back.');
              continue;
            }
            if (p.isEnum) {
              if (Number(ap.value) !== Number(p.value)) {
                diffs.push(slot + ' ' + fx.model + ' ' + p.name + ' read back differently.');
              }
            } else {
              const tol = Math.max(p.spec.step * 1.5, (p.spec.max - p.spec.min) * 0.01);
              if (Math.abs(Number(ap.value) - Number(p.value)) > tol) {
                diffs.push(slot + ' ' + fx.model + ' ' + p.name + ' read back as ' + ap.value + ' (imported ' + p.value + ').');
              }
            }
          }
        }
        // Switched-off effects are intentionally NEVER queried via type 137 (pedal crash risk), so their
        // parameters cannot be verified from a fresh pedal reply while off; we do not silently verify local copies.
      }
    }

    // Tempo
    if (plan.tempo.action === 'apply') {
      if (!Number.isFinite(Number(actual.tempo))) {
        diffs.push('Tempo could not be verified from the pedal read-back.');
      } else if (Math.abs(Number(actual.tempo) - plan.tempo.bpm) > 0.25) {
        diffs.push('Tempo read back as ' + actual.tempo + ' BPM (imported ' + plan.tempo.bpm + ' BPM).');
      }
    }

    // Expression (require fresh expression reply when expression was imported!)
    if (options.applyExpression !== false && plan.expression && plan.expression.action === 'apply') {
      if (!actual.expression || !actual.expression.fresh) {
        diffs.push('Expression assignments could not be verified (no fresh reply from the pedal).');
      } else {
        for (const [coreKey, fmtKey] of SWEEP_KEYS) {
          const want = plan.expression.sweeps[coreKey];
          const got = actual.expression.sweeps && actual.expression.sweeps[coreKey];
          if (Boolean(want) !== Boolean(got)) {
            diffs.push('Expression sweep ' + fmtKey + ' did not match on read-back.');
          } else if (want && got) {
            if (Math.abs(got.heelRaw - want.heelRaw) > 1 || Math.abs(got.toeRaw - want.toeRaw) > 1 || Boolean(got.inverted) !== Boolean(want.inverted)) {
              diffs.push('Expression sweep ' + fmtKey + ' values differed on read-back.');
            }
          }
        }
        for (const k of SWITCH_KEYS) {
          const want = plan.expression.switches[k];
          const got = actual.expression.switches && actual.expression.switches[k];
          if (Boolean(want) !== Boolean(got)) {
            diffs.push('Expression switch ' + k + ' did not match on read-back.');
          } else if (want && got) {
            const sameMode = got.mode === want.mode;
            const sameCfg = want.mode === 'switch'
              ? Boolean(got.inverted) === Boolean(want.inverted) && Boolean(got.latch) === Boolean(want.latch)
              : want.mode === 'stop'
                ? Math.abs(Number(got.delayMs) - Number(want.delayMs)) <= 1
                : Boolean(got.inverted) === Boolean(want.inverted) && Math.abs(Number(got.delayMs) - Number(want.delayMs)) <= 1;
            if (!sameMode || !sameCfg) diffs.push('Expression switch ' + k + ' settings differed on read-back.');
          }
        }
      }
    }

    return diffs;
  }

  const NanoPresetIO = Object.freeze({
    SLOTS,
    AMP_KEYS,
    CAB_MICS,
    SWEEP_KEYS,
    SWITCH_KEYS,
    decodeVarintHex,
    captureDbToRaw,
    captureRawToDb,
    cabLevelDbToRaw,
    cabLevelRawToDb,
    cabFilterHzToRaw,
    cabFilterRawToHz,
    paramValueToRaw,
    shownParam,
    stripRawFromPreset,
    serializePreset,
    validatePresetFile,
    planImport,
    applyImportPlan,
    compareReadBack,
  });

  if (typeof module !== 'undefined' && module.exports) module.exports = NanoPresetIO;
  else root.NanoPresetIO = NanoPresetIO;
})(typeof window !== 'undefined' ? window : globalThis);
