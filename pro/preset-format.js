// Nano Cortex Editor — checks files of the shared preset format (format/FORMAT.md) before anything is done with them.
// No pedal, no DOM: `createChecker({ presetSchema, backupSchema, effects })` takes the files of format/, and
// `check(file)` takes the file's bytes or text and returns
//   { ok, kind: 'preset' | 'backup' | null, data, errors: [{ code, path, message }], warnings: [same] }.
// It never throws, whatever it is given, and it stops after MAX_FINDINGS problems.
// Three steps, each only when the one before found nothing: the file (size, JSON, duplicate keys, format, version), the
// schema (types, required fields, limits), the meaning (effects, slots, parameters, units, ranges). Nothing is
// corrected or clamped. The codes are format/errors.json; format/tests/ holds the cases both editors must agree on.
// Plain script for the page (window.NanoPresetFormat), module for Node.
((root) => {
  'use strict';

  const VERSION = '1.0';   // what is written, always
  // What is read (FORMAT.md, "Versions"): every 1.x, and the draft that editors wrote before 1.0, which means the same.
  const LEGACY = '1.0-draft.1', READABLE = /^1\.(0|[1-9][0-9]*)$/;
  const readsVersion = (v) => typeof v === 'string' && (v === LEGACY || READABLE.test(v));
  const MAX_BYTES = { preset: 256 * 1024, backup: 4 * 1024 * 1024 };
  const MAX_DEPTH = 32, MAX_KEY = 100, MAX_FINDINGS = 1000;
  const SLOTS = ['pre1', 'pre2', 'post1', 'post2', 'post3'];

  const isObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
  const join = (path, key) => (path ? path + '.' + key : key);
  const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
  const short = (text) => (String(text).length > 80 ? String(text).slice(0, 79) + '…' : String(text));
  const halfPair = (text) => /\p{Surrogate}/u.test(text);   // half of a surrogate pair: no character, not valid UTF-8
  const list = (names) => names.map((n) => '“' + short(n) + '”').join(', ');

  // ------------------------------------------------------------------ 1. the file
  // Text or bytes (a Uint8Array, another view or an ArrayBuffer) → bytes; null for anything else.
  function bytesOf(file) {
    if (typeof file === 'string') return new TextEncoder().encode(file);
    if (ArrayBuffer.isView(file)) return new Uint8Array(file.buffer, file.byteOffset, file.byteLength);
    return Object.prototype.toString.call(file) === '[object ArrayBuffer]' ? new Uint8Array(file) : null;
  }
  // How deep the brackets outside of texts go, found before anything parses the file; stops past the limit.
  function tooDeep(text) {
    let depth = 0, inText = false;
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (inText) { if (c === '\\') i++; else if (c === '"') inText = false; }
      else if (c === '"') inText = true;
      else if (c === '{' || c === '[') { if (++depth > MAX_DEPTH) return true; }
      else if (c === '}' || c === ']') depth--;
    }
    return false;
  }
  // Walks JSON that JSON.parse accepted, for what it hides: it keeps the last of two equal keys (a file could show one
  // value to a person and load another), reads 1e400 as infinity, and lets half a surrogate pair through.
  function scanJson(text, add) {
    let i = 0;
    const space = () => { while (/\s/.test(text[i] || '')) i++; };
    const string = () => { const from = i++; while (text[i] !== '"') i += text[i] === '\\' ? 2 : 1; i++; return JSON.parse(text.slice(from, i)); };
    const stack = [];   // { path, keys (objects), index (arrays) }
    const pathOfValue = () => { const t = stack[stack.length - 1]; return !t ? '' : t.keys ? join(t.path, t.key) : t.path + '[' + t.index + ']'; };
    for (;;) {   // one token per turn, no recursion: a file can't overflow the stack
      space();
      const c = text[i], top = stack[stack.length - 1];
      if (c === undefined) return;
      if (c === '{' || c === '[') { stack.push(c === '{' ? { path: pathOfValue(), keys: new Set(), key: null, wantKey: true } : { path: pathOfValue(), index: 0 }); i++; }
      else if (c === '}' || c === ']') { stack.pop(); i++; }
      else if (c === ',') { if (top.keys) top.wantKey = true; else top.index++; i++; }
      else if (c === ':') i++;
      else if (c === '"') {
        const s = string();
        const isKey = top && top.keys && top.wantKey;
        if (halfPair(s)) add('file.text', isKey ? top.path : pathOfValue(), 'A text holds half of a surrogate pair (\\ud800–\\udfff on its own), which is no character.');
        if (isKey) {
          if ([...s.slice(0, 2 * MAX_KEY + 1)].length > MAX_KEY) { add('file.longKey', top.path, 'A field name is longer than ' + MAX_KEY + ' characters.'); return; }   // it would be in every path below it
          if (top.keys.has(s)) add('file.duplicateKey', join(top.path, s), join(top.path, s) + ' is there twice.');
          top.keys.add(s); top.key = s; top.wantKey = false;
        }
      } else {   // a number, true, false, null
        const from = i;
        while (i < text.length && !/[\s,\]}]/.test(text[i])) i++;
        if (/[-\d]/.test(c) && !Number.isFinite(Number(text.slice(from, i)))) add('file.number', pathOfValue(), 'The number ' + short(text.slice(from, i)) + ' is too large.');
      }
    }
  }

  function readFile(file, add, warn) {
    const tooLarge = (max) => add('file.tooLarge', '', 'The file is larger than ' + max / 1024 + ' KB.');
    if (typeof file === 'string' && file.length > MAX_BYTES.backup) { tooLarge(MAX_BYTES.backup); return null; }
    const bytes = bytesOf(file);
    if (!bytes) { add('file.notJson', '', 'This is neither text nor the bytes of a file.'); return null; }
    if (bytes.length > MAX_BYTES.backup) { tooLarge(MAX_BYTES.backup); return null; }
    if (typeof file === 'string' && halfPair(file)) { add('file.text', '', 'The text holds half of a surrogate pair, which is no character.'); return null; }
    let text, data;
    const notJson = (err) => { add('file.notJson', '', 'The file is not valid JSON: ' + short(err.message)); return null; };
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch (err) { return notJson(err); }   // (drops a byte order mark)
    if (tooDeep(text)) { add('file.tooDeep', '', 'The file is nested more than ' + MAX_DEPTH + ' levels deep.'); return null; }
    try { data = JSON.parse(text); } catch (err) { return notJson(err); }
    scanJson(text, add);
    const kind = !isObject(data) ? null : data.format === 'nano-preset' ? 'preset' : data.format === 'nano-backup' ? 'backup' : null;
    if (!kind) { add('format.unknown', 'format', 'This is not a nano-preset or nano-backup file.'); return null; }
    if (bytes.length > MAX_BYTES[kind]) { tooLarge(MAX_BYTES[kind]); return null; }
    if (!readsVersion(data.formatVersion)) add('format.version', 'formatVersion', 'This editor reads version 1.x of the format, not ' + short(JSON.stringify(data.formatVersion === undefined ? null : data.formatVersion)) + '.');
    else if (data.formatVersion !== VERSION && data.formatVersion !== LEGACY) warn('format.newer', 'formatVersion', 'The file has version ' + short(data.formatVersion) + ' of the format; this editor knows ' + VERSION + ' and ignores what is newer.');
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
  // Windows takes a device name for the device in any folder and case, whatever follows the first dot, and drops spaces
  // before that dot: “NUL .wav” is NUL.
  const RESERVED = /^(con|prn|aux|nul|conin\$|conout\$|clock\$|com[0-9¹²³]|lpt[0-9¹²³]) *(\.|$)/i;
  function safeWavPath(file) {
    if (!/\.wav$/i.test(file)) return false;
    return file.split('/').every((name) => name !== '' && name !== '.' && name !== '..' && !/[\\:<>"|?*\u0000-\u001f\u007f]/.test(name) && !/[. ]$/.test(name) && !/^ /.test(name) && !RESERVED.test(name));
  }

  const STOP = Symbol('too many problems');

  function createChecker({ presetSchema, backupSchema, effects }) {
    const documents = { 'preset.schema.json': presetSchema, 'backup.schema.json': backupSchema };
    // A $ref names a $defs entry of this schema or of the other file. What stands beside it holds as well, as in
    // standard JSON Schema: it can narrow the definition, never widen it. → whether v's type was right.
    function checkSchema(s, doc, v, path, add, warn) {
      if (s.$ref) {
        const [file, pointer] = s.$ref.split('#'), { $ref, ...beside } = s;
        const at = file ? documents[file] : doc;
        return checkSchema(beside, doc, v, path, add, warn) && checkSchema(at.$defs[pointer.replace('/$defs/', '')], at, v, path, add, warn);
      }
      const name = path || 'The file';
      const types = [].concat(s.type || []);
      if (types.length && !types.some((t) => TYPES[t][0](v))) { add('schema.type', path, name + ' must be ' + types.map((t) => TYPES[t][1]).join(' or ') + '.'); return false; }
      if (s.enum && !s.enum.includes(v)) { add('schema.enum', path, name + ' must be one of ' + s.enum.map((x) => JSON.stringify(x)).join(', ') + '.'); return true; }
      if (typeof v === 'number' && ((s.minimum !== undefined && v < s.minimum) || (s.maximum !== undefined && v > s.maximum))) {
        add('schema.range', path, name + ' must be ' + (s.maximum === undefined ? 'at least ' + s.minimum : 'between ' + s.minimum + ' and ' + s.maximum) + ', not ' + v + '.');
      }
      if (typeof v === 'string') {
        if (s.maxLength !== undefined && [...v].length > s.maxLength) add('schema.length', path, name + ' must have at most ' + s.maxLength + ' characters.');
        if (s.pattern && !new RegExp(s.pattern).test(v)) add('schema.pattern', path, name + ' is not in the expected format.');
      }
      if (Array.isArray(v)) {
        if (s.maxItems !== undefined && v.length > s.maxItems) add('schema.items', path, name + ' may have at most ' + s.maxItems + ' entries.');   // and none is looked at
        else if (s.items) v.forEach((x, i) => checkSchema(s.items, doc, x, path + '[' + i + ']', add, warn));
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
      return true;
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
      knob: { unit: '', step: 0.1, whole: true, shown: (r) => r / 25.5 },
      volume: { unit: 'dB', step: 0.1, whole: true, shown: (r) => (r <= 128 ? (r / 128) * 24 - 24 : ((r - 128) / 127) * 12) },
      gate: { unit: '%', step: 1, whole: true, shown: (r) => (r >= 108 && r <= 208 ? r - 108 : null) },
      cabLevel: { unit: 'dB', step: 0.1, shown: (r) => (r <= CAB_ZERO_DB ? Math.pow(r / CAB_ZERO_DB, CAB_LEVEL_POWER) * 96 - 96 : ((r - CAB_ZERO_DB) / (1 - CAB_ZERO_DB)) * 12) },
      cabHighPass: { unit: 'Hz', step: 1, shown: (r) => 20 + Math.pow(r, CAB_FILTER_POWER) * 780 },
      cabLowPass: { unit: 'Hz', step: 1, shown: (r) => 1000 + Math.pow(r, CAB_FILTER_POWER) * 19000 },
    };

    // value and raw say the same when value is raw rounded to the step shown, so at most half a step off, or raw is the
    // whole number nearest to value (capture volume: one raw step is up to 0.19 dB, more than the 0.1 dB shown).
    function sameNumber(spec, raw, value) {
      const shown = spec.shown(raw);
      if (shown === null || typeof shown === 'string') return shown === value;
      const off = Math.abs(shown - value);
      if (off <= spec.step * 0.5001) return true;
      return Boolean(spec.whole) && ![raw - 1, raw + 1].some((n) => n >= 0 && n <= 255 && spec.shown(n) !== null && Math.abs(spec.shown(n) - value) < off);
    }

    const empty = (v) => (v.value === undefined || v.value === null) && v.raw === undefined;
    const noValue = (path, add) => add('value.missing', path, path + ' needs a value, or the pedal’s raw value.');
    // { value, unit, raw }: one of value and raw has to be there; raw is what counts when both are.
    function checkNumber(v, spec, path, add, warn) {
      const hasValue = v.value !== undefined && v.value !== null, hasRaw = v.raw !== undefined;
      if (empty(v)) { noValue(path, add); return; }
      if (hasValue || v.unit !== undefined) {
        const unit = v.unit === undefined ? '' : v.unit;
        if (unit !== spec.unit) add('value.unit', join(path, 'unit'), path + (spec.unit ? ' must have the unit “' + spec.unit + '”.' : ' has no unit.'));
      }
      if (!hasRaw) return;
      const shown = spec.shown(v.raw);
      if (!hasValue) { if (shown === null) warn('value.rawOnly', path, path + ' holds a device value (' + v.raw + ') this format can’t show in ' + spec.unit + '; it is kept as it is.'); return; }
      if (!sameNumber(spec, v.raw, v.value)) warn('value.mismatch', path, path + ' says ' + v.value + ', but its raw value stands for ' + (shown === null ? 'nothing known' : typeof shown === 'string' ? '“' + shown + '”' : Number(shown.toFixed(3))) + '. The raw value counts; leave it out after changing the value.');
    }

    const nearest = (names, name) => { const n = String(name).toLowerCase().replace(/[^a-z0-9]/g, ''); return names.find((x) => x.toLowerCase().replace(/[^a-z0-9]/g, '') === n); };
    const hint = (names, name) => { const n = nearest(names, name); return n ? ' Did you mean “' + n + '”?' : ''; };

    function checkEffect(fx, slot, path, add, warn) {
      const named = fx.model !== undefined && fx.model !== null, numbered = fx.id !== undefined && fx.id !== null;
      const byModel = named ? byName.get(fx.model) : null, byNumber = numbered ? byId.get(fx.id) : null;
      if (!named && !numbered) { add('effect.unknown', path, path + ' names no effect: give model, or null for an empty slot.'); return; }
      const contradicts = Boolean(fx.unread) && fx.params !== undefined;
      if (contradicts) add('effect.unread', join(path, 'params'), path + ' is marked unread, so it can’t have params.');
      if (!byModel && !byNumber) {
        for (const [name, v] of Object.entries(fx.params || {})) if (empty(v)) noValue(path + '.params.' + name, add);
        if (numbered) warn('effect.newer', path, path + ' holds an effect this table doesn’t know (id ' + fx.id + '), perhaps from newer firmware; an import leaves the slot alone.');
        else add('effect.unknown', join(path, 'model'), 'There is no effect “' + short(fx.model) + '”.' + hint([...byName.keys()], fx.model));
        return;
      }
      if (named && numbered && byModel !== byNumber) { add('effect.mismatch', path, path + ': “' + short(fx.model) + '” is not the effect with the id ' + fx.id + '.'); return; }
      const effect = byModel || byNumber;
      if (!effect.slots.includes(slot)) add('effect.slot', path, '“' + effect.name + '” can’t go into ' + slot + ', only into ' + effect.slots.join(', ') + '.');
      if (fx.unread) {
        if (!contradicts) warn('effect.defaults', path, path + ': the values of “' + effect.name + '” were not read; an import uses its defaults.');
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

    // What of a preset was not read: a backup may call it ok, and itself complete, only when nothing is missing.
    // Switched-off effects marked unread:true count as ok (querying off effects via type-137 can crash a real pedal).
    function notRead(p) {
      const missing = SLOTS.filter((slot) => {
        const fx = p.effects[slot];
        if (!fx) return false;
        if (!fx.on && fx.unread) return false;
        const effect = byName.get(fx.model) || byId.get(fx.id);
        return effect ? effect.params.some((x) => !own(fx.params || {}, x.name)) : !Object.keys(fx.params || {}).length;   // (unread means no params)
      }).map((slot) => 'values of ' + slot);
      if (p.cab.on && p.cab.source === 'factory' && !(p.cab.mic && p.cab.position)) missing.push('the cab’s mic or position');
      if (!p.expression) missing.push('the expression pedal’s assignments');
      return missing;
    }
    function checkBackup(b, add, warn) {
      const seen = new Set();
      b.presets.forEach((entry, i) => {
        const path = 'presets[' + i + ']', has = entry.preset !== undefined && entry.preset !== null;
        if (seen.has(entry.number)) add('backup.number', path + '.number', 'Preset ' + entry.number + ' is there twice.');
        seen.add(entry.number);
        const wants = entry.status === 'ok' || entry.status === 'partial';
        if (wants !== has) add('backup.status', path, 'Preset ' + entry.number + ' is marked ' + entry.status + (has ? ' but has contents.' : ' but has no contents.'));
        else if (has) {
          const missing = notRead(entry.preset);
          if (!!missing.length !== (entry.status === 'partial')) add('backup.status', path, 'Preset ' + entry.number + ' is marked ' + entry.status + ', but ' + (missing.length ? 'these are missing: ' + missing.join(', ') + '.' : 'all of its values are there.'));
        }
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
      const note = (to) => (code, path, message) => {
        if (errors.length + warnings.length >= MAX_FINDINGS) throw STOP;
        to.push({ code, path, message });
      };
      const add = note(errors), warn = note(warnings);
      let read = null;
      try {
        read = readFile(file, add, warn);
        if (read && !errors.length) {
          const schema = read.kind === 'preset' ? presetSchema : backupSchema;
          checkSchema(schema, schema, read.data, '', add, warn);
          if (!errors.length) { if (read.kind === 'preset') checkPreset(read.data.preset, 'preset', add, warn); else checkBackup(read.data, add, warn); }
        }
      } catch (err) {
        if (err === STOP) errors.push({ code: 'file.tooManyProblems', path: '', message: 'The file has more than ' + MAX_FINDINGS + ' problems; the check stopped there.' });
        else errors.push({ code: 'file.notJson', path: '', message: 'The file could not be checked: ' + short(err && err.message) });   // a safety net: no known file gets here
      }
      return { ok: !errors.length, kind: read ? read.kind : null, data: read ? read.data : null, errors, warnings };
    }
    return { check, shownParam, controls, sameNumber };
  }

  const NanoPresetFormat = Object.freeze({ VERSION, readsVersion, MAX_BYTES, MAX_FINDINGS, KEYWORDS, createChecker });
  if (typeof module !== 'undefined' && module.exports) module.exports = NanoPresetFormat;
  else root.NanoPresetFormat = NanoPresetFormat;
})(typeof window !== 'undefined' ? window : globalThis);
