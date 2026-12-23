// Unit tests for which entries of the pedal's preset list count as empty (pro/core.js, editor/patches/0004 and 0010).
// Runs the real list parser on whole list answers in the pedal's form. The names and hashes are made up.
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

let passed = 0;
let failed = 0;
function check(name, cond, detail) {
  if (cond) passed++;
  else { failed++; console.error('FAIL:', name, detail !== undefined ? '— ' + JSON.stringify(detail) : ''); }
}

const element = () => ({
  hidden: true, textContent: '', value: '', style: { setProperty() {} },
  classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
  addEventListener() {}, appendChild() {}, append() {}, remove() {},
});
const sandbox = {
  console, setTimeout, clearTimeout, setInterval, clearInterval, TextEncoder, TextDecoder, DataView, Uint8Array, Float32Array,
  document: { getElementById: () => null, createElement: element, querySelector: () => null, querySelectorAll: () => [], body: element(), addEventListener() {} },
  navigator: { userAgent: 'test', platform: 'test' },
  localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
  location: { search: '' },
};
sandbox.window = sandbox;
const core = vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'pro', 'core.js'), 'utf8') + '\n;({ state, parseStructuredFE, parseBufferedFE });', sandbox);

const varint = (v) => { const out = []; let n = BigInt.asUintN(64, BigInt(v)); do { out.push(Number(n & 127n) | (n > 127n ? 128 : 0)); n >>= 7n; } while (n); return out; };
const text = (n, s) => { const b = [...Buffer.from(s, 'utf8')]; return [...varint(n << 3 | 2), ...varint(b.length), ...b]; };
const bytes = (n, b) => [...varint(n << 3 | 2), ...varint(b.length), ...b];
const num = (n, v) => [...varint(n << 3), ...varint(v)];

const EMPTY = [0x0A, 0x00, 0x22, 0x04, 0x0A, 0x00, 0x12, 0x00];
// What a deleted preset leaves on 2.3.0: the empty entry, then the old 7 capture name, 8 its hash, 9 cab name, 10 cab path.
const OLD = [...text(7, 'Example Amp Ch 1'), ...text(8, 'ab'.repeat(32)), ...text(9, '412 Example V30'), ...text(10, '412 Example V30/Dynamic 57/3')];
const DELETED = [...EMPTY, ...OLD];
const author = bytes(4, [...text(1, 'demo'), ...text(2, 'demo')]);
const used = (name) => [...text(1, name), ...author, ...num(5, 0), ...num(6, -1), ...OLD];

const list = (entries) => [
  ...bytes(17, text(2, 'Example Amp Ch 1')),
  ...Array.from({ length: 64 }, (_, i) => bytes(18, entries[i + 1] || EMPTY)).flat(),
  ...bytes(19, text(1, '412 Example V30')), 2, 0, 0, 0];
const isEmpty = (entry) => core.parseStructuredFE(list({ 7: entry })).presets[6].empty;

check('the made-up deleted entry has the recorded length (139 bytes)', DELETED.length === 139, DELETED.length);
check('never used: the eight bytes are empty', isEmpty(EMPTY) === true);
check('deleted on 2.3.0: the old capture and cab in fields 7–10 leave it empty', isEmpty(DELETED) === true);
check('deleted, only a capture or only a cab left: empty',
  isEmpty([...EMPTY, ...text(7, 'Amp'), ...text(8, 'ab'.repeat(32))]) === true && isEmpty([...EMPTY, ...text(9, 'Cab'), ...text(10, 'Cab/Mic/0')]) === true);
check('left text of 128 bytes and more (a two-byte length) is still empty', isEmpty([...EMPTY, ...text(10, 'x'.repeat(200))]) === true);

const inUse = {
  'called "Empty"': used('Empty'),
  'called "Empty", short': [...text(1, 'Empty'), ...bytes(4, [0x0A, 0x00, 0x12, 0x00])],
  'an ordinary one': used('Example'),
  'no name, but an author': [...text(1, ''), ...author, ...OLD],
  'no name, but a capture slot (5)': [...EMPTY, ...num(5, 0), ...OLD],
  'no name, but a cab slot (6)': [...EMPTY, ...num(6, -1), ...OLD],
  'a name that is blank': [...text(1, ' '), ...bytes(4, [0x0A, 0x00, 0x12, 0x00]), ...OLD],
  'a second, real name': [...EMPTY, ...text(1, 'Example'), ...OLD],
  'an unknown field (11)': [...DELETED, ...text(11, 'new')],
  'field 7 as a number': [...EMPTY, ...num(7, 1)],
  'cut short': DELETED.slice(0, -1),
  'a tag without its text': [...EMPTY, 0x3A],
  'field 7 twice': [...EMPTY, 0x3A, 0x00, 0x3A, 0x00],
  'fields 8 and 7, out of order': [...EMPTY, 0x42, 0x00, 0x3A, 0x00],
  'text that is not UTF-8': [...EMPTY, 0x3A, 0x01, 0xFF],
  'nothing at all': [],
};
for (const [what, entry] of Object.entries(inUse)) check('in use: ' + what, isEmpty(entry) === false);

// The whole answer, as after deleting presets 60 and 61 with 31 others in use: 31 used, 33 empty.
const entries = { 60: DELETED, 61: DELETED, 62: used('Empty'), 63: used('Example 63') };
for (let i = 1; i <= 29; i++) entries[i] = used('Example ' + i);
core.state.feBytes = list(entries);
core.parseBufferedFE();
const { emptyPresets, presetNames } = core.state;
check('the list: 60 and 61 are free, 62 (called "Empty") is not', emptyPresets.has(60) && emptyPresets.has(61) && !emptyPresets.has(62), [...emptyPresets]);
check('the list: 31 of 64 in use', emptyPresets.size === 33, emptyPresets.size);
check('the list: a deleted one is shown as Empty', presetNames.get(60) === 'Empty' && presetNames.get(63) === 'Example 63', [presetNames.get(60), presetNames.get(63)]);

console.log(`\n${passed}/${passed + failed} passed`);
process.exit(failed ? 1 : 0);
