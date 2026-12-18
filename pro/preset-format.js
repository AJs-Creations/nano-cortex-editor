// Nano Cortex Editor — checks files of the shared preset format (format/FORMAT.md) before anything is done with them.
// No pedal, no DOM: `createChecker({ presetSchema, backupSchema, effects })` takes the files of format/, and
// `check(file)` takes the file's bytes or text and returns
//   { ok, kind: 'preset' | 'backup' | null, data, errors: [{ code, path, message }], warnings: [same] }.
// Three steps, each only when the one before found nothing: the file (size, JSON, duplicate keys, format, version), the
// schema (types, required fields, limits), the meaning (effects, slots, parameters, units, ranges). Nothing is
// corrected or clamped. The codes are format/errors.json; format/tests/ holds the cases both editors must agree on.
// Nothing in the page uses this yet. Plain script for the page (window.NanoPresetFormat), module for Node.
((root) => {
  'use strict';

  const VERSION = '1.0-draft.1';   // a draft is read only by editors that know exactly this one (FORMAT.md, "Versions")
  const MAX_BYTES = { preset: 256 * 1024, backup: 4 * 1024 * 1024 };
  const MAX_DEPTH = 32;
  const SLOTS = ['pre1', 'pre2', 'post1', 'post2', 'post3'];

  const isObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
  const join = (path, key) => (path ? path + '.' + key : key);
  const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
  const list = (names) => names.map((n) => '“' + n + '”').join(', ');

  // ------------------------------------------------------------------ 1. the file
  // Walks JSON that JSON.parse accepted: JSON.parse silently keeps the last of two equal keys, so a file could show
  // one value to a person and load another. Calls back with the path of every repeated key; returns the depth.
  function scanJson(text, onDuplicate) {
    let i = 0, deepest = 0;
    const space = () => { while (/\s/.test(text[i] || '')) i++; };
    const string = () => { const from = i++; while (text[i] !== '"') i += text[i] === '\\' ? 2 : 1; i++; return JSON.parse(text.slice(from, i)); };
    const stack = [];   // { path, keys (objects), index (arrays) }
    const pathOfValue = () => { const t = stack[stack.length - 1]; return !t ? '' : t.keys ? join(t.path, t.key) : t.path + '[' + t.index + ']'; };
    for (;;) {   // one token per turn, no recursion: a file can't overflow the stack
      space();
      const c = text[i], top = stack[stack.length - 1];
      if (c === undefined) return deepest;
      if (c === '{' || c === '[') { stack.push(c === '{' ? { path: pathOfValue(), keys: new Set(), key: null, wantKey: true } : { path: pathOfValue(), index: 0 }); deepest = Math.max(deepest, stack.length); i++; }
      else if (c === '}' || c === ']') { stack.pop(); i++; }
      else if (c === ',') { if (top.keys) top.wantKey = true; else top.index++; i++; }
      else if (c === ':') i++;
      else if (c === '"') {
        const s = string();
        if (top && top.keys && top.wantKey) { if (top.keys.has(s)) onDuplicate(join(top.path, s)); top.keys.add(s); top.key = s; top.wantKey = false; }
      } else while (i < text.length && !/[\s,\]}]/.test(text[i])) i++;   // a number, true, false, null
    }
  }

  function readFile(file, add) {
    const bytes = typeof file === 'string' ? new TextEncoder().encode(file) : file;
    const tooLarge = (max) => add('file.tooLarge', '', 'The file is larger than ' + max / 1024 + ' KB.');
    if (bytes.length > MAX_BYTES.backup) { tooLarge(MAX_BYTES.backup); return null; }
    let text, data;
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); data = JSON.parse(text); }   // (the decoder drops a byte order mark)
    catch (err) { add('file.notJson', '', 'The file is not valid JSON: ' + err.message); return null; }
    const repeated = [];
    if (scanJson(text, (path) => repeated.push(path)) > MAX_DEPTH) { add('file.tooDeep', '', 'The file is nested more than ' + MAX_DEPTH + ' levels deep.'); return null; }
    for (const path of repeated) add('file.duplicateKey', path, path + ' is there twice.');
    const kind = isObject(data) && { 'nano-preset': 'preset', 'nano-backup': 'backup' }[data.format];
    if (!kind) { add('format.unknown', 'format', 'This is not a nano-preset or nano-backup file.'); return null; }
    if (bytes.length > MAX_BYTES[kind]) { tooLarge(MAX_BYTES[kind]); return null; }
    if (data.formatVersion !== VERSION) add('format.version', 'formatVersion', 'This editor reads version ' + VERSION + ' of the format, not ' + JSON.stringify(data.formatVersion === undefined ? null : data.formatVersion) + '.');
    return { kind, data };
  }

  // ------------------------------------------------------------------ 2. the schema
  // The JSON Schema keywords the schemas in format/ use; test/format-test.js fails when a schema uses another one.
  const KEYWORDS = ['type', 'enum', 'minimum', 'maximum', 'maxLength', 'pattern', 'maxItems', 'items', 'properties', 'required', 'additionalProperties', '$ref'];
  const TYPES = {
    number: [(v) => typeof v === 'number', 'a number'], integer: [(v) => Number.isInteger(v), 'a whole number'], string: [(v) => typeof v === 'string', 'text'],
    boolean: [(v) => typeof v === 'boolean', 'true or false'], object: [isObject, 'an object'], array: [Array.isArray, 'a list'], null: [(v) => v === null, 'null'],
  };

  // The path of a saved WAV comes from a file anyone may have written. Allowed: names joined by "/", inside the folder
  // of the JSON file, that mean the same on macOS, Windows and Linux. So no absolute path, drive or stream (":"), no
  // "\\", no "." or "..", no empty name, nothing Windows reserves or strips. It is taken literally, never decoded.
  // Whoever opens the file still has to follow links first and check that the result is inside the folder.
  const RESERVED = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(\..*)?$/i;
  function safeWavPath(file) {
    if (!/\.wav$/i.test(file)) return false;
    return file.split('/').every((name) => name !== '' && !/[\\:<>"|?*\u0000-\u001f\u007f]/.test(name) && !/[. ]$/.test(name) && !/^ /.test(name) && !RESERVED.test(name));
  }

  function createChecker({ presetSchema, backupSchema, effects }) {
    const documents = { 'preset.schema.json': presetSchema, 'backup.schema.json': backupSchema };
    // A $ref names a $defs entry of this schema or of the other file; keywords beside it win over the definition's.
    function resolve(schema, doc) {
      if (!schema.$ref) return { s: schema, doc };
      const [file, pointer] = schema.$ref.split('#');
      const at = file ? documents[file] : doc;
      const name = pointer.replace('/$defs/', '');
      const { $ref, ...beside } = schema;
      const to = resolve(at.$defs[name], at);
      return { s: { ...to.s, ...beside }, doc: to.doc };
    }

    function checkSchema(schemaIn, docIn, v, path, add, warn) {
      const { s, doc } = resolve(schemaIn, docIn);
      const name = path || 'The file';
      const types = [].concat(s.type || []);
      if (types.length && !types.some((t) => TYPES[t][0](v))) { add('schema.type', path, name + ' must be ' + types.map((t) => TYPES[t][1]).join(' or ') + '.'); return; }
      if (s.enum && !s.enum.includes(v)) { add('schema.enum', path, name + ' must be one of ' + s.enum.map((x) => JSON.stringify(x)).join(', ') + '.'); return; }
      if (typeof v === 'number' && ((s.minimum !== undefined && v < s.minimum) || (s.maximum !== undefined && v > s.maximum))) {
        add('schema.range', path, name + ' must be ' + (s.maximum === undefined ? 'at least ' + s.minimum : 'between ' + s.minimum + ' and ' + s.maximum) + ', not ' + v + '.');
      }
      if (typeof v === 'string') {
        if (s.maxLength !== undefined && [...v].length > s.maxLength) add('schema.length', path, name + ' must have at most ' + s.maxLength + ' characters.');
        if (s.pattern && !new RegExp(s.pattern).test(v)) add('schema.pattern', path, name + ' is not in the expected format.');
      }
      if (Array.isArray(v)) {
        if (s.maxItems !== undefined && v.length > s.maxItems) add('schema.items', path, name + ' may have at most ' + s.maxItems + ' entries.');
        if (s.items) v.forEach((x, i) => checkSchema(s.items, doc, x, path + '[' + i + ']', add, warn));
      }
      if (isObject(v)) {
        for (const k of s.required || []) if (!own(v, k)) add('schema.required', join(path, k), join(path, k) + ' is missing.');
        for (const k of Object.keys(v)) {
          const at = join(path, k);
          if (s.properties && own(s.properties, k)) checkSchema(s.properties[k], doc, v[k], at, add, warn);
          else if (s.additionalProperties) checkSchema(s.additionalProperties, doc, v[k], at, add, warn);
          else if (s.properties && !k.startsWith('x-')) warn('field.unknown', at, at + ' is not a field this version of the format knows; it is ignored.');
        }
      }
    }

    // ------------------------------------------------------------------ 3. the meaning
    const byId = new Map(effects.effects.map((e) => [e.id, e]));
    const byName = new Map(effects.effects.flatMap((e) => [e.name, ...e.aliases].map((n) => [n, e])));
    const clamp01 = (n) => Math.max(0, Math.min(1, n));
    function share(curve, raw) {
      if (curve && curve.power) return Math.pow(raw, curve.power);
      if (curve && curve.reversePower) return 1 - Math.pow(1 - raw, curve.reversePower);
      return raw;
    }
    // What a raw value shows, before rounding to the step; null when the raw value has no known meaning.
    const shownParam = (p, raw) => (p.options ? p.options[Math.round(clamp01(raw) * (p.options.length - 1))] : p.min + share(p.curve, clamp01(raw)) * (p.max - p.min));
    const CAB_ZERO_DB = 0.66212219, CAB_LEVEL_POWER = 0.2841331, CAB_FILTER_POWER = 1.68;
    const controls = {
      knob: { unit: '', step: 0.1, shown: (r) => r / 25.5 },
      volume: { unit: 'dB', step: 0.1, shown: (r) => (r <= 128 ? (r / 128) * 24 - 24 : ((r - 128) / 127) * 12) },
      gate: { unit: '%', step: 1, shown: (r) => (r >= 108 && r <= 208 ? r - 108 : null) },
      cabLevel: { unit: 'dB', step: 0.1, shown: (r) => (r <= CAB_ZERO_DB ? Math.pow(r / CAB_ZERO_DB, CAB_LEVEL_POWER) * 96 - 96 : ((r - CAB_ZERO_DB) / (1 - CAB_ZERO_DB)) * 12) },
      cabHighPass: { unit: 'Hz', step: 1, shown: (r) => 20 + Math.pow(r, CAB_FILTER_POWER) * 780 },
      cabLowPass: { unit: 'Hz', step: 1, shown: (r) => 1000 + Math.pow(r, CAB_FILTER_POWER) * 19000 },
    };

    // { value, unit, raw }: one of value and raw has to be there; raw is what counts when both are.
    function checkNumber(v, spec, path, add, warn) {
      const hasValue = v.value !== undefined && v.value !== null, hasRaw = v.raw !== undefined;
      if (!hasValue && !hasRaw) { add('value.missing', path, path + ' needs a value, or the pedal’s raw value.'); return; }
      if (hasValue || v.unit !== undefined) {
        const unit = v.unit === undefined ? '' : v.unit;
        if (unit !== spec.unit) add('value.unit', join(path, 'unit'), path + (spec.unit ? ' must have the unit “' + spec.unit + '”.' : ' has no unit.'));
      }
      if (!hasRaw) return;
      const shown = spec.shown(v.raw);
      if (!hasValue) { if (shown === null) warn('value.rawOnly', path, path + ' holds a device value (' + v.raw + ') this format can’t show in ' + spec.unit + '; it is kept as it is.'); return; }
      const agrees = shown !== null && (typeof shown === 'string' ? shown === v.value : Math.abs(shown - v.value) <= spec.step * (1 + 1e-6));
      if (!agrees) warn('value.mismatch', path, path + ' says ' + v.value + ', but its raw value stands for ' + (shown === null ? 'nothing known' : typeof shown === 'string' ? '“' + shown + '”' : Number(shown.toFixed(3))) + '. The raw value counts; leave it out after changing the value.');
    }

    const nearest = (names, name) => { const n = String(name).toLowerCase().replace(/[^a-z0-9]/g, ''); return names.find((x) => x.toLowerCase().replace(/[^a-z0-9]/g, '') === n); };
    const hint = (names, name) => { const n = nearest(names, name); return n ? ' Did you mean “' + n + '”?' : ''; };

    function checkEffect(fx, slot, path, add, warn) {
      const named = fx.model !== undefined && fx.model !== null, numbered = fx.id !== undefined && fx.id !== null;
      const byModel = named ? byName.get(fx.model) : null, byNumber = numbered ? byId.get(fx.id) : null;
      if (!named && !numbered) { add('effect.unknown', path, path + ' names no effect: give model, or null for an empty slot.'); return; }
      if (!byModel && !byNumber) {
        if (numbered) warn('effect.newer', path, path + ' holds an effect this table doesn’t know (id ' + fx.id + '), perhaps from newer firmware; an import leaves the slot alone.');
        else add('effect.unknown', join(path, 'model'), 'There is no effect “' + fx.model + '”.' + hint([...byName.keys()], fx.model));
        return;
      }
      if (named && numbered && byModel !== byNumber) { add('effect.mismatch', path, path + ': “' + fx.model + '” is not the effect with the id ' + fx.id + '.'); return; }
      const effect = byModel || byNumber;
      if (!effect.slots.includes(slot)) add('effect.slot', path, '“' + effect.name + '” can’t go into ' + slot + ', only into ' + effect.slots.join(', ') + '.');
      if (fx.unread) {
        if (fx.params !== undefined) add('effect.unread', join(path, 'params'), path + ' is marked unread, so it can’t have params.');
        else warn('effect.defaults', path, path + ': the values of “' + effect.name + '” were not read; an import uses its defaults.');
        return;
      }
      const params = fx.params || {}, names = effect.params.map((p) => p.name);
      for (const [name, v] of Object.entries(params)) {
        const p = effect.params.find((x) => x.name === name), at = path + '.params.' + name;
        if (!p) { add('param.unknown', at, '“' + effect.name + '” has no parameter “' + name + '”.' + (hint(names, name) || ' It has ' + list(names) + '.')); continue; }
        if (v.value !== undefined && v.value !== null) {
          if (p.options ? typeof v.value !== 'string' : typeof v.value !== 'number') { add('param.type', join(at, 'value'), at + ' must be ' + (p.options ? 'one of ' + list(p.options) : 'a number') + '.'); continue; }
          if (p.options && !p.options.includes(v.value)) { add('param.option', join(at, 'value'), at + ' must be one of ' + list(p.options) + '.'); continue; }
          if (!p.options && (v.value < p.min || v.value > p.max)) { add('param.range', join(at, 'value'), at + ' must be between ' + p.min + ' and ' + p.max + (p.unit ? ' ' + p.unit : '') + ', not ' + v.value + '.'); continue; }
        }
        checkNumber(v, { unit: p.unit || '', step: p.step, shown: (raw) => shownParam(p, raw) }, at, add, warn);
      }
      const left = names.filter((n) => !own(params, n));
      if (left.length) warn('effect.defaults', path, path + ': ' + list(left) + ' of “' + effect.name + '” left out; an import uses the defaults.');
    }

    // A product id on Cortex Cloud and "cloud" go together: the source says where to look, the id what to look for.
    function checkReference(r, path, add) {
      if ((r.source === 'cloud') !== !!r.cloudId) add('reference.source', path, path + (r.cloudId ? ' has a Cortex Cloud id, so its source must be “cloud”.' : ' is said to be on Cortex Cloud but has no cloudId; use “unknown” when the id is not known.'));
    }
    function checkCab(c, path, add) {
      checkReference(c, path, add);
      if ((c.source === 'cloud' || c.source === 'pedal') && (c.mic || c.position)) add('cab.mic', path, 'Only a factory cab has a mic and a position.');
      if (!c.wav) return;
      if (c.source !== 'cloud') add('cab.wav', join(path, 'wav'), 'Only an IR from Cortex Cloud can have a saved WAV.');
      if (!safeWavPath(c.wav.file)) add('wav.path', join(path, 'wav.file'), path + '.wav.file must be the path of a .wav file inside this file’s own folder, such as “irs/Open Back.wav”.');
    }

    function checkPreset(p, path, add, warn) {
      const at = (k) => path + '.' + k;
      const bytes = new TextEncoder().encode(p.name).length;
      if (!p.name.trim() || bytes > 64) add('name.length', at('name'), 'A preset name must have 1 to 64 bytes.');
      else if ([...p.name].length < 4) warn('name.short', at('name'), 'The editors save names of at least 4 characters; an import asks for a longer one.');
      checkNumber(p.gate.reduction, controls.gate, at('gate.reduction'), add, warn);
      for (const k of ['gain', 'bass', 'mid', 'treble', 'level']) checkNumber(p.amp[k], controls.knob, at('amp.' + k), add, warn);
      checkNumber(p.capture.volume, controls.volume, at('capture.volume'), add, warn);
      checkNumber(p.cab.level, controls.cabLevel, at('cab.level'), add, warn);
      checkNumber(p.cab.highPass, controls.cabHighPass, at('cab.highPass'), add, warn);
      checkNumber(p.cab.lowPass, controls.cabLowPass, at('cab.lowPass'), add, warn);
      checkReference(p.capture, at('capture'), add);
      checkCab(p.cab, at('cab'), add);
      if (p.capture.on && !p.capture.name && !p.capture.hash) add('reference.missing', at('capture'), 'The capture is on, so it needs a name or a hash.');
      if (p.cab.on && !p.cab.name) add('reference.missing', at('cab'), 'The cab is on, so it needs a name.');
      for (const slot of SLOTS) if (p.effects[slot]) checkEffect(p.effects[slot], slot, at('effects.' + slot), add, warn);
    }

    const isPartial = (p) => SLOTS.some((s) => p.effects[s] && p.effects[s].unread);
    function checkBackup(b, add, warn) {
      const seen = new Set();
      b.presets.forEach((entry, i) => {
        const path = 'presets[' + i + ']', has = entry.preset !== undefined && entry.preset !== null;
        if (seen.has(entry.number)) add('backup.number', path + '.number', 'Preset ' + entry.number + ' is there twice.');
        seen.add(entry.number);
        const wants = entry.status === 'ok' || entry.status === 'partial';
        if (wants !== has) add('backup.status', path, 'Preset ' + entry.number + ' is marked ' + entry.status + (has ? ' but has contents.' : ' but has no contents.'));
        else if (has && isPartial(entry.preset) !== (entry.status === 'partial')) add('backup.status', path, 'Preset ' + entry.number + ' is marked ' + entry.status + ', but ' + (entry.status === 'ok' ? 'some of its values were not read.' : 'all of its values are there.'));
        if (has) checkPreset(entry.preset, path + '.preset', add, warn);
      });
      const whole = seen.size === 64 && b.presets.every((e) => e.status === 'ok' || e.status === 'empty');
      if (b.complete !== whole) add('backup.complete', 'complete', whole ? 'All 64 presets are here, so complete must be true.' : 'Presets are missing or were not read whole, so complete must be false.');
      for (const kind of ['captureSlots', 'cabSlots']) {
        const slots = new Set();
        ((b.pedal && b.pedal[kind]) || []).forEach((s, i) => { if (slots.has(s.slot)) add('backup.slot', 'pedal.' + kind + '[' + i + '].slot', 'Slot ' + s.slot + ' is there twice.'); slots.add(s.slot); (kind === 'cabSlots' ? checkCab : checkReference)(s, 'pedal.' + kind + '[' + i + ']', add); });
      }
    }

    function check(file) {
      const errors = [], warnings = [];
      const add = (code, path, message) => { errors.push({ code, path, message }); };
      const warn = (code, path, message) => { warnings.push({ code, path, message }); };
      const read = readFile(file, add);
      if (read && !errors.length) {
        const schema = read.kind === 'preset' ? presetSchema : backupSchema;
        let schemaErrors = 0;
        checkSchema(schema, schema, read.data, '', (...a) => { schemaErrors++; add(...a); }, warn);
        if (!schemaErrors) { if (read.kind === 'preset') checkPreset(read.data.preset, 'preset', add, warn); else checkBackup(read.data, add, warn); }
      }
      return { ok: !errors.length, kind: read ? read.kind : null, data: read ? read.data : null, errors, warnings };
    }
    return { check, shownParam, controls };
  }

  const NanoPresetFormat = Object.freeze({ VERSION, MAX_BYTES, KEYWORDS, createChecker });
  if (typeof module !== 'undefined' && module.exports) module.exports = NanoPresetFormat;
  else root.NanoPresetFormat = NanoPresetFormat;
})(typeof window !== 'undefined' ? window : globalThis);
