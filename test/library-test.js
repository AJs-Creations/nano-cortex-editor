// Unit tests for Phase C: offline local library core logic, XSS escaping, filters,
// drag-and-drop safety, folder/tag/favorite/note persistence, .trash soft-delete,
// backup import/extract, IR WAV import/export, and invalid manifest flagging.
'use strict';

const TEMP_HOME = require('./temp-home');   // first: never the user's own library
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');

const NanoLibraryCore = require('../pro/library-core');
const NanoPresetFormat = require('../pro/preset-format');
const {
  createPresetLibrary,
  defaultLibraryDir,
  CAPTURE_REJECT_MESSAGE,
} = require('../src/preset-library');

const ROOT = path.join(__dirname, '..');
const FORMAT_DIR = path.join(ROOT, 'format');
const EFFECTS = JSON.parse(fs.readFileSync(path.join(FORMAT_DIR, 'effects.json'), 'utf8'));
const EXAMPLE_PRESET = JSON.parse(fs.readFileSync(path.join(FORMAT_DIR, 'examples', 'blues-club.nano-preset.json'), 'utf8'));
const EXAMPLE_BACKUP = JSON.parse(fs.readFileSync(path.join(FORMAT_DIR, 'examples', 'whole-pedal.nano-backup.json'), 'utf8'));

let passed = 0;
let failed = 0;
function check(name, cond, detail) {
  if (cond) {
    passed++;
  } else {
    failed++;
    console.error('FAIL:', name, detail !== undefined ? '— ' + (typeof detail === 'string' ? detail : JSON.stringify(detail)) : '');
  }
}

function makeMinimalWav(payloadBytes = 32) {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + payloadBytes, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(48000, 24);
  header.writeUInt32LE(96000, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(payloadBytes, 40);
  return Buffer.concat([header, Buffer.alloc(payloadBytes, 0x11)]);
}

function makePreset(overrides = {}) {
  const doc = structuredClone(EXAMPLE_PRESET);
  if (overrides.name) doc.preset.name = overrides.name;
  if (overrides.tempo !== undefined) doc.preset.tempo.value = overrides.tempo;
  if (overrides.capture) Object.assign(doc.preset.capture, overrides.capture);
  if (overrides.cab) Object.assign(doc.preset.cab, overrides.cab);
  if (overrides.meta) doc.meta = overrides.meta;
  return doc;
}

async function run() {
  // 1. XSS escaping & Cloud UUID validation
  {
    const xss = '<img src=x onerror="alert(\'xss\')">`&';
    const esc = NanoLibraryCore.escapeHtml(xss);
    check('escapeHtml neutralizes HTML/JS injection characters',
      !esc.includes('<') && !esc.includes('>') && !esc.includes('"') && !esc.includes("'") && !esc.includes('`')
      && esc === '&lt;img src=x onerror=&quot;alert(&#39;xss&#39;)&quot;&gt;&#96;&amp;',
      esc);

    const goodUuid = '12345678-ABCD-4321-8765-abcdef012345';
    check('UUID validation accepts valid UUID and normalizes lowercase',
      NanoLibraryCore.isValidCloudUuid(goodUuid) && NanoLibraryCore.normalizedCloudUuid(goodUuid) === goodUuid.toLowerCase());
    check('UUID validation rejects XSS/URL/traversal strings',
      !NanoLibraryCore.isValidCloudUuid('javascript:alert(1)')
      && !NanoLibraryCore.isValidCloudUuid('https://evil.example/12345678-abcd-4321-8765-abcdef012345')
      && !NanoLibraryCore.isValidCloudUuid('../12345678-abcd-4321-8765-abcdef012345')
      && NanoLibraryCore.normalizedCloudUuid('not-a-uuid') === null);
  }

  // 2. Drag-and-drop filename safety classification
  {
    for (const ext of ['amp.cns', 'rig.NAM', 'weights.bin', 'dump.aidata']) {
      const c = NanoLibraryCore.classifyDroppedFilename(ext);
      check('classifyDroppedFilename rejects capture file ' + ext,
        c.allowed === false && c.code === 'capture.forbidden' && c.message === CAPTURE_REJECT_MESSAGE, c);
    }
    check('classifyDroppedFilename accepts .nano-preset.json and .nano-backup.json',
      NanoLibraryCore.classifyDroppedFilename('blues.nano-preset.json').allowed === true
      && NanoLibraryCore.classifyDroppedFilename('pedal.nano-backup.json').kind === 'backup');
    check('classifyDroppedFilename rejects standalone .wav and unknown binary',
      NanoLibraryCore.classifyDroppedFilename('cab.wav').allowed === false
      && NanoLibraryCore.classifyDroppedFilename('photo.png').allowed === false);
  }

  // 3. Filtering, multi-tag AND, search, dropdowns, and sorting
  {
    const now = Date.parse('2026-12-21T12:00:00Z');
    const items = [
      {
        id: 'p_00000001',
        name: 'Blues Club',
        tags: ['blues', 'live'],
        folder: 'Live Set',
        favorite: true,
        notes: 'Bridge pickup Strat',
        addedAt: '2026-12-20T10:00:00Z',
        updatedAt: '2026-12-21T10:00:00Z',
        summary: { tempoBpm: 96, captureName: 'Brit 2555', captureSource: 'cloud', cabName: '412 Brit', cabSource: 'factory', effects: ['Green 808', 'Hall Reverb'] },
      },
      {
        id: 'p_00000002',
        name: 'Ambient Swell',
        tags: ['ambient', 'live', 'worship'],
        folder: 'Studio',
        favorite: false,
        notes: 'Volume pedal intro',
        addedAt: '2026-12-01T10:00:00Z',
        updatedAt: '2026-12-19T10:00:00Z',
        summary: { tempoBpm: 72, captureName: 'Twin Clean', captureSource: 'factory', cabName: 'OwnHammer 212', cabSource: 'pedal', effects: ['Analog Delay', 'Hall Reverb'] },
      },
      {
        id: 'p_00000003',
        name: 'Tight Djent',
        tags: ['metal'],
        folder: null,
        favorite: true,
        notes: 'Drop A 7-string',
        addedAt: '2026-12-21T11:00:00Z',
        updatedAt: '2026-12-21T11:00:00Z',
        summary: { tempoBpm: 140, captureName: '5150 Lead', captureSource: 'pedal', cabName: '412 V30', cabSource: 'factory', effects: ['Green 808'] },
      },
    ];

    check('multi-tag AND filter requires every selected tag',
      NanoLibraryCore.filterAndSortPresets(items, { tags: ['live', 'blues'] }).map((x) => x.id).join(',') === 'p_00000001'
      && NanoLibraryCore.filterAndSortPresets(items, { tags: ['live'] }).length === 2
      && NanoLibraryCore.filterAndSortPresets(items, { tags: ['blues', 'metal'] }).length === 0);

    check('favorites and recent quick views filter accurately',
      NanoLibraryCore.filterAndSortPresets(items, { view: 'favorites', nowMs: now }).length === 2
      && NanoLibraryCore.filterAndSortPresets(items, { view: 'recent', nowMs: now }).map((x) => x.id).sort().join(',') === 'p_00000001,p_00000003');

    check('search matches notes, capture, cab, tags, and effects',
      NanoLibraryCore.filterAndSortPresets(items, { query: 'drop a' }).map((x) => x.id).join(',') === 'p_00000003'
      && NanoLibraryCore.filterAndSortPresets(items, { query: 'ownhammer' }).map((x) => x.id).join(',') === 'p_00000002'
      && NanoLibraryCore.filterAndSortPresets(items, { query: 'green 808' }).length === 2);

    check('source and effect dropdown filters work together',
      NanoLibraryCore.filterAndSortPresets(items, { captureSource: 'cloud', cabSource: 'factory', effectModel: 'Green 808' }).map((x) => x.id).join(',') === 'p_00000001');

    check('sorting supports name, updated, added, and tempo',
      NanoLibraryCore.filterAndSortPresets(items, { sort: 'name' }).map((x) => x.id).join(',') === 'p_00000002,p_00000001,p_00000003'
      && NanoLibraryCore.filterAndSortPresets(items, { sort: 'tempo' }).map((x) => x.id).join(',') === 'p_00000002,p_00000001,p_00000003'
      && NanoLibraryCore.filterAndSortPresets(items, { sort: 'added' }).map((x) => x.id).join(',') === 'p_00000003,p_00000001,p_00000002');

    const tagCounts = NanoLibraryCore.extractTagCounts(items);
    check('extractTagCounts counts and sorts tags cleanly',
      tagCounts[0].tag === 'live' && tagCounts[0].count === 2 && tagCounts.length === 5, tagCounts);

    const fxModels = NanoLibraryCore.extractEffectModels(items);
    check('extractEffectModels lists unique sorted models',
      fxModels.join('|') === 'Analog Delay|Green 808|Hall Reverb', fxModels);
  }

  // 4. Offline preview chain & block inspector + loudness notices
  {
    const doc = makePreset({
      capture: { cloudId: '12345678-abcd-4321-8765-abcdef012345' },
    });
    const chain = NanoLibraryCore.buildOfflineChain(doc, EFFECTS);
    check('buildOfflineChain produces 8 blocks in signal order',
      chain.length === 8 && chain.map((b) => b.key).join(',') === 'gate,pre1,pre2,capture,cab,post1,post2,post3');

    const capInsp = NanoLibraryCore.inspectOfflineBlock(doc, 'capture', EFFECTS);
    check('inspectOfflineBlock exposes amp knobs, capture volume, and valid UUID cloudId',
      capInsp.cloudId === '12345678-abcd-4321-8765-abcdef012345'
      && capInsp.rows.some((r) => r.label === 'Amp Gain' && r.raw !== null)
      && capInsp.rows.some((r) => r.label === 'Volume' && /dB/.test(r.value)), capInsp);

    const cabInsp = NanoLibraryCore.inspectOfflineBlock(doc, 'cab', EFFECTS);
    check('inspectOfflineBlock exposes cab mic, position, HPF, LPF, and level',
      cabInsp.rows.some((r) => r.label === 'High Pass' && /Hz/.test(r.value))
      && cabInsp.rows.some((r) => r.label === 'Low Pass' && /Hz/.test(r.value))
      && cabInsp.rows.some((r) => r.label === 'Level' && /dB/.test(r.value)), cabInsp);

    const unreadDoc = structuredClone(doc);
    const unreadPreset = unreadDoc.preset || unreadDoc;
    Object.assign(unreadPreset.cab, { level: { value: 0, unit: 'dB' }, 'x-toneUnread': true });
    const unreadInsp = NanoLibraryCore.inspectOfflineBlock(unreadDoc, 'cab', EFFECTS);
    const unreadLoud = NanoLibraryCore.computeLoudnessNotices({
      plan: { amp: { level: 0 }, capture: { volumeDb: 0 }, cab: { tone: null } }, currentCabLevelDb: -30, cabLevelKnown: true,
    });
    check('an unread cab tone shows as Unread, not as its placeholders, and raises no loudness notice',
      ['Level', 'High Pass', 'Low Pass'].every((l) => unreadInsp.rows.some((r) => r.label === l && r.value === 'Unread' && r.raw === null))
      && unreadInsp.notes.length === 1 && unreadLoud.length === 0, { unreadInsp, unreadLoud });

    const loud = NanoLibraryCore.computeLoudnessNotices({
      plan: { amp: { level: 230 }, capture: { volumeDb: 9.0 }, cab: { tone: { levelDb: 5.0 } } },
      currentAmpLevelRaw: 100,
      currentCaptureVolumeDb: 0,
      currentCabLevelDb: -4,
      cabLevelKnown: true,
    });
    check('computeLoudnessNotices flags amp, capture, and cab loudness jumps',
      loud.length === 3 && /Amp Level rises/.test(loud[0]) && /Capture volume rises/.test(loud[1]) && /Cab level rises/.test(loud[2]), loud);
  }

  check('the library’s own default folder is inside this test’s temporary home',
    os.homedir() === TEMP_HOME && defaultLibraryDir().startsWith(TEMP_HOME + path.sep), defaultLibraryDir());

  // 4b. createPresetLibrary fails loudly on missing folder or unrecognized option keys (never silently hits ~/Documents)
  {
    const throwsWith = (fn, re) => {
      try { fn(); return false; } catch (err) { return re.test(String(err && err.message || err)); }
    };
    check('createPresetLibrary throws when options or dir are omitted without useDefaultDir',
      throwsWith(() => createPresetLibrary(), /options object/i)
      && throwsWith(() => createPresetLibrary(null), /options object/i)
      && throwsWith(() => createPresetLibrary({}), /explicit dir|useDefaultDir/i)
      && throwsWith(() => createPresetLibrary({ formatDir: FORMAT_DIR }), /explicit dir|useDefaultDir/i)
      && throwsWith(() => createPresetLibrary({ dir: '', formatDir: FORMAT_DIR }), /non-empty string/i)
      && throwsWith(() => createPresetLibrary({ dir: '   ', formatDir: FORMAT_DIR }), /non-empty string/i));

    check('createPresetLibrary throws on unrecognized/typo option keys (e.g. rootDir)',
      throwsWith(() => createPresetLibrary({ rootDir: TEMP_HOME, formatDir: FORMAT_DIR }), /unrecognized option "rootDir"/i)
      && throwsWith(() => createPresetLibrary({ dir: TEMP_HOME, rootDir: TEMP_HOME, formatDir: FORMAT_DIR }), /unrecognized option "rootDir"/i)
      && throwsWith(() => createPresetLibrary({ libraryDir: TEMP_HOME, formatDir: FORMAT_DIR }), /unrecognized option "libraryDir"/i)
      && throwsWith(() => createPresetLibrary({ dir: TEMP_HOME, getDir: () => TEMP_HOME }), /either dir or getDir/i)
      && throwsWith(() => createPresetLibrary({ dir: TEMP_HOME, useDefaultDir: true }), /either dir or useDefaultDir/i));

    const emptyGetterLib = createPresetLibrary({ getDir: () => '', formatDir: FORMAT_DIR });
    check('createPresetLibrary with getDir returning empty throws loudly instead of falling back to default',
      throwsWith(() => emptyGetterLib.currentDir(), /empty or invalid path/i));

    const explicitTmp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'nano-lib-explicit-'));
    try {
      const explicitDir = path.join(explicitTmp, 'Explicit Library');
      const explicitLib = createPresetLibrary({ dir: explicitDir, formatDir: FORMAT_DIR });
      const explicitList = await explicitLib.list();
      check('createPresetLibrary with explicit temp dir succeeds cleanly',
        explicitLib.currentDir() === explicitDir && explicitList.ok && explicitList.total === 0 && fs.existsSync(path.join(explicitDir, 'index.json')),
        { dir: explicitLib.currentDir(), explicitList });
    } finally {
      fs.rmSync(explicitTmp, { recursive: true, force: true });
    }

    // Explicit opt-in default (useDefaultDir: true) resolves under stubbed/overridden HOME
    const stubHome = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'nano-lib-defhome-'));
    const prevHome = process.env.HOME;
    const prevUserProfile = process.env.USERPROFILE;
    try {
      process.env.HOME = stubHome;
      process.env.USERPROFILE = stubHome;
      const expectedDefault = path.join(stubHome, 'Documents', 'Nano Cortex Library');
      const defLib = createPresetLibrary({ useDefaultDir: true, formatDir: FORMAT_DIR });
      const defList = await defLib.list();
      const defSaved = await defLib.save({ preset: makePreset({ name: 'Default Opt-In Tone' }) });
      const defAfter = await defLib.list();
      check('createPresetLibrary with explicit useDefaultDir: true works cleanly under overridden HOME',
        os.homedir() === stubHome
        && defLib.currentDir() === expectedDefault
        && defList.ok && defList.total === 0
        && defSaved.ok && defAfter.ok && defAfter.total === 1
        && fs.existsSync(path.join(expectedDefault, 'index.json')),
        { homedir: os.homedir(), dir: defLib.currentDir(), expectedDefault, defSaved, total: defAfter.total });
    } finally {
      process.env.HOME = prevHome;
      process.env.USERPROFILE = prevUserProfile;
      fs.rmSync(stubHome, { recursive: true, force: true });
    }
  }

  // 5. Backend Phase C operations on a temporary library directory
  const tmpRoot = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'nano-lib-c-'));
  try {
    const libDir = path.join(tmpRoot, 'Nano Cortex Library');
    const lib = createPresetLibrary({ dir: libDir, formatDir: FORMAT_DIR });

    // Save XSS-named preset + verify updateMeta never mutates original .nano-preset.json
    const xssDoc = makePreset({ name: '<script>alert(1)</script> Blues' });
    const saved = await lib.save({ preset: xssDoc, tags: ['blues'], folder: 'Live Set', notes: 'Initial' });
    check('save creates preset entry cleanly', saved.ok && /^p_[0-9a-f]{8}$/.test(saved.id), saved);

    const beforeIndex = JSON.parse(fs.readFileSync(path.join(libDir, 'index.json'), 'utf8'));
    const origRel = beforeIndex.entries[saved.id].file;
    const origFull = path.join(libDir, origRel);
    const origBytes = fs.readFileSync(origFull);
    const origSha = beforeIndex.entries[saved.id].sha256;

    const metaUp = await lib.updateMeta({
      library_id: saved.id,
      favorite: true,
      folder: 'Gig Rig',
      tags: ['blues', '<img src=x onerror=alert(1)>'],
      notes: 'Updated note with <b>html</b>',
    });
    check('updateMeta updates local metadata in index.json',
      metaUp.ok && metaUp.entry.favorite === true && metaUp.entry.folder === 'Gig Rig' && metaUp.entry.tags.length === 2 && metaUp.entry.notes.includes('<b>html</b>'), metaUp);

    const afterBytes = fs.readFileSync(origFull);
    const afterIndex = JSON.parse(fs.readFileSync(path.join(libDir, 'index.json'), 'utf8'));
    check('updateMeta NEVER mutates original .nano-preset.json file bytes or sha256',
      origBytes.equals(afterBytes) && afterIndex.entries[saved.id].sha256 === origSha);

    // Folders: create, rename (updates presets), delete (keeps presets in All)
    const fc = await lib.folderCreate({ name: 'Studio' });
    const fr = await lib.folderRename({ oldName: 'Gig Rig', newName: 'Touring' });
    const bAfterRename = await lib.browse();
    const renamedItem = bAfterRename.presets.find((p) => p.id === saved.id);
    check('folderCreate and folderRename update folder list and member presets',
      fc.ok && fr.ok && fr.updatedCount === 1 && renamedItem && renamedItem.folder === 'Touring' && bAfterRename.folders.includes('Touring') && !bAfterRename.folders.includes('Gig Rig'),
      { fc, fr, renamedItem });

    const fd = await lib.folderDelete({ name: 'Touring' });
    const bAfterDel = await lib.browse();
    const keptItem = bAfterDel.presets.find((p) => p.id === saved.id);
    check('folderDelete removes folder while keeping presets in All with folder:null',
      fd.ok && fd.clearedCount === 1 && keptItem && keptItem.folder === null && !bAfterDel.folders.includes('Touring'), { fd, keptItem });

    // Duplicate & soft-delete to .trash/
    const dup = await lib.duplicate({ library_id: saved.id });
    check('duplicate creates a new preset copy preserving tags/notes',
      dup.ok && dup.id !== saved.id && dup.name.endsWith('Copy') && dup.entry.tags.length === 2, dup);

    const del = await lib.remove({ library_id: dup.id });
    const trashExists = del.ok && fs.existsSync(path.join(libDir, del.trashedFile));
    const bAfterRemove = await lib.browse();
    check('delete soft-deletes preset into .trash/ and removes it from index',
      del.ok && trashExists && !bAfterRemove.presets.some((p) => p.id === dup.id), { del, trashExists });

    // Drag-and-drop importPayloads: capture rejection, valid preset + valid IR WAV, bad MD5 IR WAV, backup detection
    const wavBytes = makeMinimalWav(64);
    const wavMd5 = crypto.createHash('md5').update(wavBytes).digest('hex');
    const presetWithWav = makePreset({
      name: 'Cab IR Tone',
      cab: { source: 'cloud', cloudId: '12345678-abcd-4321-8765-abcdef012345', mic: null, position: null, wav: { file: 'irs/my-cab.wav', md5: wavMd5 } },
    });
    const presetWithBadMd5 = makePreset({
      name: 'Tampered IR Tone',
      cab: { source: 'cloud', cloudId: '12345678-abcd-4321-8765-abcdef012345', mic: null, position: null, wav: { file: 'irs/my-cab.wav', md5: '0'.repeat(32) } },
    });

    const batch = await lib.importPayloads({
      files: [
        { name: 'evil.cns', bytes: Buffer.from('not-allowed') },
        { name: 'rig.nam', bytes: Buffer.from('{}') },
        { name: 'weights.bin', bytes: Buffer.from([1, 2, 3]) },
        { name: 'cab-ir.nano-preset.json', bytes: Buffer.from(JSON.stringify(presetWithWav), 'utf8'), irFiles: [{ relPath: 'irs/my-cab.wav', bytes: wavBytes }] },
        { name: 'bad-md5.nano-preset.json', bytes: Buffer.from(JSON.stringify(presetWithBadMd5), 'utf8'), irFiles: [{ relPath: 'irs/my-cab.wav', bytes: wavBytes }] },
        { name: 'full.nano-backup.json', bytes: Buffer.from(JSON.stringify(EXAMPLE_BACKUP), 'utf8') },
      ],
    });
    const wavImported = batch.results.find((r) => r.name === 'cab-ir.nano-preset.json');
    const badMd5Res = batch.results.find((r) => r.name === 'bad-md5.nano-preset.json');
    const backupRes = batch.results.find((r) => r.name === 'full.nano-backup.json');
    const capRejects = batch.results.filter((r) => r.code === 'capture.forbidden');
    check('importPayloads rejects .cns/.nam/.bin, rejects bad IR MD5, detects backup, and caches valid IR WAV',
      batch.ok && capRejects.length === 3
      && wavImported && wavImported.status === 'imported' && wavImported.hasLocalIr === true
      && fs.existsSync(path.join(libDir, 'irs', wavMd5 + '.wav'))
      && badMd5Res && badMd5Res.status === 'rejected' && /MD5/i.test(badMd5Res.error)
      && backupRes && backupRes.status === 'backup' && backupRes.presetCount > 0,
      { batch: { ok: batch.ok, importedCount: batch.importedCount, backupCount: batch.backupCount, rejectedCount: batch.rejectedCount }, wavImported, badMd5Res });

    // Export JSON: OFF by default (no wav field / no irs folder) vs ON (includes verified irs/*.wav!)
    const exportDirOff = path.join(tmpRoot, 'export-off');
    const expOffPath = path.join(exportDirOff, 'cab-ir.nano-preset.json');
    const expOff = await lib.exportPresetToPath({ library_id: wavImported.id, includeIrWav: false, targetPath: expOffPath });
    const expOffDoc = JSON.parse(fs.readFileSync(expOffPath, 'utf8'));
    check('exportPresetToPath with includeIrWav:false omits cab.wav and writes no irs/ folder',
      expOff.ok && expOff.includedIrWav === false && !expOffDoc.preset.cab.wav && !fs.existsSync(path.join(exportDirOff, 'irs')), expOff);

    const exportDirOn = path.join(tmpRoot, 'export-on');
    const expOnPath = path.join(exportDirOn, 'cab-ir.nano-preset.json');
    const expOn = await lib.exportPresetToPath({ library_id: wavImported.id, includeIrWav: true, targetPath: expOnPath });
    const expOnDoc = JSON.parse(fs.readFileSync(expOnPath, 'utf8'));
    const expWavPath = expOn.irWavFile ? path.join(exportDirOn, expOn.irWavFile) : '';
    check('exportPresetToPath with includeIrWav:true exports valid cab.wav and copies verified WAV',
      expOn.ok && expOn.includedIrWav === true && expOnDoc.preset.cab.wav && expOnDoc.preset.cab.wav.md5 === wavMd5
      && fs.existsSync(expWavPath) && fs.readFileSync(expWavPath).equals(wavBytes), expOn);

    // Astra P1 (2): Existing different-content sibling WAV must NEVER be overwritten on export!
    {
      const collideDir = path.join(tmpRoot, 'export-collide');
      fs.mkdirSync(path.join(collideDir, 'irs'), { recursive: true });
      const existingWavName = path.basename(expOn.irWavFile);
      const existingWavPath = path.join(collideDir, 'irs', existingWavName);
      const existingSentinel = makeMinimalWav(16);
      fs.writeFileSync(existingWavPath, existingSentinel);
      const collideTarget = path.join(collideDir, 'cab-ir.nano-preset.json');
      const expCol = await lib.exportPresetToPath({ library_id: wavImported.id, includeIrWav: true, targetPath: collideTarget });
      const afterExisting = fs.readFileSync(existingWavPath);
      const expColDoc = expCol.ok ? JSON.parse(fs.readFileSync(collideTarget, 'utf8')) : null;
      const newWavPath = expCol.ok && expCol.irWavFile ? path.join(collideDir, expCol.irWavFile) : '';
      check('Astra P1 (2): exportPresetToPath never clobbers an existing different-content sibling WAV',
        expCol.ok && afterExisting.equals(existingSentinel)
        && expCol.irWavFile !== ('irs/' + existingWavName)
        && expColDoc && expColDoc.preset.cab.wav.file === expCol.irWavFile
        && fs.existsSync(newWavPath) && fs.readFileSync(newWavPath).equals(wavBytes),
        { expCol, existingPreserved: afterExisting.equals(existingSentinel) });
    }

    // Astra P1 (4) + Round-2 P2 (4): Non-audio RIFF/WAVE payloads with VALID RIFF length must reach chunk parsing and fail inside fmt/data validation!
    {
      // Case A: valid RIFF length, JUNK chunk only (no fmt/data chunks) -> fails inside checkWav ("no format chunk")
      const junkWav = Buffer.alloc(48);
      junkWav.write('RIFF', 0, 'ascii');
      junkWav.writeUInt32LE(40, 4); // exact valid RIFF size = 48 - 8
      junkWav.write('WAVE', 8, 'ascii');
      junkWav.write('JUNK', 12, 'ascii');
      junkWav.writeUInt32LE(28, 16);
      const junkMd5 = crypto.createHash('md5').update(junkWav).digest('hex');
      const junkPreset = makePreset({
        name: 'Junk WAV Tone',
        cab: { source: 'cloud', cloudId: '12345678-abcd-4321-8765-abcdef012345', mic: null, position: null, wav: { file: 'irs/junk.wav', md5: junkMd5 } },
      });
      const junkImp = await lib.importPayloads({
        files: [{ name: 'junk-wav.nano-preset.json', bytes: Buffer.from(JSON.stringify(junkPreset), 'utf8'), irFiles: [{ relPath: 'irs/junk.wav', bytes: junkWav }] }],
      });
      const junkRes = junkImp.results && junkImp.results[0];

      // Case B: valid RIFF length + valid fmt chunk declaring non-PCM/float format 0x0055 (MP3) + data chunk -> rejected inside checkWav!
      const badFmtWav = makeMinimalWav(32);
      badFmtWav.writeUInt16LE(0x0055, 20);
      const badFmtMd5 = crypto.createHash('md5').update(badFmtWav).digest('hex');
      const badFmtPreset = makePreset({
        name: 'Bad Fmt WAV Tone',
        cab: { source: 'cloud', cloudId: '12345678-abcd-4321-8765-abcdef012345', mic: null, position: null, wav: { file: 'irs/badfmt.wav', md5: badFmtMd5 } },
      });
      const badFmtImp = await lib.importPayloads({
        files: [{ name: 'badfmt-wav.nano-preset.json', bytes: Buffer.from(JSON.stringify(badFmtPreset), 'utf8'), irFiles: [{ relPath: 'irs/badfmt.wav', bytes: badFmtWav }] }],
      });
      const badFmtRes = badFmtImp.results && badFmtImp.results[0];

      check('Astra P1 (4) + Round-2 P2 (4): valid-RIFF-length non-audio & non-PCM/float WAVs reach chunk parsing and fail inside fmt/data validation',
        junkImp.ok && junkRes && junkRes.status === 'rejected' && /no format chunk/i.test(junkRes.error || '')
        && !fs.existsSync(path.join(libDir, 'irs', junkMd5 + '.wav'))
        && badFmtImp.ok && badFmtRes && badFmtRes.status === 'rejected' && /not PCM or floating-point/i.test(badFmtRes.error || '')
        && !fs.existsSync(path.join(libDir, 'irs', badFmtMd5 + '.wav')),
        { junkRes, badFmtRes });
    }

    // Astra Round-2 P1 (1): Deduplicated irAssets + aggregate cumulative WAV byte cap on importPayloads & importFromDiskPaths!
    {
      const sharedWav = makeMinimalWav(128);
      const sharedMd5 = crypto.createHash('md5').update(sharedWav).digest('hex');
      const pA = makePreset({ name: 'Shared IR A', cab: { source: 'cloud', cloudId: '12345678-abcd-4321-8765-abcdef012345', mic: null, position: null, wav: { file: 'irs/shared.wav', md5: sharedMd5 } } });
      const pB = makePreset({ name: 'Shared IR B', cab: { source: 'cloud', cloudId: '12345678-abcd-4321-8765-abcdef012345', mic: null, position: null, wav: { file: 'irs/shared.wav', md5: sharedMd5 } } });

      // Deduplicated irAssets payload (single shared WAV buffer referenced by 2 JSONs)
      const dedupRes = await lib.importPayloads({
        irAssets: { 'a0': sharedWav },
        files: [
          { name: 'a.nano-preset.json', bytes: Buffer.from(JSON.stringify(pA), 'utf8'), irRefs: [{ relPath: 'irs/shared.wav', assetKey: 'a0' }] },
          { name: 'b.nano-preset.json', bytes: Buffer.from(JSON.stringify(pB), 'utf8'), irRefs: [{ relPath: 'irs/shared.wav', assetKey: 'a0' }] },
        ],
      });
      // Cumulative aggregate WAV cap (> 32 MiB across distinct assets rejected before decoding!)
      const bigStub = Buffer.alloc(12 * 1024 * 1024);
      const capRes = await lib.importPayloads({
        irAssets: { 'k1': bigStub, 'k2': bigStub, 'k3': bigStub }, // 36 MiB > 32 MiB cap
        files: [{ name: 'a.nano-preset.json', bytes: Buffer.from(JSON.stringify(pA), 'utf8'), irRefs: [{ relPath: 'irs/shared.wav', assetKey: 'k1' }] }],
      });
      check('Astra Round-2 P1 (1): importPayloads supports deduplicated irAssets and rejects cumulative WAV payloads exceeding 32 MiB cap',
        dedupRes.ok && dedupRes.importedCount === 2 && dedupRes.results.every((r) => r.hasLocalIr === true)
        && !capRes.ok && /32 MB|limit/i.test(capRes.error || ''),
        { dedup: { ok: dedupRes.ok, importedCount: dedupRes.importedCount }, capRes });
    }

    // Backup import (add-backup + extract-presets) & invalid manifest flagging in backupGet / backupList
    const impB = await lib.importBackup({ backup: EXAMPLE_BACKUP, mode: 'add-backup' });
    const impExt = await lib.importBackup({ backup: EXAMPLE_BACKUP, mode: 'extract-presets', folder: 'Extracted Backup' });
    check('importBackup supports both add-backup and extract-presets modes',
      impB.ok && impB.backupId && impExt.ok && impExt.extractedCount > 0, { impB, impExt });

    // Astra P1 (3): Malformed finalized backupSha256 MUST flag manifestInvalid AND fail closed on extract/export!
    {
      const manifestPath = path.join(libDir, 'backups', impB.backupId, 'manifest.json');
      const origManifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      const badDigestManifest = { ...origManifest, backupSha256: 'not-a-valid-sha256' };
      fs.writeFileSync(manifestPath, JSON.stringify(badDigestManifest, null, 2) + '\n', 'utf8');

      const badDigestList = await lib.backupList();
      const badDigestItem = badDigestList.backups.find((b) => b.backupId === impB.backupId);
      const badDigestGet = await lib.backupGet({ backupId: impB.backupId });
      const badExtractOne = await lib.extractBackupPreset({ backupId: impB.backupId, presetNumber: 1 });
      const badExtractAll = typeof lib.extractBackupAll === 'function'
        ? await lib.extractBackupAll({ backupId: impB.backupId, folder: 'Blocked' })
        : { ok: false, missingFn: true };
      const badExportBk = await lib.exportBackupToPath({ backupId: impB.backupId, targetPath: path.join(tmpRoot, 'blocked-backup.nano-backup.json') });

      check('Astra P1 (3): malformed finalized backupSha256 flags manifestInvalid and fails closed on extract/export (including Extract All)',
        badDigestItem && badDigestItem.manifestInvalid === true && badDigestItem.manifest === null
        && badDigestGet.ok && badDigestGet.manifestInvalid === true && badDigestGet.manifest === null
        && badDigestGet.warnings.some((w) => w.code === 'manifest.invalid')
        && !badExtractOne.ok && badExtractOne.manifestInvalid === true
        && !badExtractAll.ok && !badExtractAll.missingFn && badExtractAll.manifestInvalid === true
        && !badExportBk.ok && badExportBk.manifestInvalid === true
        && !fs.existsSync(path.join(tmpRoot, 'blocked-backup.nano-backup.json')),
        { badDigestItem, badDigestGetMeta: { ok: badDigestGet.ok, manifestInvalid: badDigestGet.manifestInvalid, warnings: badDigestGet.warnings }, badExtractOne, badExtractAll, badExportBk });

      // Restore valid manifest before next checks
      fs.writeFileSync(manifestPath, JSON.stringify(origManifest, null, 2) + '\n', 'utf8');
    }

    // Astra Round-2 P1 (2): Interrupted first save (in_progress manifest with backupSha256: null) MUST fail closed on export & extraction!
    {
      const inProg = await lib.backupCreate({ startedAt: '2026-12-21T16:00:00Z', manifest: { state: 'in_progress', inProgress: true, originPreset: 1 } });
      const inProgBackupPath = path.join(libDir, 'backups', inProg.backupId, 'backup.nano-backup.json');
      // Simulate interrupted first save where backup.nano-backup.json landed on disk while manifest still has backupSha256: null
      fs.writeFileSync(inProgBackupPath, JSON.stringify(EXAMPLE_BACKUP, null, 2) + '\n', 'utf8');

      const ipGet = await lib.backupGet({ backupId: inProg.backupId });
      const ipExtractOne = await lib.extractBackupPreset({ backupId: inProg.backupId, presetNumber: 1 });
      const ipExtractAll = await lib.extractBackupAll({ backupId: inProg.backupId, folder: 'BlockedInProg' });
      const ipExportPath = path.join(tmpRoot, 'blocked-inprog.nano-backup.json');
      const ipExport = await lib.exportBackupToPath({ backupId: inProg.backupId, targetPath: ipExportPath });

      check('Astra Round-2 P1 (2): in_progress backup with null digest returns digestVerified:false and fails closed on extract/Extract All/export',
        ipGet.ok && ipGet.digestVerified === false
        && !ipExtractOne.ok
        && !ipExtractAll.ok
        && !ipExport.ok
        && !fs.existsSync(ipExportPath),
        { ipGetMeta: { ok: ipGet.ok, digestVerified: ipGet.digestVerified, warnings: ipGet.warnings }, ipExtractOne, ipExtractAll, ipExport });
    }

    // Corrupt manifest.json in imported backup -> backupGet & backupList flag manifestInvalid cleanly!
    const corruptManifestPath = path.join(libDir, 'backups', impB.backupId, 'manifest.json');
    fs.writeFileSync(corruptManifestPath, '{}\n', 'utf8');
    const bList = await lib.backupList();
    const bGet = await lib.backupGet({ backupId: impB.backupId });
    const listedEntry = bList.backups.find((b) => b.backupId === impB.backupId);
    check('backupList and backupGet flag invalid manifests cleanly (manifestInvalid:true + manifest.invalid warning)',
      bList.ok && listedEntry && listedEntry.manifestInvalid === true && listedEntry.manifest === null
      && bGet.ok && bGet.manifestInvalid === true && bGet.manifest === null
      && bGet.warnings.some((w) => w.code === 'manifest.invalid'),
      { listedEntry, bGetMeta: bGet && { ok: bGet.ok, manifestInvalid: bGet.manifestInvalid, warnings: bGet.warnings } });

    // Symlinked manifest.json in backupGet is refused!
    fs.unlinkSync(corruptManifestPath);
    fs.symlinkSync(path.join(libDir, 'index.json'), corruptManifestPath);
    const bGetSym = await lib.backupGet({ backupId: impB.backupId });
    check('backupGet refuses symlinked manifest.json',
      !bGetSym.ok && /symbolic link/i.test(bGetSym.error || ''), bGetSym);

    // Phase C Astra cleanup: direct importFromDiskPaths picker-path test (deduplicated sibling irs/*.wav + symlink refusal)
    {
      const pickDir = path.join(tmpRoot, 'disk-picker');
      fs.mkdirSync(path.join(pickDir, 'irs'), { recursive: true });
      const diskWav = makeMinimalWav(96);
      const diskMd5 = crypto.createHash('md5').update(diskWav).digest('hex');
      fs.writeFileSync(path.join(pickDir, 'irs', 'shared-disk.wav'), diskWav);

      const p1 = makePreset({
        name: 'Disk Pick A',
        cab: { source: 'cloud', cloudId: '12345678-abcd-4321-8765-abcdef012345', mic: null, position: null, wav: { file: 'irs/shared-disk.wav', md5: diskMd5 } },
      });
      const p2 = makePreset({
        name: 'Disk Pick B',
        cab: { source: 'cloud', cloudId: '12345678-abcd-4321-8765-abcdef012345', mic: null, position: null, wav: { file: 'irs/shared-disk.wav', md5: diskMd5 } },
      });
      const p1Path = path.join(pickDir, 'pick-a.nano-preset.json');
      const p2Path = path.join(pickDir, 'pick-b.nano-preset.json');
      const symPresetPath = path.join(pickDir, 'sym.nano-preset.json');
      fs.writeFileSync(p1Path, JSON.stringify(p1, null, 2) + '\n', 'utf8');
      fs.writeFileSync(p2Path, JSON.stringify(p2, null, 2) + '\n', 'utf8');
      fs.symlinkSync(p1Path, symPresetPath);

      const pickRes = await lib.importFromDiskPaths([p1Path, p2Path, symPresetPath]);
      const symEntry = pickRes.results && pickRes.results.find((r) => r.name === 'sym.nano-preset.json');
      check('importFromDiskPaths imports sibling deduplicated irs/*.wav presets and rejects symlinked preset paths',
        pickRes.ok && pickRes.importedCount === 2 && pickRes.rejectedCount === 1
        && pickRes.results.filter((r) => r.status === 'imported').every((r) => r.hasLocalIr === true)
        && symEntry && symEntry.status === 'rejected' && /symbolic link/i.test(symEntry.error || ''),
        { pickRes: pickRes && { ok: pickRes.ok, importedCount: pickRes.importedCount, rejectedCount: pickRes.rejectedCount }, symEntry });
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }

  // The format version: files say 1.0, and 1.0-draft.1 (what editors before 1.0 wrote) is still read. Whatever is written
  // new says 1.0; a stored draft file is never touched.
  {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nano-library-draft-'));
    try {
      const DRAFT = '1.0-draft.1', FINAL = '1.0';
      const libRoot = path.join(tmpRoot, 'library'), presetsDir = path.join(libRoot, 'presets');
      const lib = createPresetLibrary({ dir: libRoot, formatDir: FORMAT_DIR });
      if (lib.currentDir() !== libRoot) throw new Error('This test must only use its temp folder, not ' + lib.currentDir());
      const versionOf = (file) => JSON.parse(fs.readFileSync(file, 'utf8')).formatVersion;
      const storedVersion = (id) => versionOf(path.join(presetsDir, fs.readdirSync(presetsDir).find((f) => f.includes(id.slice(2)))));
      const draftPreset = { ...structuredClone(EXAMPLE_PRESET), formatVersion: DRAFT };
      const draftBackup = { ...structuredClone(EXAMPLE_BACKUP), formatVersion: DRAFT };
      const reads = [FINAL, DRAFT, '1.1', '1.10'], refuses = ['1.01', '1.0.0', '1.0-draft.2', '1.1-draft.1', '2.0', '1.', '1.0 ', '1.0\n', '', 1, 1.1, null, undefined, [FINAL], {}];
      check('the format version is 1.0; every 1.x and 1.0-draft.1 are read, nothing else',
        NanoPresetFormat.VERSION === FINAL && reads.every(NanoPresetFormat.readsVersion) && !refuses.some(NanoPresetFormat.readsVersion),
        [reads.filter((v) => !NanoPresetFormat.readsVersion(v)), refuses.filter(NanoPresetFormat.readsVersion)]);

      // A draft file and a draft backup already on disk, as an earlier editor left them.
      const oldFile = path.join(presetsDir, 'old-one-0a1b2c3d.nano-preset.json');
      const oldBackupDir = path.join(libRoot, 'backups', '2026-12-23-080646');
      const oldBytes = Buffer.from(JSON.stringify(draftPreset, null, 2) + '\n'), oldBackupBytes = Buffer.from(JSON.stringify(draftBackup, null, 2) + '\n');
      fs.mkdirSync(presetsDir, { recursive: true }); fs.mkdirSync(oldBackupDir, { recursive: true });
      fs.writeFileSync(oldFile, oldBytes);
      fs.writeFileSync(path.join(oldBackupDir, 'backup.nano-backup.json'), oldBackupBytes);
      fs.writeFileSync(path.join(oldBackupDir, 'manifest.json'), JSON.stringify({
        schemaVersion: 1, backupId: '2026-12-23-080646', state: 'complete', inProgress: false, interrupted: false, incomplete: false,
        startedAt: '2026-12-23T08:06:46Z', finishedAt: '2026-12-23T08:10:00Z', counts: { ok: 0, empty: 0, partial: 0, failed: 0 },
        backupSha256: crypto.createHash('sha256').update(oldBackupBytes).digest('hex'),
      }, null, 2) + '\n');

      const listed = await lib.list();
      const got = await lib.get({ library_id: 'p_0a1b2c3d' });
      const gotBackup = await lib.backupGet({ backupId: '2026-12-23-080646' });
      check('a stored 1.0-draft.1 preset and backup load, and still say so',
        got.ok && got.preset.formatVersion === DRAFT && gotBackup.ok && gotBackup.digestVerified && gotBackup.backup.formatVersion === DRAFT,
        { listed, got, backup: [gotBackup.ok, gotBackup.error, gotBackup.manifestError] });

      const saved = await lib.save({ preset: draftPreset });
      const dup = await lib.duplicate({ library_id: 'p_0a1b2c3d' });
      const imported = await lib.importPayloads({ files: [{ name: 'old.nano-preset.json', bytes: oldBytes }] });
      const one = await lib.extractBackupPreset({ backupId: '2026-12-23-080646', presetNumber: 1 });
      const all = await lib.extractBackupAll({ backupId: '2026-12-23-080646' });
      const later = await lib.save({ preset: { ...structuredClone(EXAMPLE_PRESET), formatVersion: '1.1' } });
      const ids = [later.id, saved.id, dup.id, imported.ok && imported.results[0].id, one.id, ...(all.extractedIds || [])];
      check('save, duplicate, import and extract write 1.0 from a 1.0-draft.1 or 1.1 source',
        ids.length > 5 && ids.every((id) => id && storedVersion(id) === FINAL), ids);

      const outPreset = path.join(tmpRoot, 'out.nano-preset.json'), outBackup = path.join(tmpRoot, 'out.nano-backup.json');
      const expP = await lib.exportPresetToPath({ library_id: 'p_0a1b2c3d', targetPath: outPreset });
      const expB = await lib.exportBackupToPath({ backupId: '2026-12-23-080646', targetPath: outBackup });
      const added = await lib.importBackup({ backup: draftBackup, mode: 'add-backup' });
      const created = await lib.backupCreate({ startedAt: '2026-12-23T09:00:00Z' });
      const written = await lib.backupSave({ backupId: created.backupId, backup: draftBackup, manifest: { state: 'complete', startedAt: '2026-12-23T09:00:00Z' } });
      const readBack = [added, written].map((r) => r.ok && versionOf(path.join(libRoot, 'backups', r.backupId, 'backup.nano-backup.json')));
      const addedGot = added.ok && await lib.backupGet({ backupId: added.backupId });
      check('exports and new backup files say 1.0, and the checksum in the manifest fits them',
        expP.ok && versionOf(outPreset) === FINAL && expB.ok && versionOf(outBackup) === FINAL
        && readBack.every((v) => v === FINAL) && addedGot.ok && addedGot.digestVerified,
        { expP, expB, readBack, written: written.error });
      const { formatVersion: _a, ...before } = draftBackup, { formatVersion: _b, ...after } = JSON.parse(fs.readFileSync(outBackup, 'utf8'));
      check('only the version differs between the draft and what is written from it', JSON.stringify(before) === JSON.stringify(after));
      check('the stored 1.0-draft.1 files keep their exact bytes',
        fs.readFileSync(oldFile).equals(oldBytes) && fs.readFileSync(path.join(oldBackupDir, 'backup.nano-backup.json')).equals(oldBackupBytes));
      // A later 1.x: written as 1.0, but the warning about the file as it came reaches the caller.
      const NEWER = /^formatVersion: The file has version 1\.1 of the format/;
      const newerPreset = { ...structuredClone(EXAMPLE_PRESET), formatVersion: '1.1' }, newerBackup = { ...structuredClone(EXAMPLE_BACKUP), formatVersion: '1.1' };
      const warned = (r) => Boolean(r && r.ok && r.warnings && r.warnings.filter((w) => NEWER.test(w)).length === 1);
      const quiet = (r) => Boolean(r && r.ok && !(r.warnings || []).some((w) => NEWER.test(w)));
      const saved11 = await lib.save({ preset: newerPreset }), import11 = await lib.importPayloads({ files: [{ name: 'new.nano-preset.json', bytes: Buffer.from(JSON.stringify(newerPreset)) }] });
      const added11 = await lib.importBackup({ backup: newerBackup, mode: 'add-backup' }), taken11 = await lib.importBackup({ backup: newerBackup, mode: 'extract-presets' });
      const created11 = await lib.backupCreate({ startedAt: '2026-12-23T10:00:00Z' });
      const written11 = await lib.backupSave({ backupId: created11.backupId, backup: newerBackup, manifest: { state: 'complete', startedAt: '2026-12-23T10:00:00Z' } });
      check('format.newer of a 1.1 file survives save, import, both backup imports and backupSave',
        warned(saved11) && warned({ ...import11.results[0], ok: import11.ok }) && warned(added11) && warned(taken11)
        && written11.ok && written11.warnings.some((w) => w.code === 'format.newer' && w.path === 'formatVersion'),
        { saved11, import11, added11: added11.warnings, taken11: taken11.warnings, written11: written11.warnings });
      check('… and all of it is stored as 1.0, in the index too; 1.0 and 1.0-draft.1 bring no such warning',
        storedVersion(saved11.id) === FINAL && taken11.extractedIds.every((id) => storedVersion(id) === FINAL)
        && [added11, written11].every((r) => versionOf(path.join(libRoot, 'backups', r.backupId, 'backup.nano-backup.json')) === FINAL)
        && JSON.parse(fs.readFileSync(path.join(libRoot, 'index.json'), 'utf8')).entries[saved11.id].summary.formatVersion === FINAL
        && [saved, dup, one, added].every(quiet));

      // A 1.1 preset and backup lying in the library, put there by a later editor.
      fs.writeFileSync(path.join(presetsDir, 'later-0a1b2c4e.nano-preset.json'), JSON.stringify(newerPreset));
      const laterDir = path.join(libRoot, 'backups', '2026-12-23-101010'), laterBytes = Buffer.from(JSON.stringify(newerBackup));
      fs.mkdirSync(laterDir);
      fs.writeFileSync(path.join(laterDir, 'backup.nano-backup.json'), laterBytes);
      fs.writeFileSync(path.join(laterDir, 'manifest.json'), JSON.stringify({ schemaVersion: 1, backupId: '2026-12-23-101010', state: 'complete', inProgress: false, backupSha256: crypto.createHash('sha256').update(laterBytes).digest('hex') }));
      const from11 = [await lib.duplicate({ library_id: 'p_0a1b2c4e' }), await lib.extractBackupPreset({ backupId: '2026-12-23-101010', presetNumber: 1 }), await lib.extractBackupAll({ backupId: '2026-12-23-101010' })];
      check('format.newer survives duplicate and extract from stored 1.1 files', from11.every(warned), from11.map((r) => [r.ok, r.error, r.warnings]));

      // The assistants' save_preset_to_library: the page's own code (pro/agent.js) on this library.
      const contract = JSON.parse(fs.readFileSync(path.join(ROOT, 'mcp', 'tools.json'), 'utf8'));
      const page = {
        console, setTimeout, clearTimeout, setInterval, clearInterval, structuredClone,
        log() {}, state: { connected: false }, NanoLive: { presetToken: () => null },
        document: { getElementById: () => null, querySelector: () => null, querySelectorAll: () => [] },
        nanoLibrary: lib, __nanoAgentUI: { ui: { links: 0 }, addGeneralRows() {} },
        nanoAgent: { contract: async () => contract, status: async () => null, onCall() {}, onStatus() {}, onConnected() {}, onCancel() {} },
      };
      page.window = page;
      vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'pro', 'agent.js'), 'utf8'), page, { filename: 'agent.js' });
      const mcp11 = await page.__agent.run('save_preset_to_library', { preset: newerPreset }), mcp10 = await page.__agent.run('save_preset_to_library', { preset: EXAMPLE_PRESET });
      check('MCP save_preset_to_library passes format.newer of a 1.1 preset on, stores 1.0, and says nothing for 1.0',
        warned({ ok: mcp11.ok, ...mcp11.result }) && storedVersion(mcp11.result.id) === FINAL && quiet({ ok: mcp10.ok, ...mcp10.result }), [mcp11, mcp10]);

      const other = await Promise.all(['1.01', '1.0-draft.2', '2.0'].map((v) => lib.save({ preset: { ...draftPreset, formatVersion: v } })));
      check('any other version is refused, not turned into 1.0', other.every((r) => !r.ok && r.errors.some((e) => e.code === 'format.version')), other);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  }

  console.log(`library-test: ${passed}/${passed + failed} passed`);
  if (failed > 0) process.exit(1);
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
