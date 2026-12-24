// Nano Cortex Editor — AI assistants (MCP), the editor page's side. mcp/PROTOCOL.md §4 is the spec.
//
// The shell (src/mcp-shell.js) forwards each assistant call here as data (window.nanoAgent.onCall) and sends the
// answer back. Every tool runs on the same functions the UI's own controls call (ui.js exposes them through
// window.__nanoAgentUI), so every write goes through the real packet builders and demo mode answers them. Tools that
// store anything on the pedal open the editor's own dialog and run exactly the path the user's click would.
// No tool runs code, sends raw packets, touches files or reaches the dev remote.
//
// Also here: the AI assistants switch in Settings → General (with the status and the two Add buttons under it), the
// status bar label "Assistant connected", the toast when an assistant connects, the 9-minute dialog deadline.
// Loaded after ui.js. Without the bridge (the browser preview) it does nothing.

(() => {
  'use strict';
  const U = window.__nanoAgentUI;
  const bridge = window.nanoAgent || null;
  if (!U) return;

  // ------------------------------------------------------------------ library hashes
  // The capture library's records carry the capture's hash (field 1), which Cortex Cloud search results carry too:
  // cloud_search marks a result onPedal by it. Upstream's parse drops it; read it back from the same reply.
  const coreParseLib = window.parseLibraryContent;
  if (typeof coreParseLib === 'function') {
    window.parseLibraryContent = function (bytes) {
      const out = coreParseLib.apply(this, arguments);
      try {
        let body = bytes;
        const n = body.length;
        if (n >= 4 && body[n - 4] === MSG.RetrieveLibraryContentResponse && body[n - 3] === 0 && body[n - 2] === 0 && body[n - 1] === 0) body = body.slice(0, n - 4);
        const fields = parseProtoFields(body);
        for (const [list, f] of [[state.library.factory, 3], [state.library.user, 5]]) {
          const entries = (fields[f] || []).filter((e) => e.wire === 2);
          for (const item of list || []) {
            const e = entries[item.index];
            const rec = e ? parseProtoFields(e.raw) : {};
            const h = rec[1] && rec[1][0];
            if (h && h.wire === 2) item.hash = new TextDecoder().decode(Uint8Array.from(h.raw)).trim();
          }
        }
      } catch { /* no hashes: onPedal falls back to names */ }
      return out;
    };
  }

  // ------------------------------------------------------------------ the contract
  // Every text the user or the assistant sees comes from the contract (mcp/tools.json, handed over by the shell:
  // errors, safety, messages, clients), word for word as in the native edition.
  const C = { tools: new Map(), defs: {}, errors: {}, safety: {}, messages: null, clients: {}, loaded: null };
  function useContract(contract) {
    if (!contract || !Array.isArray(contract.tools)) return false;
    C.tools = new Map(contract.tools.map((t) => [t.name, t]));
    C.defs = contract.$defs || {};
    C.errors = contract.errors || {};
    C.safety = contract.safety || {};
    C.messages = contract.messages || {};
    C.clients = contract.clients || {};
    if (pill && C.messages.pill) pill.textContent = C.messages.pill;
    C.levelRe = new RegExp(C.safety.effectLevelParams || '^(level|volume|output|out level|vol)$', 'i');
    return true;
  }
  const contractReady = () => C.loaded || (C.loaded = (bridge ? bridge.contract() : Promise.resolve(null)).then(useContract).catch(() => false));

  // ------------------------------------------------------------------ helpers
  const SLOTS = ['pre1', 'pre2', 'post1', 'post2', 'post3'];
  const AMP = [['gain', 'Gain'], ['bass', 'Bass'], ['mid', 'Mid'], ['treble', 'Treble'], ['level', 'Level']];
  const EPS = 1e-9;
  const round1 = (v) => Math.round(Number(v) * 10) / 10;
  const ampOf = (raw) => round1(Number(raw) / 25.5);
  const gateReduction = () => (NanoLive.gate.percent === null ? null : Math.round(NanoLive.gate.percent));   // null: outside the range the editor knows
  const rawOfAmp = (v) => clamp(Math.round(Number(v) * 25.5), 0, 255);
  const fmtDb = (v) => (v > 0 ? '+' : '') + Number(v).toFixed(1) + ' dB';
  const fmtNum = (v) => String(Math.round(Number(v) * 100) / 100);
  const ci = (a, b) => String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase();
  const quote = (s) => '“' + s + '”';
  const say = (line) => window.log('Assistant: ' + line);
  const blockTitle = (key) => (state.blocks[key] ? state.blocks[key].title : key);
  const fill = (text, vars) => String(text).replace(/\{(\w+)\}/g, (_m, k) => (vars[k] !== undefined ? vars[k] : ''));
  const msg = (key, vars = {}) => fill(C.messages[key], vars);
  const pname = (n) => (U.presetEmpty(n) ? null : U.presetName(n));   // an empty preset's name is null
  const stepRefusal = (what, step) => fill(C.safety.stepRefusal, { what, step });
  const maxRefusal = (what, max) => fill(C.safety.maxRefusal, { what, max });
  class Refusal extends Error {}
  const refuseWith = (msg) => { throw new Refusal(msg); };

  // ------------------------------------------------------------------ validation (the tools' input schemas)
  function resolve(schema) {
    if (!schema || typeof schema.$ref !== 'string') return schema || {};
    const m = /^#\/\$defs\/(.+)$/.exec(schema.$ref);
    const { $ref, ...rest } = schema;
    return { ...(m && C.defs[m[1]] ? C.defs[m[1]] : {}), ...rest };
  }
  const TYPE_WORDS = { number: 'a number', integer: 'a whole number', string: 'text', boolean: 'true or false', object: 'an object', array: 'a list' };
  function typeOk(v, t) {
    if (t === 'number') return typeof v === 'number' && Number.isFinite(v);
    if (t === 'integer') return Number.isInteger(v);
    if (t === 'string') return typeof v === 'string';
    if (t === 'boolean') return typeof v === 'boolean';
    if (t === 'array') return Array.isArray(v);
    if (t === 'object') return !!v && typeof v === 'object' && !Array.isArray(v);
    return true;
  }
  // null, or a sentence naming the field ("slot must be one of pre1, pre2, post1, post2, post3.").
  function validate(schemaIn, v, where, tool) {
    const s = resolve(schemaIn);
    const name = where || 'The input';
    if (s.type) {
      const types = [].concat(s.type);
      if (!types.some((t) => typeOk(v, t))) return name + ' must be ' + types.map((t) => TYPE_WORDS[t] || t).join(' or ') + '.';
    }
    if (s.enum && !s.enum.includes(v)) return name + ' must be one of ' + s.enum.join(', ') + '.';
    if (typeof v === 'number') {
      if (s.minimum !== undefined && s.maximum !== undefined && (v < s.minimum || v > s.maximum)) return name + ' must be between ' + s.minimum + ' and ' + s.maximum + '.';
      if (s.minimum !== undefined && v < s.minimum) return name + ' must be at least ' + s.minimum + '.';
      if (s.maximum !== undefined && v > s.maximum) return name + ' must be at most ' + s.maximum + '.';
    }
    if (typeof v === 'string') {
      if (s.minLength !== undefined && v.length < s.minLength) return name + ' must have at least ' + s.minLength + ' characters.';
      if (s.maxLength !== undefined && v.length > s.maxLength) return name + ' must have at most ' + s.maxLength + ' characters.';
      if (s.pattern && !new RegExp(s.pattern).test(v)) {
        return name + (/product/i.test(where)
          ? ' is not a Cortex Cloud product id (a UUID from cloud_search).'
          : /library_id/i.test(where)
            ? ' is not a valid local library preset id (for example p_9f2c1a7b).'
            : ' has the wrong format.');
      }
    }
    if (Array.isArray(v)) {
      if (s.maxItems !== undefined && v.length > s.maxItems) return name + ' may have at most ' + s.maxItems + ' items.';
      for (let i = 0; i < v.length; i++) { const e = validate(s.items, v[i], name + '[' + i + ']', tool); if (e) return e; }
    }
    if (typeOk(v, 'object') && (s.properties || s.additionalProperties !== undefined || s.required)) {
      const props = s.properties || {};
      const pre = where ? where + '.' : '';
      for (const k of s.required || []) if (v[k] === undefined) return pre + k + ' is required.';
      for (const [k, val] of Object.entries(v)) {
        if (props[k]) { const e = validate(props[k], val, pre + k, tool); if (e) return e; }
        else if (s.additionalProperties === false) return pre + k + ' is not an input of ' + tool + (where ? ' (' + where + ')' : '') + '.';
        else if (s.additionalProperties && typeof s.additionalProperties === 'object') { const e = validate(s.additionalProperties, val, pre + k, tool); if (e) return e; }
      }
    }
    return null;
  }

  // ------------------------------------------------------------------ busy
  const settingsOpen = () => !!document.querySelector('.settings-modal');
  // A dialog of the user's own (Settings, a sheet in which every change applies at once, does not count).
  const userDialogOpen = () => [...document.querySelectorAll('.modal-bg')].some((bg) => !bg.querySelector('.settings-modal'));
  function busyNow() {
    const u = U.ui;
    return Boolean(u.uploading || (window.NanoTransfer && NanoTransfer.busy) || u.scanning || u.cabIRLoadActive || u.previewBusy
      || U.irAudition.busy || u.presetReorderBusy || u.presetIOBusy || state.fileBusy || u.connecting || state.stateMode === 'metadata'
      || (typeof cap !== 'undefined' && cap && cap.mode)   // the pedal is in Capture mode: writes are dropped
      || userDialogOpen());
  }
  async function closeSettings() {
    const done = document.querySelector('.settings-modal .row .btn.primary');
    if (!done) return;
    done.click();
    await waitUntil(() => !settingsOpen(), 1000);
  }
  // The editor's own confirmation: window to the front, Settings closed, "Asked by …" first. → true when confirmed.
  async function confirmDialog(ctx, { title, body, ok }) {
    if (bridge) bridge.front();
    await closeSettings();
    const choice = await U.modal({ title, body, asked: ctx.asked, buttons: [{ id: 'cancel', label: 'Cancel' }, { id: 'ok', label: ok, primary: true }] });
    U.render();
    return choice === 'ok';
  }
  async function opensDialog() { if (bridge) bridge.front(); await closeSettings(); }

  // ------------------------------------------------------------------ reading the pedal
  function paramOut(p) {
    const m = p.meta || { kind: 'range', min: 0, max: 10, step: 0.1, unit: '' };
    if (m.kind === 'enum') return { name: p.name, value: m.options[p.value] !== undefined ? m.options[p.value] : (m.options[0] || ''), options: [...m.options] };
    return { name: p.name, value: Number(p.value), display: paramDisplayValue(p), unit: m.unit || '', min: m.min, max: m.max, step: m.step || 0.1 };
  }
  function paramSpec(p) {
    const m = p.meta || { kind: 'range', min: 0, max: 10, step: 0.1, unit: '' };
    return m.kind === 'enum' ? { name: p.name, options: [...m.options] } : { name: p.name, unit: m.unit || '', min: m.min, max: m.max, step: m.step || 0.1 };
  }
  const shownParams = (b, def) => (def && def.displayOrder ? def.displayOrder.map((i) => b.params[i]).filter(Boolean) : b.params);
  function effectOut(key) {
    const b = state.blocks[key];
    const def = b.models.find((m) => m.name === b.model);
    const none = b.model === 'None' && !b.unknownId;
    return {
      slot: key, title: b.title, on: U.stageEnabled(key),
      model: b.unknownId ? 'Unknown effect' : b.model, category: b.unknownId || none || !def ? null : def.category,
      known: !b.unknownId,
      params: b.unknownId || none ? [] : shownParams(b, def).map(paramOut),
      valuesKnown: none || Boolean(b.paramsLoaded || b.paramsFromCache || U.ui.demo),
    };
  }
  const cabMics = () => {
    const name = String(state.currentIR.shortName || '').trim().toLowerCase();
    const listed = state.cabIR.micsByCab && state.cabIR.micsByCab[name];
    return U.selectedIRIsFactory() ? [...(Array.isArray(listed) && listed.length ? listed : U.CAB_MICS)] : [];
  };
  function currentPreset() {
    const n = state.selectedPreset;
    const capSlot = U.activeCaptureSlot(), cabSlot = U.activeIRSlot();
    const factory = U.selectedIRIsFactory();
    return {
      number: n, name: pname(n), unsaved: Boolean(U.isDirtyNow()),
      amp: { ...Object.fromEntries(AMP.map(([k]) => [k, ampOf(state.amp[k])])), volume_db: round1(state.captureVolumeDb || 0) },
      capture: {
        on: U.stageEnabled('capture'), slot: state.capture.fromLibrary ? null : (capSlot || null),
        name: state.currentCapture.name || (capSlot ? state.captureNames.get(capSlot) : '') || '', fromLibrary: Boolean(state.capture.fromLibrary),
      },
      cab: {
        on: U.stageEnabled('cab'), slot: state.cabIR.fromLibrary ? null : (cabSlot || null), name: state.currentIR.shortName || '',
        factory, mic: factory ? state.cabIR.mic : null, position: factory ? Number(state.cabIR.position) : null, mics: cabMics(),
        ...cabTone(),
        fromLibrary: Boolean(state.cabIR.fromLibrary),
      },
      gate: { on: U.stageEnabled('gate'), reduction: gateReduction() },
      effects: SLOTS.map(effectOut),
      tempo: { bpm: Number(state.presetTempo) > 0 ? Number(state.presetTempo) : null },
    };
  }
  const fsPreset = (key) => { const v = state.presetSlots && state.presetSlots[key]; return Number.isInteger(v) && v >= 0 && v < 64 ? v + 1 : null; };

  // ------------------------------------------------------------------ planning edits (validate first, then apply)
  // Each planner checks one part against the state before the call and returns { lines, ops }; ops run in order, each a
  // step with its own words, so a change that stops halfway can be told apart.
  const step = (what, run) => ({ what, run });
  function planAmp(a) {
    const lines = [], ops = [];
    const before = { level: ampOf(state.amp.level), volume_db: round1(state.captureVolumeDb || 0) };
    if (a.level !== undefined && a.level > before.level + C.safety.ampLevelStep + EPS) refuseWith(stepRefusal('Level', fmtNum(C.safety.ampLevelStep)));
    if (a.volume_db !== undefined) {
      if (a.volume_db > before.volume_db + C.safety.captureVolumeDbStep + EPS) refuseWith(stepRefusal('volume_db', fmtNum(C.safety.captureVolumeDbStep) + ' dB'));
      if (a.volume_db > C.safety.captureVolumeDbMax + EPS && a.volume_db > before.volume_db + EPS) refuseWith(maxRefusal('volume_db', '+' + fmtNum(C.safety.captureVolumeDbMax) + ' dB'));
    }
    const parts = [];
    for (const [k, label] of AMP) {
      if (a[k] === undefined) continue;
      const raw = rawOfAmp(a[k]);
      parts.push(label + ' ' + round1(a[k]).toFixed(1));
      ops.push(step('amp ' + parts.at(-1), () => { state.amp[k] = raw; U.noteExpressionLocalOverride(k, 'range', raw); return setAmpKnob(k, raw); }));
    }
    if (a.volume_db !== undefined) {
      const v = round1(a.volume_db);
      parts.push('volume ' + fmtDb(v));
      ops.push(step('amp ' + parts.at(-1), () => { state.captureVolumeDb = v; U.noteExpressionLocalOverride('level', 'range', v); return setCaptureVolumeDb(v); }));
    }
    if (parts.length) lines.push('amp ' + parts.join(', '));
    return { lines, ops };
  }
  function planGate(g) {
    const parts = [], ops = [];
    if (g.on !== undefined) { parts.push(g.on ? 'on' : 'off'); ops.push(step('gate ' + parts.at(-1), () => U.setStageOn('gate', g.on))); }
    if (g.reduction !== undefined) {
      const r = Math.round(g.reduction);
      parts.push('reduction ' + r + ' %');
      ops.push(step('gate ' + parts.at(-1), () => { NanoLive.gate.setPercent(r); U.noteExpressionLocalOverride('gate', 'range', r); return setGateReduction(r); }));
    }
    return { lines: parts.length ? ['gate ' + parts.join(', ')] : [], ops };
  }
  // The cab's level and filters: null when the pedal has not reported them for this preset and nobody set them.
  const cabTone = () => ({
    level_db: U.cabTone.known('level') ? round1(state.cabIR.levelDb) : null,
    high_pass_hz: U.cabTone.known('highPass') ? Math.round(state.cabIR.highPassHz) : null,
    low_pass_hz: U.cabTone.known('lowPass') ? Math.round(state.cabIR.lowPassHz) : null,
  });
  // `cabSlot`: the cab slot the same call picks first (apply_tone). Its level is not known until the pedal plays it.
  function planCabTone(t, cabSlot) {
    const parts = [], ops = [];
    if (t.level_db !== undefined) {
      if (cabSlot !== undefined && !(U.stageEnabled('cab') && cabSlot === U.activeIRSlot())) refuseWith('The cab level can\'t be checked together with a change of the cab slot. Nothing was sent. Change the slot first, then set cab level_db in a second call.');
      if (!U.cabTone.known('level')) refuseWith('The pedal has not reported the cab level of this preset, so a level change can\'t be checked. Nothing was sent. The user can set the level in the editor; the filters can still be set.');
    }
    const before = round1(state.cabIR.levelDb);
    if (t.level_db !== undefined) {
      if (t.level_db > before + C.safety.cabLevelDbStep + EPS) refuseWith(stepRefusal('cab level_db', fmtNum(C.safety.cabLevelDbStep) + ' dB'));
      if (t.level_db > C.safety.cabLevelDbMax + EPS && t.level_db > before + EPS) refuseWith(maxRefusal('cab level_db', '+' + fmtNum(C.safety.cabLevelDbMax) + ' dB'));
      const v = round1(t.level_db);
      parts.push('level ' + fmtDb(v));
      ops.push(step('cab ' + parts.at(-1), () => setCabIRLevelDb(v)));
    }
    if (t.high_pass_hz !== undefined) { const v = Math.round(t.high_pass_hz); parts.push('high pass ' + v + ' Hz'); ops.push(step('cab ' + parts.at(-1), () => setCabIRHighPassHz(v))); }
    if (t.low_pass_hz !== undefined) { const v = Math.round(t.low_pass_hz); parts.push('low pass ' + v + ' Hz'); ops.push(step('cab ' + parts.at(-1), () => setCabIRLowPassHz(v))); }
    return { lines: parts.length ? ['cab ' + parts.join(', ')] : [], ops };
  }
  function planCaptureSlot(slot, field = 'capture_slot') {
    const count = U.captureSlotCount();
    if (slot > count) refuseWith(msg('captureSlotRange', { field, count }));
    const line = 'capture slot ' + slot + ' ' + quote(state.captureNames.get(slot) || 'Capture ' + slot);
    return { lines: [line], ops: [step(line, () => U.pickCaptureSlot(slot))] };
  }
  function planCabSlot(slot, field = 'cab_slot') {
    const count = U.irSlotCount();
    if (slot > count) refuseWith(msg('cabSlotRange', { field, count }));
    const line = 'cab slot ' + slot + ' ' + quote(state.irNames.get(slot) || 'IR ' + slot);
    return { lines: [line], ops: [step(line, () => U.pickCabSlot(slot))] };
  }
  // A value for one effect parameter, checked against its range or options and the loudness step.
  function paramValue(title, p, value) {
    const m = p.meta || { kind: 'range', min: 0, max: 10, step: 0.1, unit: '' };
    if (m.kind === 'enum') {
      let idx = -1;
      if (typeof value === 'number') idx = Number.isInteger(value) && value >= 0 && value < m.options.length ? value : -1;
      else idx = m.options.findIndex((o) => ci(o, value));
      if (idx < 0) refuseWith(title + ' ' + p.name + ' must be one of ' + m.options.join(', ') + ' (or its index, 0 to ' + (m.options.length - 1) + ').');
      return idx;
    }
    const v = typeof value === 'number' ? value : (String(value).trim() !== '' ? Number(value) : NaN);
    if (!Number.isFinite(v)) refuseWith(title + ' ' + p.name + ' takes a number (' + m.min + ' to ' + m.max + (m.unit ? ' ' + m.unit : '') + ').');
    if (v < m.min - EPS || v > m.max + EPS) refuseWith(title + ' ' + p.name + ' must be between ' + m.min + ' and ' + m.max + (m.unit ? ' ' + m.unit : '') + '.');
    if (C.levelRe.test(String(p.name).trim()) && Number.isFinite(m.min) && Number.isFinite(m.max) && m.max > m.min) {
      const share = C.safety.effectLevelStepShare;
      if (v > Number(p.value) + share * (m.max - m.min) + EPS) refuseWith(stepRefusal(title + ' ' + p.name, Math.round(share * 100) + ' % of its range'));
    }
    return roundToStep(clamp(v, m.min, m.max), m.step || 0.1);
  }
  function planEffect(e) {
    const key = e.slot;
    const b = state.blocks[key];
    const title = b.title;
    const lines = [], ops = [];
    let model = null;
    if (e.model !== undefined) {
      model = b.models.find((m) => ci(m.name, e.model));
      if (!model) refuseWith(title + ' has no effect ' + quote(String(e.model)) + '. list_effects lists the models for ' + key + '.');
    }
    const changing = Boolean(model && (model.name !== b.model || b.unknownId));
    const target = model ? model.name : b.model;
    const unknown = !model && Boolean(b.unknownId);
    // What the parameters will be right after the model select: its defaults, or the values setFXModel restores from
    // the cache for this preset and model (the loudness step is measured from there, not from the default).
    // Choosing a model or switching an effect on: its level controls in dB start at most at effectLevelDbStart (PROTOCOL
    // §4), since a model can come back with a stored output of +12 dB.
    const starting = target !== 'None' && !unknown && (changing || (e.on === true && !b.on));
    const startDb = Number(C.safety.effectLevelDbStart) || 0;
    const levelDb = (q) => C.levelRe.test(String(q.name).trim()) && q.meta && q.meta.kind !== 'enum' && q.meta.unit === 'dB';
    const params = changing ? startParams(key, b, model) : (starting ? structuredClone(b.params) : b.params);
    if (starting) for (const q of params) if (levelDb(q) && Number(q.value) > startDb) q.value = startDb;
    const after = params.map((q) => ({ ...q }));   // with this call's values, for the Sync checks
    if (changing) { lines.push(title + ' → ' + (model.name === 'None' ? 'empty' : model.name)); ops.push(step(lines.at(-1), () => { U.chooseModel(key, model.name); return model.name === 'None' || undefined; })); }
    const entries = Object.entries(e.params || {});
    if (entries.length) {
      if (unknown) refuseWith(title + ' holds an effect the editor does not know, so its parameters cannot be set.');
      if (target === 'None') refuseWith(title + ' is empty: choose a model first.');
      for (const [name, value] of entries) {
        const p = params.find((q) => ci(q.name, name));
        if (!p) refuseWith(title + ' ' + target + ' has no parameter ' + quote(name) + '. Its parameters: ' + params.map((q) => q.name).join(', ') + '.');
        const v = paramValue(title, p, value);
        const mine = after.find((q) => q.name === p.name);
        if (mine) mine.value = v;
        lines.push(title + ' ' + p.name + ' → ' + paramDisplayValue({ ...p, value: v }));
        ops.push(step(lines.at(-1), () => {
          const q = state.blocks[key].params.find((x) => x.name === p.name);
          if (!q) return;
          q.value = coerceParamValue(q, v);
          U.noteExpressionLocalOverride(key, 'param', q);
          return setFXParam(key, q);
        }));
      }
    }
    for (const [name] of entries) {
      const q = after.find((x) => ci(x.name, name));
      if (q && isParamDisabled({ ...b, model: target, params: after }, q)) refuseWith(title + ' ' + q.name + ' is set by the Sync setting; change Sync first.');
    }
    if (starting) for (const q of params) {
      if (!levelDb(q) || entries.some(([n]) => ci(n, q.name))) continue;
      const v = roundToStep(Math.min(Number(q.value), startDb), q.meta.step || 0.1);   // always written: the pedal may hold a value the editor has not read
      lines.push(title + ' ' + q.name + ' → ' + paramDisplayValue({ ...q, value: v }));
      ops.push(step(lines.at(-1), () => {
        const x = state.blocks[key].params.find((y) => y.name === q.name);
        if (!x) return;
        x.value = coerceParamValue(x, v);
        return setFXParam(key, x);
      }));
    }
    if (e.on !== undefined) {
      if (e.on && target === 'None' && !unknown) refuseWith(title + ' is empty: choose a model before switching it on.');
      lines.push(title + ' ' + (e.on ? 'on' : 'off'));
      ops.push(step(lines.at(-1), () => U.setStageOn(key, e.on)));
    }
    return { lines, ops };
  }
  // While a preset loads, the state still holds the last one's amounts: wait for the read, else the editor is busy.
  // Edits are checked against those amounts (loudness steps), so they wait as well.
  const PRESET_READ_MS = 5000;
  const EDITS = new Set(['apply_tone', 'set_amp', 'set_effect', 'set_effect_param', 'set_gate', 'set_cab_tone', 'use_capture_slot', 'use_cab_slot', 'set_tempo', 'set_cab_mic', 'import_preset']);
  const OWN_MOVES = new Set(['select_preset', 'discard_edits', 'save_as']);   // the pedal loads a preset because the assistant asked
  // Tools that work without a connected pedal (mcp/PROTOCOL.md §4). save_preset_to_library works offline when given
  // inline `preset` JSON and needs the pedal only when `from_current: true`.
  const ALWAYS_OFFLINE = new Set(['get_status', 'cloud_search', 'cloud_open', 'inspect_preset', 'list_library_presets', 'get_library_preset', 'search_library_presets']);
  function needsPedal(tool, args) {
    if (ALWAYS_OFFLINE.has(tool)) return false;
    if (tool === 'save_preset_to_library') return Boolean(args && args.from_current === true);
    return true;
  }
  async function pedalRead() {
    const coming = () => state.stateMode !== 'idle' || state.presetLoadTimer || state.protocol.presetLoad || NanoLive.readingList || U.ui.presetReorderBusy;
    if (U.pedalUnread()) await waitUntil(() => !state.connected || !U.pedalUnread() || !coming(), PRESET_READ_MS);
    if (!state.connected) refuseWith(C.errors.notConnected);
    if (U.pedalUnread()) refuseWith(coming() ? C.errors.busy : U.pedalUnread());
  }
  async function footswitchesRead() {
    await waitUntil(() => !state.connected || !U.footswitchesUnread(), PRESET_READ_MS);
    if (!state.connected) refuseWith(C.errors.notConnected);
    if (U.footswitchesUnread()) refuseWith(U.footswitchesUnread());
  }
  async function presetRead({ cab }) {
    // After a failed edit the screen shows what the pedal doesn't have: not read either, until it was read again.
    const failed = () => NanoLive.edits.failed().length > 0;
    const read = () => NanoLive.presetSettled() && !failed() && (!cab || U.cabTone.settled());
    if (failed()) U.recoverEdits();
    if (!(await waitUntil(() => !state.connected || read() || presetMoved(), PRESET_READ_MS))) {
      // The cab's level comes after the state; ask once more when only that is missing.
      if (cab && NanoLive.presetSettled()) { requestCabIRParamRefresh(); await waitUntil(() => !state.connected || read(), 1500); }
    }
    if (!state.connected) refuseWith(C.errors.notConnected);
    if (presetMoved()) return;   // the caller says so
    if (!read()) refuseWith(C.errors.busy);
  }
  // The cab's level and filters come after the state (and again after a cab is switched on or picked): wait for them, and
  // ask once more when they don't come.
  async function cabRead(ms = PRESET_READ_MS) {
    const done = () => !state.connected || presetMoved() || U.cabTone.settled();
    if (await waitUntil(done, ms)) return;
    requestCabIRParamRefresh();
    await waitUntil(done, 1500);
  }
  // The call being run belongs to the preset the pedal was on when it was made (a token of NanoLive; null: not known yet).
  let boundTo = null;
  const presetMoved = () => boundTo !== null && NanoLive.presetToken() !== boundTo;
  function refusePartly(why, done, left) {
    refuseWith(why + ' ' + (done.length ? 'Sent before that: ' + done.join('; ') + '. ' : 'Nothing was sent. ')
      + (done.length && left.length ? 'Not sent: ' + left.join('; ') + '. ' : '')
      + (presetMoved() ? 'Unsaved edits are lost when the pedal changes presets, so read' : 'Read') + ' the current preset before you try again.');
  }
  const MOVED = 'The pedal went to another preset after this was asked.';
  // In order, each one finished (its write taken by the pedal, a switch's queued write included) before the next. They
  // were checked against one preset, so they stop when the pedal goes to another, and the answer says how far it got.
  // `after`: what else belongs to the change (apply_tone's read-back).
  async function runOps(ops, after) {
    const done = [];
    const left = () => ops.slice(done.length).map((op) => op.what);
    for (const op of ops) {
      if (presetMoved()) refusePartly(MOVED, done, left());
      const written = U.trackEditWrites();
      let result, writes;
      try { result = await op.run(); } finally { writes = await written(); }
      if (result !== false && writes.every(Boolean) && (writes.length || result === true)) { done.push(op.what); continue; }
      refusePartly(presetMoved() ? MOVED : 'The pedal did not take ' + op.what + '.', done, left());
    }
    if (after && !presetMoved()) await after();
    if (presetMoved()) refusePartly(MOVED, done, left());
    U.render();
  }
  const pause = (ms) => new Promise((r) => setTimeout(r, ms));
  // After a batch of edits: the writes have left, the slot changes' own confirmatory reads are done, then the pedal
  // reports its state back (≤ ~3 s). That read must check the effect models: a slot change marks the next read as a
  // confirmatory one that skips them (skipFXModelApply), and a read asked in the same millisecond as a model select
  // is not taken as its answer (stateAskedAt > modelAsked.at), so both are made to hold first.
  async function readBack() {
    await waitUntil(() => gattWriteQueue.length === 0 && !gattWritePumpRunning, 3000);
    await Promise.race([U.ui.bypassWriteChain, pause(2000)]);
    await pause(400);   // setCapture / selectCabIRSlot ask for their own state read 300 ms after the write
    await waitUntil(() => state.stateMode === 'idle', 1500);
    state.protocol.skipFXModelApply = false;
    const lastAsked = Math.max(0, ...Object.values(typeof modelAsked !== 'undefined' ? modelAsked : {}).map((a) => (a && a.at) || 0));
    while (Date.now() <= lastAsked) await pause(2);
    const record = { skipFXModelApply: state.protocol.skipFXModelApply, askedAfterModels: true };
    if (state.connected && window.NanoLive && NanoLive.readCurrentState) await NanoLive.readCurrentState(3000);
    record.askedAfterModels = Object.values(typeof modelAsked !== 'undefined' ? modelAsked : {}).every((a) => !a || state.stateAskedAt > a.at);
    lastReadBack = record;
    U.render();
  }
  let lastReadBack = null;
  function startParams(key, b, model) {
    const params = structuredClone(model.params || []);
    try {
      const cached = readFxParamCache()[fxParamCacheKey(key, { models: b.models, model: model.name })];
      if (cached && cached.model === model.name && Array.isArray(cached.floats) && cached.floats.length === params.length && cached.floats.every(Number.isFinite)) {
        cached.floats.forEach((n, i) => { const p = params.find((q) => (q.wireIndex === undefined ? q.index : q.wireIndex) === i); if (p) p.value = normalizedToParamValue(p, n); });
      }
    } catch { /* the defaults */ }
    return params;
  }
  const merge = (...plans) => ({ lines: plans.flatMap((p) => p.lines), ops: plans.flatMap((p) => p.ops) });
  const live = (lines, extra) => ({ summary: lines.join('; '), ...extra });

  // ------------------------------------------------------------------ Cortex Cloud (demo: three made-up captures)
  const DEMO_CLOUD = [
    { product_id: '0d3f6c2a-1b4e-4c8d-9a7f-5e2b8c1d0a01', name: 'Glass Clean Combo', author: 'demo-player', tags: ['Clean', 'Combo'], instrument: 'guitar', device: 'amp_combo', gain: 'clean', downloads: 1240, likes: 87, description: 'A bright, glassy clean combo with a touch of compression. Made-up demo data.' },
    { product_id: '7a1e9b44-2c3d-4f5a-8b6c-9d0e1f2a3b02', name: 'Velvet Crunch Head', author: 'demo-player', tags: ['Crunch', 'Head'], instrument: 'guitar', device: 'amp_head', gain: 'crunch', downloads: 860, likes: 52, description: 'A warm crunch head that cleans up with the guitar volume. Made-up demo data.' },
    { product_id: 'c4b2a190-5e6f-4a7b-9c8d-0e1f2a3b4c03', name: 'Thunder Bass Rig', author: 'demo-bassist', tags: ['Bass', 'Full rig'], instrument: 'bass', device: 'full_rig', gain: 'crunch', downloads: 410, likes: 33, description: 'A round, punchy bass rig with a grinding top end. Made-up demo data.' },
  ];
  const demoHash = (id) => Array.from({ length: 64 }, (_, i) => '0123456789abcdef'[(id.charCodeAt(i % id.length) + i * 7) % 16]).join('');
  function demoSearch(query, page) {
    const words = String(query).toLowerCase().split(/\s+/).filter(Boolean);
    const hits = DEMO_CLOUD.filter((d) => words.some((w) => [d.name, d.description, ...d.tags].join(' ').toLowerCase().includes(w)));
    return { query, page, pages: hits.length ? 1 : 0, total: hits.length, results: (page === 1 ? hits : []).map((d) => ({ ...d, hash: demoHash(d.product_id) })) };
  }
  function demoBundle(id) {
    const d = DEMO_CLOUD.find((x) => ci(x.product_id, id));
    if (!d) return null;
    const bytes = Array.from({ length: 1500 }, (_, i) => (i * 37 + 11) & 255);
    return {
      cns: btoa(String.fromCharCode(...bytes)),
      meta: { hash: demoHash(d.product_id), name: d.name, cloudUUID: d.product_id, authorId: 'demo', authorName: d.author, description: '', deviceType: d.device, tags: d.tags, gainType: d.gain, instrumentType: d.instrument, version: '1' },
    };
  }
  async function cloudBundle(id) {
    if (U.ui.demo) return demoBundle(id) || refuseWith('There is no demo capture with that product id. In demo mode cloud_search returns three made-up captures.');
    if (!bridge) refuseWith('Cortex Cloud is only available in the desktop app.');
    const r = await bridge.cloud('bundle', { id });
    if (!r || !r.ok) refuseWith((r && r.error) || 'Could not fetch the capture from Cortex Cloud.');
    return r.bundle;
  }
  function onPedalOf(r) {
    if (!state.connected || !state.library.loaded) return null;
    const items = [...(state.library.user || []), ...(state.library.factory || [])];
    return items.some((it) => (it.hash && r.hash && ci(it.hash, r.hash)) || ci(it.name, r.name));
  }

  // ------------------------------------------------------------------ the tools
  // Each returns { result, line } (line: the Activity summary) or throws a Refusal. CANCELLED: the user said no.
  const CANCELLED = Symbol('cancelled');
  const cancelled = () => { throw CANCELLED; };
  const libItem = (list, name) => (list || []).find((it) => ci(it.name, name));
  async function needLibrary() { if (!(await U.ensureLibrary())) refuseWith('The pedal did not send its library. Try again in a moment.'); }
  const usersOf = (kind, slot) => { const u = U.usageKnown(); return u ? (kind === 'capture' ? u.captures : u.cabs)[slot] || [] : null; };   // null: not known

  const TOOLS = {
    async get_status() {
      if (state.connected && state.protocol.metadataLoaded && !NanoLive.positionsKnown()) await waitUntil(() => !state.connected || NanoLive.positionsKnown() || !NanoLive.readingList, PRESET_READ_MS);
      const connected = Boolean(state.connected);
      let signedIn = null;
      if (U.ui.demo) signedIn = true;
      else if (bridge) { try { const r = await bridge.cloud('signed-in', {}); signedIn = r && r.ok ? (r.signedIn === undefined ? null : r.signedIn) : null; } catch { signedIn = null; } }
      const audition = U.ui.previewing ? { kind: 'capture', name: U.ui.previewName || '' }
        : U.irAudition.active ? { kind: 'cab', name: U.irAudition.active.name } : null;
      return {
        line: 'read the status',
        result: {
          editor: { edition: 'electron', version: (window.NANO_LINKS && window.NANO_LINKS.version) || '' },
          connected,
          pedal: connected ? { name: (state.device && state.device.name) || 'Nano Cortex', firmware: state.firmware || null } : null,
          preset: connected && !U.pedalUnread() ? { number: state.selectedPreset, name: pname(state.selectedPreset), unsaved: Boolean(U.isDirtyNow()) } : null,
          audition, cloud: { signedIn }, assistants: { clients: [...(lastStatus.clients || [])] },
        },
      };
    },
    async get_current_preset() { await presetRead({ cab: true }); return { line: 'read the current preset', result: currentPreset() }; },
    async list_presets() {
      await footswitchesRead();
      return {
        line: 'listed the presets',
        result: {
          current: state.selectedPreset,
          presets: Array.from({ length: 64 }, (_, i) => ({ number: i + 1, name: pname(i + 1), empty: U.presetEmpty(i + 1) })),
          footswitches: Object.fromEntries(U.FOOTSWITCHES.map((f) => [f.label, fsPreset(f.key)])),
        },
      };
    },
    async list_library(a) {
      await needLibrary();
      const q = String(a.query || '').trim().toLowerCase();
      const matches = (it) => !q || [it.name, NanoText.captureDescription(it.description)].join(' ').toLowerCase().includes(q);
      if (a.kind === 'capture') {
        const out = [...state.library.factory.map((it) => ['factory', it]), ...state.library.user.map((it) => ['user', it])]
          .filter(([, it]) => (!a.instrument || ci(it.instrument, a.instrument)) && (!a.type || ci(it.type, a.type)) && matches(it))
          .map(([source, it]) => {
            const d = NanoText.captureDescription(it.description);
            return { source, name: it.name, type: it.type || null, instrument: it.instrument || null, ...(d ? { description: d } : {}) };
          });
        const slots = Array.from({ length: U.captureSlotCount() }, (_, i) => ({ slot: i + 1, name: state.captureNames.get(i + 1) || '' }));
        return { line: 'listed the capture library', result: { kind: 'capture', slots, library: out } };
      }
      const out = [...state.library.irFactory.map((it) => ['factory', it]), ...state.library.irUser.map((it) => ['user', it])]
        .filter(([, it]) => matches(it)).map(([source, it]) => ({ source, name: it.name }));
      const slots = Array.from({ length: U.irSlotCount() }, (_, i) => ({ slot: i + 1, name: state.irNames.get(i + 1) || '' }));
      return { line: 'listed the cab library', result: { kind: 'cab', slots, library: out } };
    },
    async list_effects(a) {
      const keys = a.slot ? [a.slot] : SLOTS;
      return {
        line: 'listed the effects',
        result: { slots: keys.map((k) => ({ slot: k, title: blockTitle(k), models: state.blocks[k].models.filter((m) => m.name !== 'None').map((m) => ({ name: m.name, category: m.category, params: (m.params || []).map(paramSpec) })) })) },
      };
    },
    async get_slot_usage(a) {
      if (a.scan) {
        if (U.isDirtyNow()) refuseWith(C.errors.unsavedEdits);
        if (busyNow()) refuseWith(C.errors.busy);
        if (!(await U.scanUsage())) refuseWith('The slot usage scan did not start (the pedal did not confirm stopping a preview). Try again.');
      }
      const u = U.usageKnown(), part = U.ui.usage;
      if (a.scan && !u) refuseWith('The slot usage scan stopped ' + (part ? 'after ' + part.scanned + ' of ' + part.total + ' presets' : 'early') + ', so it is not known which slots are in use.');
      // Key "0": the presets that play a capture / cab straight from the library.
      const withLibrary = (slots, lib) => ({ ...slots, ...(lib && lib.length ? { 0: [...lib] } : {}) });
      return {
        line: a.scan ? 'scanned the slot usage (' + (u ? u.scanned : 0) + ' presets)' : 'read the slot usage',
        result: u ? { scanned: true, capture: withLibrary(u.captures, u.library), cab: withLibrary(u.cabs, u.cabLibrary) } : { scanned: false, capture: null, cab: null },
      };
    },

    async apply_tone(a) {
      const plans = [];
      if (a.capture_slot !== undefined) plans.push(planCaptureSlot(a.capture_slot));
      if (a.cab_slot !== undefined) plans.push(planCabSlot(a.cab_slot));
      if (a.amp) plans.push(planAmp(a.amp));
      if (a.gate) plans.push(planGate(a.gate));
      if (a.cab_tone) plans.push(planCabTone(a.cab_tone, a.cab_slot));
      const seen = new Set();
      for (const e of a.effects || []) {
        if (seen.has(e.slot)) refuseWith('effects lists ' + e.slot + ' twice.');
        seen.add(e.slot);
        plans.push(planEffect(e));
      }
      const plan = merge(...plans);
      if (!plan.ops.length) refuseWith('apply_tone got nothing to change.');
      await runOps(plan.ops, async () => { await readBack(); if (a.cab_slot !== undefined) await cabRead(3000); });
      return { line: 'applied a tone: ' + plan.lines.join('; '), result: { changes: plan.lines, preset: currentPreset() } };
    },
    async set_amp(a) {
      const plan = planAmp(a);
      if (!plan.ops.length) refuseWith('Give at least one of gain, bass, mid, treble, level or volume_db.');
      await runOps(plan.ops);
      const amp = { ...Object.fromEntries(AMP.map(([k]) => [k, ampOf(state.amp[k])])), volume_db: round1(state.captureVolumeDb || 0) };
      return { line: plan.lines.join('; '), result: live(plan.lines, { amp }) };
    },
    async set_effect(a) {
      if (a.model === undefined && a.on === undefined) refuseWith('Give model, on, or both.');
      const plan = planEffect(a);
      await runOps(plan.ops);
      const b = state.blocks[a.slot];
      const lines = plan.lines.length ? plan.lines : [b.title + ' unchanged'];
      return { line: lines.join('; '), result: live(lines, { slot: a.slot, model: b.model, on: U.stageEnabled(a.slot) }) };
    },
    async set_effect_param(a) {
      const b = state.blocks[a.slot];
      const p = b.params.find((q) => ci(q.name, a.param));
      if (p && !b.unknownId && isParamDisabled(b, p)) refuseWith(b.title + ' ' + p.name + ' is set by the Sync setting; change Sync first.');
      const plan = planEffect({ slot: a.slot, params: { [a.param]: a.value } });
      await runOps(plan.ops);
      const q = state.blocks[a.slot].params.find((x) => ci(x.name, a.param));
      const out = paramOut(q);
      return { line: plan.lines.join('; '), result: live(plan.lines, { slot: a.slot, param: out.name, value: out.value, ...(out.display ? { display: out.display } : {}) }) };
    },
    async set_gate(a) {
      const plan = planGate(a);
      if (!plan.ops.length) refuseWith('Give on, reduction, or both.');
      await runOps(plan.ops);
      return { line: plan.lines.join('; '), result: live(plan.lines, { gate: { on: U.stageEnabled('gate'), reduction: gateReduction() } }) };
    },
    async set_cab_tone(a) {
      const plan = planCabTone(a);
      if (!plan.ops.length) refuseWith('Give at least one of level_db, high_pass_hz or low_pass_hz.');
      await runOps(plan.ops);
      return { line: plan.lines.join('; '), result: live(plan.lines, { cab: cabTone() }) };
    },
    async use_capture_slot(a) { return useSlot('capture', a); },
    async use_cab_slot(a) { return useSlot('cab', a); },
    async set_tempo(a) {
      const range = U.tempoRange();
      if (a.bpm < range.min || a.bpm > range.max) refuseWith(msg('tempoRange', { min: range.min, max: range.max }));
      if (U.tempoLocked()) refuseWith('An external MIDI clock sets the tempo on the pedal now, so it can\'t be changed here.');
      const bpm = U.clampTempo(a.bpm);   // NanOS 2.3+ keeps one decimal; older firmware takes whole BPM
      const shown = Number.isInteger(bpm) ? String(bpm) : bpm.toFixed(1);
      const lines = ['tempo ' + shown + ' BPM'];
      await runOps([step(lines[0], () => U.setTempo(bpm))]);
      return { line: lines[0], result: live(lines, { bpm }) };
    },
    async select_preset(a) {
      const n = a.number;
      if (n === state.selectedPreset && !U.ui.presetUnknown) return { line: 'preset ' + n + ' is already loaded', result: live(['preset ' + n + ' ' + quote(U.presetName(n)) + ' is already loaded'], { number: n, name: pname(n) }) };
      if (U.isDirtyNow()) {
        U.toast('An assistant asked to load preset ' + n + ': save or discard your edits first.');
        refuseWith(C.errors.unsavedEdits);
      }
      const outcome = await U.goToPreset(n);
      if (outcome === 'unanswered') refuseWith('The pedal did not confirm switching to preset ' + n + '.');
      if (outcome !== 'taken' || state.selectedPreset !== n) refuseWith('The pedal did not switch to preset ' + n + '.');
      const lines = ['loaded preset ' + n + ' ' + quote(U.presetName(n))];
      return { line: lines[0], result: live(lines, { number: n, name: pname(n) }) };
    },
    async discard_edits() {
      const n = state.selectedPreset;
      if (U.ui.presetUnknown) refuseWith(U.presetUnknownWhy());
      if (!(await U.discardNow())) refuseWith('The edits were not discarded for sure: the pedal did not confirm stopping the preview or reloading the preset.');
      // Answer once the editor no longer counts the edits (the pedal's report comes back after the reload): a
      // select_preset right after this would be refused otherwise (hardware session 2026-11-24).
      await waitUntil(() => !U.isDirtyNow(), 3000);
      const lines = ['discarded the edits of preset ' + n + ' ' + quote(U.presetName(n))];
      return { line: lines[0], result: live(lines, { preset: { number: n, name: pname(n) } }) };
    },
    async preview_cab(a) {
      await needLibrary();
      const kind = a.source === 'factory' ? 'irFactory' : 'irUser';
      const it = libItem(state.library[kind], a.name);
      if (!it) refuseWith('No ' + (a.source === 'factory' ? 'factory cab' : 'user IR') + ' named ' + quote(a.name) + ' in the pedal’s library. list_library kind=cab lists them.');
      if (!(await U.startIRPreview({ kind, index: it.index, name: it.name }))) refuseWith('The pedal did not accept the preview of ' + it.name + '.');
      const lines = ['previewing ' + (a.source === 'factory' ? 'cab ' : 'IR ') + quote(it.name)];
      return { line: lines[0], result: live(lines, { audition: { kind: 'cab', name: it.name } }) };
    },
    async stop_preview() {
      const stopped = [];
      if (U.ui.previewing || U.ui.previewBusy) {
        const name = U.ui.previewName;
        if (!(await U.stopCapturePreview())) refuseWith('The pedal did not confirm stopping the Live Preview; it may still be playing.');
        stopped.push('Live Preview ' + quote(name || 'capture'));
      }
      if (U.irAudition.active) {
        const name = U.irAudition.active.name;
        if (!(await U.stopIRPreview())) refuseWith('The pedal did not confirm stopping the cab preview; it may still be playing.');
        stopped.push('cab preview ' + quote(name));
      }
      const lines = [stopped.length ? 'stopped the ' + stopped.join(' and the ') : 'nothing was auditioned'];
      return { line: lines[0], result: live(lines, { stopped: stopped.length > 0 }) };
    },

    async save(_a, ctx) {
      const n = state.selectedPreset;
      if (U.ui.presetUnknown) refuseWith(U.presetUnknownWhy());
      if (!U.isDirtyNow()) refuseWith(msg('nothingToSave', { number: n }));
      const name = U.presetName(n), sound = U.currentSound();
      if (!(await confirmDialog(ctx, { title: 'Save changes to preset ' + n + ' ' + quote(name) + '?', body: 'The preset on the pedal is overwritten with the current sound.', ok: 'Save' }))) cancelled();
      // The pedal may have switched presets (a footswitch) while the dialog was open: never save over another one.
      if (!U.stillOn(sound) || U.ui.presetUnknown) refuseWith('The pedal switched to another preset while the dialog was open, so nothing was saved.');
      const r = await U.doSave(sound);
      if (!r.ok) refuseWith(r.text);
      return { line: 'saved preset ' + n + ' ' + quote(U.presetName(n)), result: { saved: true, number: n, name: U.presetName(n) } };
    },
    async save_as(a, ctx) {
      if (new TextEncoder().encode(a.name.trim()).length > 64) refuseWith('name is too long for the pedal (at most 64 bytes).');
      if (a.name.trim().length < 4) refuseWith('name must have at least 4 characters.');
      await opensDialog();
      const r = await U.doSaveAs(a.number, { name: a.name, asked: ctx.asked });
      if (r && r.cancelled) cancelled();
      if (!r || r.error) refuseWith((r && r.error) || 'The preset was not saved.');
      return { line: 'saved as preset ' + r.number + ' ' + quote(r.name), result: { sent: true, number: r.number, name: r.name } };
    },
    async rename(a, ctx) {
      await opensDialog();
      const r = await U.doRename({ name: a.name, asked: ctx.asked });
      if (r && r.cancelled) cancelled();
      if (!r || r.error) refuseWith((r && r.error) || 'The preset was not renamed.');
      return { line: 'renamed preset ' + r.number + ' to ' + quote(r.name), result: { renamed: true, number: r.number, name: r.name } };
    },
    async load_capture_into_slot(a, ctx) { return loadIntoSlot('capture', a, ctx); },
    async load_cab_into_slot(a, ctx) { return loadIntoSlot('cab', a, ctx); },
    async set_cab_mic(a, ctx) {
      if (a.mic === undefined && a.position === undefined) refuseWith('Give mic, position, or both.');
      if (!U.stageEnabled('cab')) refuseWith('The cab is bypassed: switch it on first (use_cab_slot on=true).');
      if (!U.selectedIRIsFactory()) refuseWith('The preset plays a user IR, which has no mic. Mics are for the factory cabs.');
      if (U.irAuditioning()) refuseWith('Stop the cab preview first (stop_preview).');
      // The mic write names the cab's place in the library: read the library first if that place isn't known yet.
      if (!state.library.loaded && !Number.isInteger(state.cabIR.libraryIndex)) await needLibrary();
      const mics = cabMics();
      let mic = state.cabIR.mic;
      if (a.mic !== undefined) {
        mic = mics.find((m) => ci(m, a.mic));
        if (!mic) refuseWith('mic must be one of ' + mics.join(', ') + '.');
      }
      const position = a.position !== undefined ? a.position : Number(state.cabIR.position);
      const oldMic = state.cabIR.mic, oldPos = Number(state.cabIR.position);
      if (ci(mic, oldMic) && position === oldPos && !NanoLive.edits.open('mic')) return { line: 'the cab mic is already ' + mic + ', position ' + position, result: { mic: oldMic, position: oldPos } };
      const slot = U.activeIRSlot();
      const cabName = state.currentIR.shortName;
      const ok = await confirmDialog(ctx, {
        title: slot ? 'Change the mic of cab slot ' + slot + '?' : 'Change the mic of the cab?',
        body: oldMic + ', position ' + oldPos + ' → ' + mic + ', position ' + position + '. The mic is stored in the cab slot, so it changes for every preset that uses ' + (slot ? 'slot ' + slot : 'this cab') + '.',
        ok: 'Change',
      });
      if (!ok) cancelled();
      if (presetMoved() || U.activeIRSlot() !== slot || !ci(state.currentIR.shortName, cabName) || !U.selectedIRIsFactory() || U.irAuditioning()) refuseWith('The preset or its cab changed while the dialog was open, so the mic was not changed.');
      await runOps([step('cab mic ' + mic + ', position ' + position, () => setCabIRMicPosition(mic, position))]);
      return { line: 'cab mic ' + state.cabIR.mic + ', position ' + state.cabIR.position, result: { mic: state.cabIR.mic, position: Number(state.cabIR.position) } };
    },
    async assign_footswitch(a, ctx) {
      const f = U.FOOTSWITCHES.find((x) => x.label === a.footswitch);
      const n = a.preset;
      await footswitchesRead();
      const link = U.ui.links, now = fsPreset(f.key);
      if (now === n) return { line: 'footswitch ' + f.label + ' already loads preset ' + n, result: { assigned: true, footswitch: f.label, preset: n } };
      const ok = await confirmDialog(ctx, {
        title: 'Assign preset ' + n + ' ' + quote(U.presetName(n)) + ' to footswitch ' + f.label + '?',
        body: now ? 'Footswitch ' + f.label + ' loads preset ' + now + ' ' + quote(U.presetName(now)) + ' now.' : 'Footswitch ' + f.label + ' has no preset now.',
        ok: 'Assign',
      });
      if (!ok) cancelled();
      let saidNo = false, problem = '';
      const done = await U.assignFootswitch(f.key, n - 1, { link, onCancel: () => { saidNo = true; }, onProblem: (why) => { problem = why; } });
      if (saidNo) cancelled();
      if (!done) refuseWith(problem || 'The footswitch was not assigned.');
      return { line: 'assigned preset ' + n + ' to footswitch ' + f.label, result: { assigned: true, footswitch: f.label, preset: n } };
    },

    async cloud_search(a) {
      const page = a.page || 1;
      let r;
      if (U.ui.demo) r = demoSearch(a.query, page);
      else {
        if (!bridge) refuseWith('Cortex Cloud is only available in the desktop app.');
        const got = await bridge.cloud('search', { query: a.query, page });
        if (!got || !got.ok) refuseWith((got && got.error) || 'The Cortex Cloud search did not answer.');
        r = got.result;
      }
      if (state.connected && !state.library.loaded) { try { await U.ensureLibrary(); } catch { /* onPedal stays unknown */ } }
      const results = (r.results || []).map((x) => { const { hash, ...rest } = x; return { ...rest, onPedal: onPedalOf(x) }; });
      return { line: 'searched Cortex Cloud for ' + quote(a.query) + ' (' + results.length + (results.length === 1 ? ' result)' : ' results)'), result: { query: a.query, page, pages: r.pages, total: r.total, results } };
    },
    async cloud_open(a) {
      if (!bridge) refuseWith('Cortex Cloud is only available in the desktop app.');
      const r = await bridge.cloud('open', { id: a.product_id });
      if (!r || !r.ok) refuseWith('The editor could not open that capture in the Cortex Cloud tab.');
      return { line: 'opened a Cortex Cloud capture page', result: { opened: true, product_id: a.product_id.toLowerCase() } };
    },
    async cloud_preview(a) {
      if (!state.connected) refuseWith(C.errors.notConnected);
      if (busyNow()) refuseWith(C.errors.busy);
      const bundle = await cloudBundle(a.product_id);
      if (!state.connected) refuseWith(C.errors.notConnected);
      if (busyNow()) refuseWith(C.errors.busy);   // the download took a while: check again
      const name = (bundle.meta && bundle.meta.name) || 'capture';
      if (!(await U.receivePreview(bundle))) refuseWith(U.ui.lastPreviewError || 'The pedal refused the Live Preview.');
      const lines = ['Live Preview of ' + quote(name)];
      return { line: lines[0], result: live(lines, { audition: { kind: 'capture', name } }) };
    },
    async cloud_send(a, ctx) {
      if (!state.connected) refuseWith(C.errors.notConnected);
      const bundle = await cloudBundle(a.product_id);
      if (!state.connected) refuseWith(C.errors.notConnected);
      if (busyNow()) refuseWith(C.errors.busy);   // the download took a while: check again
      await opensDialog();
      // askToLoad: false: no "Load … into a slot now?" afterwards; the assistant calls load_capture_into_slot.
      const outcome = await new Promise((resolve) => {
        Promise.resolve().then(() => U.receiveCapture(bundle, { asked: ctx.asked, done: resolve, askToLoad: false }))
          .then(() => resolve({ error: 'The capture was not sent.' }), (err) => resolve({ error: 'The capture was not sent: ' + ((err && err.message) || err) }));
      });
      if (outcome.cancelled) cancelled();
      if (!outcome.sent) refuseWith(outcome.error || 'The capture was not sent.');
      return { line: 'sent ' + quote(outcome.name) + ' to the pedal’s library', result: { sent: true, name: outcome.name } };
    },

    async export_current_preset(a, ctx) {
      // Honour connection + preset pinned BEFORE any await (never re-pin to a newer preset/connection).
      const pinnedLink = ctx && ctx.pinnedLink !== undefined ? ctx.pinnedLink : U.ui.links;
      const pinnedSound = (ctx && ctx.pinnedSound) || U.currentSound();
      await presetRead({ cab: true });
      if (!state.connected || U.ui.links !== pinnedLink) refuseWith('The connection to the pedal changed before export started.');
      if (!U.stillOn(pinnedSound)) refuseWith('The pedal switched to another preset before export started.');
      const exp = await U.exportCurrentPresetData({
        includeRaw: a.include_raw !== false,
        includeExpression: a.include_expression !== false,
        meta: a.meta || null,
        pinnedLink,
        pinnedSound,
      });
      if (!exp || !exp.ok) refuseWith((exp && exp.error) || 'Could not export the current preset.');
      const warnings = [
        ...(exp.notices || []),
        ...(exp.warnings || []).map((w) => (w.path ? w.path + ': ' : '') + w.message),
      ];
      const summary = 'exported preset ' + exp.number + ' ' + quote(exp.name);
      return {
        line: summary,
        result: {
          summary,
          preset: exp.data,
          warnings,
          unread_slots: exp.unreadSlots || [],
          incomplete: Array.isArray(exp.data.preset.incomplete) ? [...exp.data.preset.incomplete] : [],
        },
      };
    },

    async inspect_preset(a) {
      const hasPreset = a.preset !== undefined;
      const hasId = a.library_id !== undefined;
      if (hasPreset === hasId) refuseWith(hasPreset ? 'Give either preset or library_id, not both.' : 'Give either preset or library_id.');
      const format = await U.ensurePresetFormat();
      let sourceObj = a.preset;
      let label = 'inline preset';
      if (hasId) {
        const lib = needNanoLibrary();
        const got = await lib.get({ library_id: a.library_id, include_raw: true });
        if (!got || !got.ok) refuseWith((got && got.error) || 'Could not read library preset ' + quote(a.library_id) + '.');
        sourceObj = got.preset;
        label = 'library preset ' + quote(got.name || a.library_id);
      }
      let json;
      try { json = JSON.stringify(sourceObj); } catch { refuseWith('preset must be plain JSON data.'); }
      const validated = NanoPresetIO.validatePresetFile(json, format.checker);
      if (!validated.ok) {
        return {
          line: 'inspected ' + label + ' (' + validated.errors.length + ' error' + (validated.errors.length === 1 ? '' : 's') + ')',
          result: {
            ok: false,
            format_version: (sourceObj && typeof sourceObj.formatVersion === 'string') ? sourceObj.formatVersion : null,
            summary: null,
            errors: validated.errors,
            warnings: validated.warnings,
            pedal_check: null,
          },
        };
      }

      const p = validated.preset;
      const numVal = (entry, spec) => {
        if (!entry) return null;
        if (entry.value !== undefined && entry.value !== null) return entry.value;
        if (entry.raw !== undefined && spec) {
          const shown = spec.shown(entry.raw);
          return typeof shown === 'number' ? round1(shown) : shown;
        }
        return null;
      };
      const gateRed = p.gate.reduction;
      const gatePct = gateRed.value !== undefined ? gateRed.value
        : (gateRed.raw >= 108 && gateRed.raw <= 208 ? gateRed.raw - 108 : null);
      const summary = {
        name: p.name,
        tempo_bpm: p.tempo.value,
        amp: {
          gain: numVal(p.amp.gain, format.checker.controls.knob),
          bass: numVal(p.amp.bass, format.checker.controls.knob),
          mid: numVal(p.amp.mid, format.checker.controls.knob),
          treble: numVal(p.amp.treble, format.checker.controls.knob),
          level: numVal(p.amp.level, format.checker.controls.knob),
          volume_db: numVal(p.capture.volume, format.checker.controls.volume),
        },
        capture: {
          on: Boolean(p.capture.on),
          source: p.capture.source,
          name: p.capture.name || null,
          hash: p.capture.hash || null,
          cloudId: p.capture.cloudId || null,
        },
        cab: {
          on: Boolean(p.cab.on),
          source: p.cab.source,
          name: p.cab.name || null,
          mic: p.cab.mic || null,
          position: p.cab.position || null,
          has_wav: Boolean(p.cab.wav),
        },
        gate: {
          on: Boolean(p.gate.on),
          reduction_percent: gatePct,
          raw: gateRed.raw !== undefined ? gateRed.raw : null,
        },
        effects: SLOTS.filter((s) => Boolean(p.effects[s])).map((s) => {
          const fx = p.effects[s];
          return {
            slot: s,
            model: fx.model || null,
            ...(fx.id !== undefined && fx.id !== null ? { id: fx.id } : {}),
            on: Boolean(fx.on),
            unread: Boolean(fx.unread),
          };
        }),
        expression_count: p.expression
          ? Object.keys(p.expression.sweeps || {}).length + Object.keys(p.expression.switches || {}).length
          : 0,
        incomplete: Array.isArray(p.incomplete) ? [...p.incomplete] : [],
      };

      let pedalCheck = null;
      if (state.connected && !U.pedalUnread()) {
        if (!state.library.loaded) { try { await U.ensureLibrary(); } catch { /* inspect still succeeds */ } }
        const snap = U.buildPedalSnapshot();
        const plan = NanoPresetIO.planImport({ preset: p, pedal: snap, effects: format.effects, formatWarnings: validated.warnings });
        const wantHash = p.capture.hash ? String(p.capture.hash).trim().toLowerCase() : null;
        const wantCapName = p.capture.name ? String(p.capture.name).trim() : '';
        const findCapIn = (list) => (list || []).find((it) => (wantHash && it.hash && ci(it.hash, wantHash)) || (wantCapName && ci(it.name, wantCapName)));
        const capFac = findCapIn(snap.libraryFactory);
        const capUsr = capFac ? null : findCapIn(snap.libraryUser);
        const capLib = capFac || capUsr || null;
        const capByHash = Boolean(capLib && wantHash && capLib.hash && ci(capLib.hash, wantHash));

        const wantCabName = p.cab.name ? String(p.cab.name).trim() : '';
        const cabFac = wantCabName ? (snap.irFactory || []).find((it) => ci(it.name, wantCabName)) : null;
        const cabUsr = !cabFac && wantCabName ? (snap.irUser || []).find((it) => ci(it.name, wantCabName)) : null;
        const cabLib = cabFac || cabUsr || null;

        pedalCheck = {
          connected: true,
          capture: {
            found: plan.capture.action === 'select-slot' || plan.capture.action === 'select-then-bypass' || Boolean(capLib),
            match_by: plan.capture.matchedBy || (capLib ? (capByHash ? 'hash' : 'name') : 'none'),
            slot: plan.capture.slot || null,
            in_library: Boolean(capLib),
            source: capFac ? 'factory' : capUsr ? 'user' : null,
          },
          cab: {
            found: plan.cab.action === 'select-slot' || plan.cab.action === 'select-then-bypass' || Boolean(cabLib),
            slot: plan.cab.slot || null,
            in_library: Boolean(cabLib),
            source: cabFac ? 'factory' : cabUsr ? 'user' : null,
            mic_differs: Boolean(plan.cab.micChange),
          },
          unknown_effects: SLOTS.filter((s) => plan.effects[s] && plan.effects[s].action === 'skip-newer').map((s) => ({ slot: s, id: plan.effects[s].id })),
          shared_slot_impact: {
            capture_slot_users: plan.capture.slot ? usersOf('capture', plan.capture.slot) : null,
            cab_slot_users: plan.cab.slot ? usersOf('cab', plan.cab.slot) : null,
          },
        };
      }

      return {
        line: 'inspected preset ' + quote(p.name),
        result: {
          ok: true,
          format_version: validated.data.formatVersion,
          summary,
          errors: [],
          warnings: validated.warnings,
          pedal_check: pedalCheck,
        },
      };
    },

    async import_preset(a, ctx) {
      const hasPreset = a.preset !== undefined;
      const hasId = a.library_id !== undefined;
      if (hasPreset === hasId) refuseWith(hasPreset ? 'Give either preset or library_id, not both.' : 'Give either preset or library_id.');

      // Pin connection + preset identity BEFORE ANY async lookup (format load or library get) and never re-pin!
      const pinnedLink = ctx && ctx.pinnedLink !== undefined ? ctx.pinnedLink : U.ui.links;
      const pinnedSound = (ctx && ctx.pinnedSound) || U.currentSound();
      const assertPinned = (phase) => {
        if (!state.connected || U.ui.links !== pinnedLink) refuseWith('The connection to the pedal was lost ' + phase + ', so nothing was sent.');
        if (!U.stillOn(pinnedSound) || presetMoved()) refuseWith('The pedal switched to another preset ' + phase + ', so nothing was sent.');
      };

      const format = await U.ensurePresetFormat();
      assertPinned('while loading preset format');
      let sourceObj = a.preset;
      if (hasId) {
        const lib = needNanoLibrary();
        const got = await lib.get({ library_id: a.library_id, include_raw: true });
        assertPinned('while loading the preset from the local library');
        if (!got || !got.ok) refuseWith((got && got.error) || 'Could not read library preset ' + quote(a.library_id) + '.');
        sourceObj = got.preset;
      }
      let json;
      try { json = JSON.stringify(sourceObj); } catch { refuseWith('preset must be plain JSON data.'); }
      const validated = NanoPresetIO.validatePresetFile(json, format.checker);
      if (!validated.ok) {
        refuseWith('Preset validation failed: ' + validated.errors.map((e) => (e.path ? e.path + ': ' : '') + e.message).join(' '));
      }

      const missingCapture = a.missing_capture === 'off' ? 'bypass' : 'keep';
      const missingCab = a.missing_cab === 'off' ? 'bypass' : 'keep';
      const applyExpression = Boolean(a.apply_expression);   // defaults to false (Decision #4)

      const res = await U.runAgentImport({
        validated,
        options: { missingCapture, missingCab, applyExpression },
        pinnedLink,
        pinnedSound,
        confirm: async ({ plan, sound, pinnedLabel }) => {
          await opensDialog();
          const el = U.el;
          const nodes = [
            el('p', {
              text: 'Apply ' + quote(plan.preset.name) + ' to Preset ' + sound.n + ' · ' + quote(pinnedLabel)
                + ' as unsaved live edits. Nothing is saved on the pedal until you click Save.',
            }),
          ];
          if (U.isDirtyNow()) {
            nodes.push(el('p', { class: 'note', text: 'Preset ' + sound.n + ' currently has unsaved edits; importing will replace them.' }));
          }

          // Loudness jump notices so the user explicitly sees and confirms real numbers before applying.
          const loudNotices = [];
          const curLevel = ampOf(state.amp.level), nextLevel = round1(plan.amp.level / 25.5);
          if (nextLevel > curLevel + C.safety.ampLevelStep + EPS) {
            loudNotices.push('Amp Level rises from ' + curLevel.toFixed(1) + ' to ' + nextLevel.toFixed(1) + '.');
          }
          const curVol = round1(state.captureVolumeDb || 0), nextVol = round1(plan.capture.volumeDb);
          if (nextVol > curVol + C.safety.captureVolumeDbStep + EPS || (nextVol > C.safety.captureVolumeDbMax + EPS && nextVol > curVol + EPS)) {
            loudNotices.push('Capture volume rises from ' + fmtDb(curVol) + ' to ' + fmtDb(nextVol) + '.');
          }
          if (U.cabTone.known('level') && plan.cab.tone) {
            const curCab = round1(state.cabIR.levelDb), nextCab = round1(plan.cab.tone.levelDb);
            if (nextCab > curCab + C.safety.cabLevelDbStep + EPS || (nextCab > C.safety.cabLevelDbMax + EPS && nextCab > curCab + EPS)) {
              loudNotices.push('Cab level rises from ' + fmtDb(curCab) + ' to ' + fmtDb(nextCab) + '.');
            }
          }
          if (loudNotices.length) {
            nodes.push(el('div', { class: 'preset-io-section', dataset: { fk: 'agent-import-loudness' } },
              el('h4', { text: 'Loudness change' }),
              el('ul', { class: 'preset-io-list warn' }, ...loudNotices.map((m) => el('li', { text: m })))));
          }

          const notes = [];
          if (plan.capture.action === 'missing') {
            notes.push(plan.capture.message + (missingCapture === 'bypass' ? ' Capture will be switched off.' : ' The current capture will be kept.'));
          }
          if (plan.cab.action === 'missing') {
            notes.push(plan.cab.message + (missingCab === 'bypass' ? ' Cab / IR will be switched off.' : ' The current cab / IR will be kept.'));
          }
          if (plan.cab.micChange) {
            notes.push('Shared cab slot ' + plan.cab.micChange.slot + ' microphone will NOT be changed by import_preset (use set_cab_mic separately if wanted).');
          }
          if (plan.expression && plan.expression.action === 'apply') {
            notes.push(applyExpression
              ? 'Expression pedal assignments from the preset will be applied as live edits.'
              : 'Expression pedal assignments in this preset will not be applied (apply_expression is off).');
          }
          for (const w of plan.warnings || []) notes.push(w);
          for (const s of plan.skipped || []) notes.push(s);
          if (notes.length) {
            nodes.push(el('div', { class: 'preset-io-section', dataset: { fk: 'agent-import-notes' } },
              el('h4', { text: 'Notes & warnings' }),
              el('ul', { class: 'preset-io-list warn' }, ...notes.map((m) => el('li', { text: m })))));
          }

          const choice = await U.modal({
            title: 'Apply ' + quote(plan.preset.name) + ' to preset ' + sound.n + ' as unsaved edits?',
            asked: ctx.asked,
            wide: true,
            content: el('div', { dataset: { fk: 'agent-import-modal' } }, ...nodes),
            buttons: [{ id: 'cancel', label: 'Cancel' }, { id: 'ok', label: 'Apply as live edits', primary: true }],
          });
          U.render();
          return choice === 'ok';
        },
      });

      if (res && res.canceled) cancelled();
      if (!res || !res.ok) {
        refuseWith((res && res.error) || (res && res.message) || 'Could not import preset.');
      }
      // Never report applied:true when read-back verification was absent or failed completely!
      if (!res.readBackOk) {
        refuseWith('Could not verify the imported preset on the pedal (no fresh read-back reply). '
          + res.applied.length + ' step(s) were sent and ' + res.failed.length + ' failed; read the current preset to check its state.');
      }

      const skippedSlots = SLOTS.filter((s) => {
        const fx = res.plan && res.plan.effects && res.plan.effects[s];
        return Boolean(fx && (fx.action === 'skip-newer' || fx.unread));
      });
      const verified = Boolean(res.verified);
      const appliedAll = verified && res.failed.length === 0 && res.diffs.length === 0;
      return {
        line: (appliedAll ? 'imported ' : 'partially imported ') + quote(res.presetName) + ' onto preset ' + res.sound.n + ' as unsaved edits',
        result: {
          applied: appliedAll,
          verified,
          ...(appliedAll ? {} : { partial: res.applied.length > 0 }),
          number: res.sound.n,
          name: res.presetName,
          unsaved: Boolean(res.applied.length > 0),
          skipped_slots: skippedSlots,
          skipped: res.skipped || [],
          failed: res.failed || [],
          diffs: res.diffs || [],
          missing: {
            capture: res.plan.capture.action === 'missing' ? (missingCapture === 'bypass' ? 'off' : 'kept') : null,
            cab: res.plan.cab.action === 'missing' ? (missingCab === 'bypass' ? 'off' : 'kept') : null,
          },
          preset: currentPreset(),
        },
      };
    },

    async list_library_presets(a) {
      const lib = needNanoLibrary();
      const res = await lib.list({
        limit: a.limit,
        offset: a.offset,
        sort: a.sort,
      });
      if (!res || !res.ok) refuseWith((res && res.error) || 'Could not list presets in the local library.');
      return {
        line: 'listed local library (' + res.total + ' preset' + (res.total === 1 ? '' : 's') + ')',
        result: {
          total: res.total,
          offset: res.offset,
          limit: res.limit,
          library_ready: Boolean(res.library_ready),
          presets: res.presets,
        },
      };
    },

    async get_library_preset(a) {
      const lib = needNanoLibrary();
      const res = await lib.get({
        library_id: a.library_id,
        include_raw: a.include_raw !== false,
      });
      if (!res || !res.ok) refuseWith((res && res.error) || 'Could not read preset ' + quote(a.library_id) + ' from the local library.');
      return {
        line: 'read local library preset ' + quote(res.name) + ' (' + res.id + ')',
        result: {
          id: res.id,
          name: res.name,
          tags: res.tags,
          folder: res.folder,
          favorite: res.favorite,
          notes: res.notes,
          added_at: res.added_at,
          updated_at: res.updated_at,
          has_local_ir: res.has_local_ir,
          preset: res.preset,
          warnings: res.warnings,
        },
      };
    },

    async search_library_presets(a) {
      const lib = needNanoLibrary();
      const res = await lib.search(a);
      if (!res || !res.ok) refuseWith((res && res.error) || 'Could not search the local library.');
      return {
        line: 'searched local library (' + res.total + ' match' + (res.total === 1 ? '' : 'es') + ')',
        result: {
          total: res.total,
          offset: res.offset,
          limit: res.limit,
          library_ready: Boolean(res.library_ready),
          presets: res.presets,
        },
      };
    },

    async save_preset_to_library(a, ctx) {
      const fromCurrent = a.from_current === true;
      const hasPreset = a.preset !== undefined;
      if (fromCurrent && hasPreset) refuseWith('Give either from_current: true or preset, not both.');
      if (!fromCurrent && !hasPreset) refuseWith('Give either from_current: true or preset.');

      const lib = needNanoLibrary();
      let presetDoc = a.preset;
      const extraWarnings = [];
      if (fromCurrent) {
        const pinnedLink = ctx && ctx.pinnedLink !== undefined ? ctx.pinnedLink : U.ui.links;
        const pinnedSound = (ctx && ctx.pinnedSound) || U.currentSound();
        await presetRead({ cab: true });
        if (!state.connected || U.ui.links !== pinnedLink) refuseWith('The connection to the pedal changed before export started.');
        if (!U.stillOn(pinnedSound)) refuseWith('The pedal switched to another preset before export started.');
        const exp = await U.exportCurrentPresetData({ includeRaw: true, includeExpression: true, pinnedLink, pinnedSound });
        if (!exp || !exp.ok) refuseWith((exp && exp.error) || 'Could not export the current preset.');
        presetDoc = exp.data;
        for (const n of exp.notices || []) extraWarnings.push(n);
      }
      const saved = await lib.save({
        preset: presetDoc,
        name: a.name,
        tags: a.tags,
        folder: a.folder,
        notes: a.notes,
        favorite: a.favorite,
      });
      if (!saved || !saved.ok) refuseWith((saved && saved.error) || 'Could not save preset to the local library.');
      return {
        line: 'saved ' + quote(saved.name) + ' to local library (' + saved.id + ')',
        result: {
          saved: true,
          id: saved.id,
          name: saved.name,
          tags: saved.tags,
          folder: saved.folder,
          warnings: [...extraWarnings, ...(saved.warnings || [])],
        },
      };
    },
  };

  function needNanoLibrary() {
    if (!window.nanoLibrary) refuseWith('The local preset library is only available in the desktop app.');
    return window.nanoLibrary;
  }

  async function useSlot(kind, a) {
    const key = kind === 'capture' ? 'capture' : 'cab';
    if (a.slot === undefined && a.on === undefined) refuseWith('Give slot, on, or both.');
    if (a.slot !== undefined && a.on === false) refuseWith(msg('slotOrOff'));
    const plan = a.slot !== undefined ? (kind === 'capture' ? planCaptureSlot(a.slot, 'slot') : planCabSlot(a.slot, 'slot'))
      : { lines: [key + (a.on ? ' on' : ' off')], ops: [step(key + (a.on ? ' on' : ' off'), () => U.setStageOn(key, a.on))] };
    await runOps(plan.ops);
    const slot = kind === 'capture' ? U.activeCaptureSlot() : U.activeIRSlot();
    const name = kind === 'capture' ? (state.currentCapture.name || '') : (state.currentIR.shortName || '');
    return { line: plan.lines.join('; '), result: live(plan.lines, { [key]: { on: U.stageEnabled(key), slot: slot || null, name } }) };
  }

  async function loadIntoSlot(kind, a, ctx) {
    await needLibrary();
    const isCap = kind === 'capture';
    const libKind = isCap ? (a.source === 'factory' ? 'factory' : 'user') : (a.source === 'factory' ? 'irFactory' : 'irUser');
    const it = libItem(state.library[libKind], a.name);
    if (!it) refuseWith('No ' + a.source + ' ' + (isCap ? 'capture' : 'cab or IR') + ' named ' + quote(a.name) + ' in the pedal’s library. list_library kind=' + (isCap ? 'capture' : 'cab') + ' lists them.');
    const count = isCap ? U.captureSlotCount() : U.irSlotCount();
    if (a.slot > count) refuseWith('slot must be between 1 and ' + count + ' (the ' + (isCap ? 'capture' : 'cab/IR') + ' slots on this pedal).');
    const holds = (isCap ? state.captureNames : state.irNames).get(a.slot) || '';
    const users = usersOf(isCap ? 'capture' : 'cab', a.slot);
    const word = isCap ? 'capture slot ' : 'cab slot ';
    const ok = await confirmDialog(ctx, {
      title: 'Load ' + quote(it.name) + ' into ' + word + a.slot + '?',
      body: (holds ? 'Slot ' + a.slot + ' holds ' + quote(holds) + ' now. ' : '')
        + (users === null ? 'Which presets use it is not known. ' : users.length ? 'At the last slot usage scan it was used by preset' + (users.length === 1 ? ' ' : 's ') + users.join(', ') + '. ' : 'No preset used it at the last slot usage scan. ')
        + 'Every preset that uses this slot plays the new ' + (isCap ? 'capture' : 'cab') + '.',
      ok: 'Load',
    });
    if (!ok) cancelled();
    const got = await U.loadFromLibrary(kind, { kind: libKind, index: it.index, name: it.name }, a.slot);
    if (got !== a.slot) refuseWith('The pedal did not confirm loading ' + it.name + ' into slot ' + a.slot + '.');
    return { line: 'loaded ' + quote(it.name) + ' into ' + word + a.slot, result: { loaded: true, slot: a.slot, name: it.name } };
  }

  // ------------------------------------------------------------------ running a call
  // One at a time (the shell already sends them one by one; this keeps it so if a reply is late).
  let chain = Promise.resolve();
  // An edit is for the preset the pedal was on when the call was made, which may be a while before its turn. The shell
  // queues calls too: it announces each one (onArrived) as it comes in. A preset change of the assistant's own, in a call
  // before this one, is what it meant: `ownMove` is the token after the last of those.
  let ownMove = 0;
  const arrivals = new Map();   // the shell's number of a call → { token, link } when it came in
  function run(tool, args, client) {
    const at = NanoLive.presetToken();
    const atLink = U.ui.links;
    const job = chain.then(() => runOne(tool, args, client, at, atLink));
    chain = job.catch(() => {});
    return job;
  }
  async function runOne(tool, argsIn, client, at, atLink = U.ui.links) {
    await contractReady();
    const args = argsIn && typeof argsIn === 'object' && !Array.isArray(argsIn) ? argsIn : {};
    const refuse = (msg) => { say('refused ' + tool + ': ' + msg); return { ok: false, error: msg }; };
    const def = C.tools.get(tool);
    if (!def) return refuse('Unknown tool: ' + tool + '.');
    const bad = validate(def.inputSchema, args, '', tool);
    if (bad) return refuse(bad);
    const pedalNeeded = needsPedal(tool, args);
    if (pedalNeeded && !state.connected) return refuse(C.errors.notConnected);
    if (pedalNeeded && (def.kind === 'live' || def.kind === 'confirm') && busyNow()) return refuse(C.errors.busy);
    const pinnedLink = atLink !== undefined ? atLink : U.ui.links;
    const pinnedSound = pedalNeeded ? U.currentSound() : null;
    const ctx = { client, asked: msg('askedBy', { client: client || C.clients.fallback }), pinnedLink, pinnedSound };
    const disarm = def.kind === 'confirm' ? armDeadline() : () => {};
    try {
      if (pedalNeeded) {
        if (U.ui.links !== pinnedLink) refuseWith('The connection to the pedal changed before the call started.');
        await pedalRead();
        if (U.ui.links !== pinnedLink) refuseWith('The connection to the pedal changed while waiting for the pedal.');
      }
      if (EDITS.has(tool)) {
        boundTo = at === null ? null : Math.max(at, ownMove);
        await presetRead({ cab: tool === 'set_cab_mic' || tool === 'import_preset' });   // the mic comes with the cab's level
        if (tool === 'set_cab_tone' || args.cab_tone) await cabRead();
        if (U.ui.links !== pinnedLink) refusePartly('The connection to the pedal changed after this was asked.', [], []);
        if (presetMoved()) refusePartly(MOVED, [], []);
        if (boundTo === null) boundTo = NanoLive.presetToken();
        ctx.pinnedSound = U.currentSound();
      }
      const r = await TOOLS[tool](args, ctx);
      if (OWN_MOVES.has(tool) && (r.result.preset || r.result).number === state.selectedPreset) ownMove = NanoLive.presetToken() || 0;
      say(r.line);
      return { ok: true, result: r.result };
    } catch (err) {
      if (err === CANCELLED) { say(tool + ' cancelled in the editor'); return { ok: false, error: C.errors.cancelled }; }
      if (err instanceof Refusal) return refuse(err.message);
      return refuse('The editor hit an error: ' + ((err && err.message) || err));
    } finally { disarm(); boundTo = null; }
  }
  let current = null;   // the call being run: { id }
  if (bridge && bridge.onArrived) bridge.onArrived((n) => arrivals.set(n, { token: NanoLive.presetToken(), link: U.ui.links }));
  if (bridge) bridge.onCall((call) => {
    const c = call && typeof call === 'object' ? call : {};
    const arrival = arrivals.has(c.arrival) ? arrivals.get(c.arrival) : { token: NanoLive.presetToken(), link: U.ui.links };
    for (const n of arrivals.keys()) if (n <= c.arrival) arrivals.delete(n);   // calls come in order
    const job = chain.then(() => { current = { id: Number(c.id) }; return runOne(String(c.tool || ''), c.args, c.client ? String(c.client) : null, arrival.token, arrival.link); });
    chain = job.catch(() => {}).then(() => { current = null; });
    job.then((answer) => bridge.reply(c.id, answer));
  });

  // ------------------------------------------------------------------ what the user sees
  // One switch, Settings → General → AI assistants (off by default). While it is off nothing AI shows: no status, no
  // buttons, no indicator, no toast (and the shell does not listen). While it is on, General shows under it the status
  // line, Add to Claude Desktop…, Add to ChatGPT… and a line pointing to the manual for other assistants.
  let lastStatus = { on: false, phase: 'off', clients: [], text: '', setup: null };
  const pill = document.getElementById('agentPill');   // a label, not a button
  let page = null;   // the open Settings rows' live parts
  function applyStatus(st) {
    if (!st || typeof st !== 'object') return;
    lastStatus = st;
    const clients = st.on ? st.clients || [] : [];
    if (pill) {
      pill.hidden = !clients.length;
      pill.title = clients.length ? msg('statusConnected', { clients: clients.join(', ') }) : '';
    }
    if (page && !page.alive()) page = null;
    if (page) page.update();
  }
  // An open assistant confirmation, cancelled the way the user's Cancel would. → true if there was one.
  function cancelAssistantDialog() {
    const bg = [...document.querySelectorAll('.modal-bg')].find((b) => b.querySelector('.modal-asked'));
    const cancel = bg && bg.querySelector('.modal .row button');
    if (cancel) cancel.click();
    return !!cancel;
  }
  // Dialog deadline: an assistant's confirmation closes by itself as cancelled after 9 minutes (the helper gives up at
  // 10), with a toast, so a late click never acts on a request the assistant was already told failed. The UX test
  // shortens it (demo mode only).
  let dialogDeadlineMs = 9 * 60 * 1000;
  function armDeadline() {
    let poll = null;
    const expire = () => { if (cancelAssistantDialog()) { U.toast(C.messages.dialogExpired); say('a confirmation expired before an answer'); } };
    const timer = setTimeout(() => { expire(); poll = setInterval(expire, 250); }, dialogDeadlineMs);
    return () => { clearTimeout(timer); clearInterval(poll); };
  }
  if (bridge) {
    bridge.onStatus(applyStatus);
    bridge.onConnected((label) => { contractReady().then(() => lastStatus.on && U.toast(msg('connected', { client: label || C.clients.fallback }))); });
    // The shell gave up on a call (its assistant went away, or AI assistants were turned off): an open assistant
    // confirmation is cancelled the way the user's Cancel would.
    bridge.onCancel((id) => { if (current && current.id === id) cancelAssistantDialog(); });
    bridge.status().then(applyStatus).catch(() => {});
    contractReady();
  }

  // "Add to …": shows what it will write and where, and asks first (inline, since Settings is already a dialog).
  function addRow(fk, label, intro, preview, add, done) {
    const el = U.el;
    const note = el('p', { class: 'set-note', dataset: { fk: fk + '-note' }, hidden: true });
    const confirm = el('div', { class: 'ai-confirm', dataset: { fk: fk + '-confirm' }, hidden: true });
    const btn = el('button', { class: 'btn small', dataset: { fk }, onclick: () => {
      confirm.replaceChildren(
        el('p', { class: 'set-note', text: intro() }),
        el('pre', { class: 'ai-code', dataset: { fk: fk + '-entry' }, text: preview() }),
        el('div', { class: 'ai-confirm-row' },
          el('button', { class: 'btn small', dataset: { fk: fk + '-cancel' }, onclick: () => { confirm.hidden = true; btn.disabled = false; } }, 'Cancel'),
          el('button', { class: 'btn small primary', dataset: { fk: fk + '-confirm-add' }, onclick: async () => {
            const r = await add().catch((err) => ({ ok: false, error: err.message }));
            confirm.hidden = true; btn.disabled = false;
            note.hidden = false;
            note.textContent = r && r.ok ? done(r) : 'Not added: ' + ((r && r.error) || 'unknown error');
          } }, 'Add')));
      confirm.hidden = false; btn.disabled = true; note.hidden = true;
    } }, label);
    return el('div', { class: 'ai-setup', dataset: { fk: fk + '-row' } }, el('div', { class: 'ai-setup-head' }, btn), confirm, note);
  }
  const base = (f) => String(f || '').split(/[\\/]/).pop();
  function buildRows() {
    const el = U.el;
    const S = () => lastStatus.setup || {};
    const sw = U.toggleSwitch('set-ai', C.messages.aiSwitch, !!lastStatus.on, async (v) => {
      sw.disabled = true;
      try { applyStatus(await bridge.setEnabled(v)); } finally { sw.disabled = false; if (page) page.update(); }
    });
    const status = el('p', { class: 'set-note ai-status', dataset: { fk: 'ai-status' } });
    const claude = addRow('ai-add-claude', C.messages.addClaude,
      () => 'This adds the entry below to ' + S().claudeDesktop + '. Every other entry stays, and the old file is kept as ' + base(S().claudeDesktop) + '.bak.',
      () => S().desktopEntry || '', () => bridge.addToClaudeDesktop(),
      (r) => (r.replaced ? 'Claude Desktop had a nano-cortex entry already; it now points at this installation.' : 'Added to Claude Desktop.') + ' Restart Claude Desktop.');
    const chatgpt = addRow('ai-add-chatgpt', C.messages.addChatGPT,
      () => 'The ChatGPT desktop app reads its MCP servers from ' + S().chatgpt + ' (shared with Codex). This adds the table below at the end; the rest of the file stays as it is, and the old file is kept as ' + base(S().chatgpt) + '.bak.',
      () => S().chatgptTable || '', () => bridge.addToChatGPT(),
      (r) => (r.exists ? S().chatgpt + ' has a nano-cortex entry already, so nothing was changed.' : 'Added. Restart the ChatGPT app, then use a Work chat or Codex: its plain Chat tab doesn\'t offer local tools yet.'));
    const other = el('p', { class: 'set-note' }, U.linkEl(((window.NANO_LINKS && window.NANO_LINKS.manual) || '') + '#17-ai-assistants', C.messages.otherAssistants, 'ai-other'));
    const onBox = el('div', { class: 'ai-on', dataset: { fk: 'ai-on' } }, status, claude, chatgpt, other);
    const p = {
      alive: () => document.contains(onBox),
      update() {
        sw.classList.toggle('on', !!lastStatus.on); sw.setAttribute('aria-checked', String(!!lastStatus.on));
        onBox.hidden = !lastStatus.on;
        status.textContent = lastStatus.text || '';
        claude.hidden = !S().claudeDesktop;
        chatgpt.hidden = !S().chatgpt;
      },
    };
    page = p;
    p.update();
    if (bridge) bridge.status().then(applyStatus).catch(() => {});
    // Under the switch, from the left edge like the neighbouring toggles' explanations.
    return [U.setRow('', sw), el('div', { class: 'ai-under' }, U.setNote(C.messages.aiExplain, 'ai-explain'), onBox)];
  }
  U.addGeneralRows(() => (bridge && C.messages ? buildRows() : []));

  // For the UX test: the dispatcher (what the shell's calls run), the status, the dialog deadline (demo mode only).
  window.__agent = {
    setDialogDeadline: (ms) => { if (U.ui.demo) dialogDeadlineMs = Math.max(50, Number(ms) || 0); },
    run, get status() { return lastStatus; }, get lastReadBack() { return lastReadBack; }, demoCloud: DEMO_CLOUD,
    validate: (tool, args) => { const d = C.tools.get(tool); return d ? validate(d.inputSchema, args, '', tool) : 'unknown'; },
  };
})();
