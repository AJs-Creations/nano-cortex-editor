#!/usr/bin/env node
'use strict';

// The shared preset format (format/): its files are current and consistent, and this edition's checker
// (pro/preset-format.js) gives exactly the errors and warnings format/tests/cases.json expects. The native edition
// runs the same cases against its own checker. Needs only Node: npm run test:format (CI: the smoke job).

const fs = require('fs');
const path = require('path');
const F = require('../pro/preset-format');
const { loadCore, buildEffects, render } = require('../scripts/build-effects');

const dir = path.join(__dirname, '..', 'format');
const text = (file) => fs.readFileSync(path.join(dir, file), 'utf8').replace(/\r\n/g, '\n');
const json = (file) => JSON.parse(text(file));
let passed = 0, failed = 0;
function check(name, ok, detail) {
  if (ok) { passed++; console.log('PASS ' + name); } else { failed++; console.log('FAIL ' + name + (detail === undefined ? '' : '  — ' + (typeof detail === 'string' ? detail : JSON.stringify(detail)))); }
}

const presetSchema = json('preset.schema.json'), backupSchema = json('backup.schema.json'), effects = json('effects.json');
const errors = json('errors.json').codes, cases = json('tests/cases.json');
const checker = F.createChecker({ presetSchema, backupSchema, effects });

// ------------------------------------------------------------------ effects.json
const core = loadCore();
check('effects.json is what pro/core.js gives (npm run build:effects)', text('effects.json') === render(buildEffects(core)));
{
  // The curves in effects.json give the same values as the editor's own conversion, all along every parameter.
  const wrong = [];
  for (const e of effects.effects) for (const slot of e.slots) {
    const model = core.state.blocks[slot].models.find((m) => m.name === e.name);
    for (const p of e.params) {
      const own = model.params.find((x) => x.name === p.name);
      for (let i = 0; i <= 50; i++) {
        const shown = checker.shownParam(p, i / 50), want = core.normalizedToParamValue(own, i / 50);
        if (p.options ? p.options.indexOf(shown) !== want : Math.abs(shown - want) > p.step * 0.5001) wrong.push([e.name, p.name, i / 50, shown, want]);
      }
    }
  }
  check('every parameter’s curve and options match the editor’s conversion', !wrong.length, wrong.slice(0, 5));
}
{
  const c = checker.controls, off = [];
  for (let raw = 0; raw <= 255; raw++) if (Math.abs(c.volume.shown(raw) - core.captureRawToDb(raw)) > 1e-9) off.push(['volume', raw]);
  for (let i = 0; i <= 100; i++) {
    if (Math.abs(c.cabLevel.shown(i / 100) - core.cabIRLevelNormalizedToDb(i / 100)) > 1e-9) off.push(['cabLevel', i]);
    if (Math.abs(c.cabHighPass.shown(i / 100) - core.cabIRNormalizedToRange(i / 100, 20, 800, 1, 1.68)) > 0.5001) off.push(['cabHighPass', i]);
    if (Math.abs(c.cabLowPass.shown(i / 100) - core.cabIRNormalizedToRange(i / 100, 1000, 20000, 1, 1.68)) > 0.5001) off.push(['cabLowPass', i]);
  }
  check('capture volume and cab values match the editor’s conversion', !off.length, off.slice(0, 5));
}

// ------------------------------------------------------------------ the schemas
{
  // Both editors check schemas with small validators of their own: only the keywords those know may be used.
  const notes = ['$schema', '$comment', '$defs', 'title', 'description'], other = [], broken = [];
  const docs = { 'preset.schema.json': presetSchema, 'backup.schema.json': backupSchema };
  const walk = (s, doc, at) => {
    for (const k of Object.keys(s)) if (!F.KEYWORDS.includes(k) && !notes.includes(k)) other.push(at + '.' + k);
    if (s.$ref) { const [file, p] = s.$ref.split('#'); const d = file ? docs[file] : doc; if (!d || !d.$defs[p.replace('/$defs/', '')]) broken.push(s.$ref); }
    for (const group of ['properties', '$defs']) for (const [k, v] of Object.entries(s[group] || {})) walk(v, doc, at + '.' + k);
    for (const k of ['items', 'additionalProperties']) if (s[k]) walk(s[k], doc, at + '.' + k);
    for (const k of s.required || []) if (!(s.properties || {})[k]) broken.push(at + ' requires ' + k);
  };
  walk(presetSchema, presetSchema, 'preset'); walk(backupSchema, backupSchema, 'backup');
  check('the schemas use only the keywords both editors know', !other.length, other);
  check('every $ref and required field is defined', !broken.length, broken);
}

{
  // The schema and the check read the same versions, in every engine: "$" would let some accept a last line break.
  const pattern = presetSchema.$defs.formatVersion.pattern, ends = ['\n', '\r', '\r\n', '\u0085', '\u2028', ' '];
  const versions = ['1.0', '1.0-draft.1', '1.1', '1.10', '1.01', '1.0.0', '1.0-draft.2', '1.1-draft.1', '2.0', '', '1.', 'x1.0'];
  const all = versions.concat(ends.flatMap((e) => ['1.0', '1.1', '1.0-draft.1'].map((v) => v + e)));
  const differ = all.filter((v) => new RegExp(pattern).test(v) !== F.readsVersion(v) || new RegExp(pattern, 'u').test(v) !== F.readsVersion(v));
  check('the schema’s formatVersion pattern and the check read the same versions, without "$"', !differ.length && all.filter(F.readsVersion).join() === '1.0,1.0-draft.1,1.1,1.10' && !pattern.includes('$'), [pattern, differ]);
}

// ------------------------------------------------------------------ the cases
const key = (x) => x.code + ' ' + x.path;
for (const c of cases) {
  let bytes = fs.readFileSync(path.join(dir, 'tests', c.file));
  if (c.padToBytes) bytes = Buffer.concat([bytes, Buffer.alloc(c.padToBytes - bytes.length, ' ')]);
  const r = checker.check(new Uint8Array(bytes));
  const got = { errors: r.errors.map(key).sort(), warnings: r.warnings.map(key).sort() };
  const want = { errors: c.errors.map(key).sort(), warnings: c.warnings.map(key).sort() };
  const name = c.file.replace('../', '') + (c.padToBytes ? ' (' + c.padToBytes + ' bytes)' : '');
  if (c.stops) {   // it stopped at the limit: what else it found first is up to the editor
    check(name + ': stops', r.errors.some((e) => key(e) === key(c.errors[0])) && r.errors.length + r.warnings.length === F.MAX_FINDINGS + 1, [r.errors.length, r.warnings.length]);
    continue;
  }
  check(name + ': ' + (want.errors.length ? [...new Set(c.errors.map((e) => e.code))].join(', ') : 'accepted' + (want.warnings.length ? ' with ' + [...new Set(c.warnings.map((e) => e.code))].join(', ') : '')),
    JSON.stringify(got) === JSON.stringify(want) && r.ok === !want.errors.length && [...r.errors, ...r.warnings].every((e) => e.message.length > 10), { got, want });
}
{
  const files = ['valid', 'broken'].flatMap((d) => fs.readdirSync(path.join(dir, 'tests', d)).map((f) => d + '/' + f))
    .concat(fs.readdirSync(path.join(dir, 'examples')).map((f) => '../examples/' + f));
  const listed = new Set(cases.map((c) => c.file));
  check('every example and test file has a case', files.every((f) => listed.has(f)), files.filter((f) => !listed.has(f)));
  const codes = new Map(errors.map((e) => [e.code, e.level]));
  const asError = new Set(cases.flatMap((c) => c.errors.map((e) => e.code))), asWarning = new Set(cases.flatMap((c) => c.warnings.map((e) => e.code)));
  check('every code in errors.json has a case, as an error or a warning', [...codes].every(([c, level]) => (level === 'warning' ? asWarning : asError).has(c)),
    [...codes].filter(([c]) => !asError.has(c) && !asWarning.has(c)));
  check('every code the cases use is in errors.json with that level', [...asError].every((c) => codes.get(c) === 'error') && [...asWarning].every((c) => codes.get(c) === 'warning'));
  const used = new Set(fs.readFileSync(path.join(__dirname, '..', 'pro', 'preset-format.js'), 'utf8').match(/(?:(?:add|warn)\(|code: )'[a-z]+\.[a-zA-Z]+'/g).map((s) => s.split("'")[1]));
  check('the checker and errors.json have the same codes', [...used].every((c) => codes.has(c)) && [...codes.keys()].every((c) => used.has(c)), [[...used].filter((c) => !codes.has(c)), [...codes.keys()].filter((c) => !used.has(c))]);
}
// ------------------------------------------------------------------ value against raw
{
  // Every raw value of every control and parameter agrees with what an editor shows for it, and not with the next step.
  const wrong = [];
  const c = checker.controls, at = (spec, v) => Number((Math.round(v / spec.step) * spec.step).toFixed(6));
  const specs = [...Object.entries(c), ...effects.effects.flatMap((e) => e.params.filter((p) => !p.options).map((p) => [e.name + ' ' + p.name, { step: p.step, shown: (raw) => checker.shownParam(p, raw) }]))];
  for (const [name, spec] of specs) for (let i = 0; i <= 255; i++) {
    const raw = spec.whole ? i : i / 255, shown = spec.shown(raw);
    if (shown === null) continue;
    const value = at(spec, shown), far = spec === c.volume ? 2 : 1.01;   // below 0 dB one raw step is 0.19 dB
    if (!checker.sameNumber(spec, raw, value)) wrong.push([name, raw, value, 'refused']);
    const ends = spec.whole ? (spec === c.gate ? [0, 100] : [spec.shown(0), spec.shown(255)]) : [-Infinity, Infinity];   // beyond them the schema refuses
    for (const off of [-far, far]) if (shown + off * spec.step >= ends[0] && shown + off * spec.step <= ends[1] && checker.sameNumber(spec, raw, shown + off * spec.step)) wrong.push([name, raw, shown + off * spec.step, 'accepted']);
  }
  // … and the whole number an editor sends for a value agrees with that value.
  for (let v = 0; v <= 100; v++) { if (!checker.sameNumber(c.knob, Math.round(v / 10 * 25.5), v / 10)) wrong.push(['knob', v]); if (!checker.sameNumber(c.gate, v + 108, v)) wrong.push(['gate', v]); }
  for (let v = -240; v <= 120; v++) if (!checker.sameNumber(c.volume, v <= 0 ? Math.round((v / 10 + 24) / 24 * 128) : Math.round(128 + v / 120 * 127), v / 10)) wrong.push(['volume', v]);
  check('value and raw agree within half a step, or when raw is the nearest whole number, for all ' + specs.length + ' controls and parameters', !wrong.length, [wrong.length, wrong.slice(0, 5)]);
}

// ------------------------------------------------------------------ hostile input
const handText = text('examples/hand-written.nano-preset.json');
{
  const codes = (file) => { try { return checker.check(file).errors.map((e) => e.code).join(); } catch (err) { return 'THROWS ' + err.message; } };
  const bytes = new TextEncoder().encode(handText), big = 5 * 1024 * 1024;
  check('bytes as a Buffer, a view into a larger buffer and an ArrayBuffer are read alike', [Buffer.from(bytes), new Uint8Array([0, ...bytes, 0].map(Number)).subarray(1, bytes.length + 1), bytes.slice().buffer, new DataView(bytes.slice().buffer)].every((f) => codes(f) === ''));
  check('the size limit holds for bytes, an ArrayBuffer and text', [new Uint8Array(big), new ArrayBuffer(big), ' '.repeat(big)].every((f) => codes(f) === 'file.tooLarge'));
  const notFiles = [undefined, null, 5, true, {}, [], Symbol('x'), () => {}, { length: 3 }, 5n];
  check('anything that is not a file is refused', notFiles.every((f) => codes(f) === 'file.notJson'), notFiles.map(codes));
  check('half of a surrogate pair in a text is refused', codes(handText.replace('Hand Written', 'Hand \ud800')) === 'file.text');
  // Every field of every example with every kind of wrong value: no check may throw or reach the safety net.
  const bad = [null, true, 0, -1, 1e308, '', 'x', '__proto__', 'constructor', [], [null], {}, { toString: null }, { value: null }, { length: 1e9 }];
  const thrown = [];
  let tried = 0;
  for (const file of fs.readdirSync(path.join(dir, 'examples'))) {
    const data = json('examples/' + file), presets = data.presets;
    if (presets) data.presets = presets.slice(0, 3);
    const visit = (o) => {
      for (const k of Object.keys(o)) {
        const kept = o[k];
        for (const v of [undefined, ...bad]) {
          o[k] = v; tried++;
          try { const r = checker.check(JSON.stringify(data)); if (r.errors.some((e) => /could not be checked/.test(e.message))) thrown.push([file, k, v, r.errors]); } catch (err) { thrown.push([file, k, v, err.message]); }
        }
        o[k] = kept;
        if (kept && typeof kept === 'object') visit(kept);
      }
    };
    visit(data);
  }
  check('no wrong value in any field makes the check throw (' + tried + ' files)', tried > 1000 && !thrown.length, thrown.slice(0, 3));
  const manyFields = (n) => handText.replace('{', '{' + Array.from({ length: n }, (_, i) => '"n' + i + '":1,').join(''));
  const limit = [1000, 1001, 200000].map((n) => { const r = checker.check(n > 2000 ? manyFields(n).slice(0, 0) + JSON.stringify({ ...json('examples/whole-pedal.nano-backup.json'), ...Object.fromEntries(Array.from({ length: n }, (_, i) => ['n' + i, 1])) }) : manyFields(n)); return [r.ok, r.errors.length + r.warnings.length]; });
  check('1000 problems are listed, the check stops after that', JSON.stringify(limit) === '[[true,1000],[false,1001],[false,1001]]', limit);
  const wav = json('examples/cloud-references.nano-preset.json'), passed = [];
  for (const n of [...Array(32).keys(), 127]) for (const name of ['\u0001a.wav', 'a\u0001.wav', 'a/b\u0001/c.wav', 'a.wav\u0001', 'a.\u0001wav']) {
    wav.preset.cab.wav.file = name.replace('\u0001', String.fromCharCode(n));
    if (codes(JSON.stringify(wav)) !== 'wav.path') passed.push([n, name]);
  }
  // Windows reads these as devices in any folder, case and extension, also with spaces or dots after the name.
  const reserved = ['CON', 'PRN', 'AUX', 'NUL', 'CONIN$', 'CONOUT$', 'CLOCK$', ...['COM', 'LPT'].flatMap((n) => [...'0123456789¹²³'].map((d) => n + d))], device = [];
  for (const name of reserved) for (const cased of [name, name.toLowerCase(), name[0] + name.slice(1).toLowerCase()]) for (const end of ['', ' ', '   ', '.', '. ', ' .', '...', ' . .'])
    for (const file of [cased + end + '.wav', 'a/' + cased + end + '.b.wav', cased + end + '/x.wav', 'a/' + cased + end + '.abc/x.wav', 'a/b/' + cased + end + '.wav']) {
      wav.preset.cab.wav.file = file;
      if (codes(JSON.stringify(wav)) !== 'wav.path') device.push(file);
    }
  check('no Windows device name is allowed in any part of a WAV path (' + reserved.length + ' names)', !device.length, [device.length, device.slice(0, 8)]);
  check('no control character, NUL included, is allowed anywhere in a WAV name', !passed.length, passed);
}
check('text works like bytes', checker.check(text('examples/hand-written.nano-preset.json')).ok === true);

console.log(`\n${passed}/${passed + failed} passed`);
process.exitCode = failed ? 1 : 0;
