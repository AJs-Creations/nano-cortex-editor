#!/usr/bin/env node
'use strict';

// Writes format/effects.json, the effect table of the shared preset format (format/FORMAT.md), from pro/core.js:
//
//   node scripts/build-effects.js            write it (npm run build:effects)
//   node scripts/build-effects.js --check    exit 1 when the file is not what core.js gives (npm run test:format does this)
//
// core.js is evaluated in a vm sandbox with browser stubs, like scripts/build-core.js does. Run it after build:core
// whenever upstream or editor/patches change the models, and review the diff: it changes what preset files may say.

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const root = path.join(__dirname, '..');
const target = path.join(root, 'format', 'effects.json');
const SLOTS = ['pre1', 'pre2', 'post1', 'post2', 'post3'];

// core.js's models and conversions (the conversions are for test/format-test.js).
function loadCore(file = path.join(root, 'pro', 'core.js')) {
  const element = () => ({
    hidden: true, textContent: '', value: '', title: '', disabled: false, style: { setProperty() {} }, dataset: {},
    classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
    addEventListener() {}, appendChild() {}, append() {}, setAttribute() {}, querySelector: () => null, querySelectorAll: () => [],
  });
  const sandbox = {
    console, setTimeout, clearTimeout, setInterval, clearInterval, TextEncoder, TextDecoder, DataView, Uint8Array, Float32Array, structuredClone,
    document: { getElementById: () => null, createElement: element, querySelector: () => null, querySelectorAll: () => [], body: element(), addEventListener() {} },
    navigator: { bluetooth: undefined, userAgent: 'sandbox', platform: 'sandbox' },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    location: { search: '' },
  };
  sandbox.window = sandbox;
  return vm.runInNewContext(fs.readFileSync(file, 'utf8') + `
    ;({ state, normalizedToParamValue, paramValueToNormalized, captureRawToDb, cabIRLevelNormalizedToDb, cabIRNormalizedToRange });`, sandbox, { filename: 'core.js' });
}

// The device keys an effect by a number; the core keeps it as the varint bytes of the wire.
const idOf = (bytes) => bytes.reduce((n, b, i) => n + (b & 0x7F) * 2 ** (7 * i), 0);

// How a raw 0–1 value maps onto the range: shown = min + share(raw) × (max − min).
//   none: share = raw · power p: share = raw^p · reversePower p: share = 1 − (1 − raw)^p
// A skew k (the Quad Cortex definitions) is power 1/k and wins over a fitted curve, as in core.js.
function curveOf(meta) {
  if (meta.skew) return { power: 1 / meta.skew };
  if (meta.normalizedReversePower) return { reversePower: meta.normalizedReversePower };
  if (meta.normalizedPower) return { power: meta.normalizedPower };
  return null;
}

function paramOf(p) {
  const wireIndex = p.wireIndex === undefined ? p.index : p.wireIndex;
  const m = p.meta;
  if (m.kind === 'enum') return { name: p.name, options: [...m.options], default: m.options[p.value], wireIndex };
  const curve = curveOf(m);
  return { name: p.name, ...(m.unit ? { unit: m.unit } : {}), min: m.min, max: m.max, step: m.step, default: p.value, ...(curve ? { curve } : {}), wireIndex };
}

function buildEffects(core = loadCore()) {
  const byId = new Map();
  for (const slot of SLOTS) {
    for (const model of core.state.blocks[slot].models) {
      if (!model.id) continue;   // "None"
      // The pedal refuses a Pitch effect in Pre FX 2 (NanOS 2.3.0); the editor doesn't offer it there either.
      if (slot === 'pre2' && model.category === 'Pitch') continue;
      const id = idOf(model.id), params = model.params.map(paramOf);
      const known = byId.get(id);
      if (!known) { byId.set(id, { name: model.name, id, aliases: [], slots: [slot], params }); continue; }
      if (known.name !== model.name || JSON.stringify(known.params) !== JSON.stringify(params)) throw new Error(`Effect ${id} differs between slots: ${known.name} / ${model.name}`);
      known.slots.push(slot);
    }
  }
  const effects = [...byId.values()].sort((a, b) => a.id - b.id);
  const names = new Set(effects.map((e) => e.name));
  if (names.size !== effects.length) throw new Error('Two effects share a name: files name effects by it');
  for (const e of effects) if (new Set(e.params.map((p) => p.name)).size !== e.params.length) throw new Error(e.name + ' has two parameters with the same name');
  return { $comment: 'GENERATED from pro/core.js by scripts/build-effects.js. Do not edit by hand.', slots: SLOTS, effects };
}

// One parameter per line: readable, and a small diff when one changes.
function render(table) {
  const line = (v) => JSON.stringify(v);
  const effect = (e) => `    { "name": ${line(e.name)}, "id": ${e.id}, "aliases": ${line(e.aliases)}, "slots": ${line(e.slots)}, "params": [\n` +
    e.params.map((p) => '      ' + line(p)).join(',\n') + '\n    ] }';
  return `{\n  "$comment": ${line(table.$comment)},\n  "slots": ${line(table.slots)},\n  "effects": [\n${table.effects.map(effect).join(',\n')}\n  ]\n}\n`;
}

module.exports = { loadCore, buildEffects, render, target };

if (require.main === module) {
  const text = render(buildEffects());
  if (process.argv.includes('--check')) {
    const now = fs.existsSync(target) ? fs.readFileSync(target, 'utf8').replace(/\r\n/g, '\n') : '';
    if (now !== text) { console.error('format/effects.json is not current: run npm run build:effects and review the diff'); process.exit(1); }
    console.log('format/effects.json is current');
  } else {
    fs.writeFileSync(target, text);
    console.log('format/effects.json written: ' + JSON.parse(text).effects.length + ' effects');
  }
}
