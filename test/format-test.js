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

// ------------------------------------------------------------------ the cases
const key = (x) => x.code + ' ' + x.path;
for (const c of cases) {
  let bytes = fs.readFileSync(path.join(dir, 'tests', c.file));
  if (c.padToBytes) bytes = Buffer.concat([bytes, Buffer.alloc(c.padToBytes - bytes.length, ' ')]);
  const r = checker.check(new Uint8Array(bytes));
  const got = { errors: r.errors.map(key).sort(), warnings: r.warnings.map(key).sort() };
  const want = { errors: c.errors.map(key).sort(), warnings: c.warnings.map(key).sort() };
  const name = c.file.replace('../', '') + (c.padToBytes ? ' (' + c.padToBytes + ' bytes)' : '');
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
  const used = new Set(fs.readFileSync(path.join(__dirname, '..', 'pro', 'preset-format.js'), 'utf8').match(/(?:add|warn)\('[a-z]+\.[a-zA-Z]+'/g).map((s) => s.split("'")[1]));
  check('the checker and errors.json have the same codes', [...used].every((c) => codes.has(c)) && [...codes.keys()].every((c) => used.has(c)), [[...used].filter((c) => !codes.has(c)), [...codes.keys()].filter((c) => !used.has(c))]);
}
check('text works like bytes', checker.check(text('examples/hand-written.nano-preset.json')).ok === true);

console.log(`\n${passed}/${passed + failed} passed`);
process.exitCode = failed ? 1 : 0;
