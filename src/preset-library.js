// Shared local preset library store (Item 332, §2.1).
// Pure Node (no Electron): main.js wires it to IPC (`window.nanoLibrary`), and tests pass temporary folders.
//
// Folder layout (shared with the native macOS edition and future iOS app):
//   <libraryDir>/
//     index.json                              # Local-only sidecar (tags, folders, favorites, notes, search cache)
//     presets/<slug>-<short8>.nano-preset.json # Open nano-preset JSON (UTF-8, <= 256 KB; no capture data, no serial)
//     backups/                                # Whole-pedal backups (Phase B)
//     irs/                                    # Optional local cache of Cortex Cloud IR WAVs (NEVER captures)
//     .trash/                                 # Soft-deleted entries
//
// Security & I/O invariants (matching src/preset-files.js):
//   - Renderer never passes filesystem paths; every operation uses opaque IDs (`p_<8hex>`) and structured JSON.
//   - Dot-segments ('.' / '..'), NUL bytes, and symlinks (in root, subdirs, or files) are refused.
//   - Files are opened with O_NOFOLLOW (and O_NONBLOCK on POSIX so FIFOs never block), verified via fstat() to be
//     regular files, and read in strictly bounded chunks up to MAX_PRESET_BYTES / MAX_INDEX_BYTES.
//   - Writes are atomic (exclusive O_NOFOLLOW temp file in the same directory -> fsync -> rename).
//   - Never overwrites an existing preset entry on save.
//   - Hard capture & privacy guard: rejects .cns/.nam/.bin/.aidata files, raw capture/weight payloads, and serial
//     numbers; strips any cab.wav reference when saving into the library.
'use strict';

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const NanoPresetFormat = require('../pro/preset-format');
const { loadFormat, hasDotSegment, checkSafePath, PRESET_EXT, MAX_PRESET_BYTES } = require('./preset-files');

const LIBRARY_FOLDER_NAME = 'Nano Cortex Library';
const INDEX_SCHEMA_VERSION = 1;
const MAX_INDEX_BYTES = 8 * 1024 * 1024;
const READ_CHUNK_BYTES = 64 * 1024;
const SLOTS = Object.freeze(['pre1', 'pre2', 'post1', 'post2', 'post3']);
const ID_RE = /^p_[0-9a-zA-Z_-]{6,32}$/;
const RESERVED_WIN = /^(con|prn|aux|nul|conin\$|conout\$|clock\$|com[0-9¹²³]|lpt[0-9¹²³])$/i;
const FORBIDDEN_CAPTURE_EXT = /\.(cns|nam|bin|aidata)$/i;
const FORBIDDEN_PAYLOAD_KEYS = new Set([
  'cns', 'weights', 'neuralweights', 'modeldata', 'capturedata', 'capturefile',
  'audiodata', 'pcm', 'wavdata', 'rawaudio', 'samples',
]);
const FORBIDDEN_PRIVACY_KEYS = new Set(['serial', 'serialnumber', 'pedalname', 'devicename']);
const O_NOFOLLOW = fs.constants.O_NOFOLLOW || 0;
const O_NONBLOCK = fs.constants.O_NONBLOCK || 0;

function resolveXdgDocumentsDir(env, home) {
  if (env && typeof env.XDG_DOCUMENTS_DIR === 'string' && env.XDG_DOCUMENTS_DIR.trim()) {
    return env.XDG_DOCUMENTS_DIR.trim().replace(/^\$HOME(?=\/|$)/, home);
  }
  const configHome = (env && env.XDG_CONFIG_HOME) || path.join(home, '.config');
  try {
    const raw = fs.readFileSync(path.join(configHome, 'user-dirs.dirs'), 'utf8');
    const m = /^\s*XDG_DOCUMENTS_DIR\s*=\s*"([^"]+)"/m.exec(raw);
    if (m && m[1]) {
      const expanded = m[1].replace(/^\$HOME(?=\/|$)/, home);
      if (path.isAbsolute(expanded)) return expanded;
    }
  } catch { /* fall back to ~/Documents */ }
  return path.join(home, 'Documents');
}

function defaultLibraryDir({ platform = process.platform, env = process.env, home = os.homedir(), documentsDir = null } = {}) {
  if (documentsDir && typeof documentsDir === 'string' && path.isAbsolute(documentsDir)) {
    return path.join(documentsDir, LIBRARY_FOLDER_NAME);
  }
  if (platform === 'darwin') return path.join(home, 'Documents', LIBRARY_FOLDER_NAME);
  if (platform === 'win32') {
    const profile = (env && env.USERPROFILE) || home;
    return path.join(profile, 'Documents', LIBRARY_FOLDER_NAME);
  }
  return path.join(resolveXdgDocumentsDir(env, home), LIBRARY_FOLDER_NAME);
}

function slugifyName(name) {
  let slug = String(name || '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
    .replace(/-+$/g, '');
  if (!slug || RESERVED_WIN.test(slug)) slug = slug ? slug + '-preset' : 'preset';
  return slug;
}

function isAllowedLibraryFilename(kind, filename) {
  const base = String(filename || '');
  if (!base || base.includes('/') || base.includes('\\') || base.includes('\0') || base === '.' || base === '..') return false;
  if (FORBIDDEN_CAPTURE_EXT.test(base)) return false;
  if (kind === 'preset') return base.toLowerCase().endsWith(PRESET_EXT);
  if (kind === 'backup') return base.toLowerCase().endsWith('.nano-backup.json');
  if (kind === 'ir') return base.toLowerCase().endsWith('.wav');
  if (kind === 'meta') return base.toLowerCase().endsWith('.json');
  return false;
}

function isValidRiffWave(buf) {
  return Buffer.isBuffer(buf)
    && buf.length >= 12
    && buf.toString('ascii', 0, 4) === 'RIFF'
    && buf.toString('ascii', 8, 12) === 'WAVE';
}

// Reject capture binary payloads, raw neural weight arrays, and serial numbers / pedal names anywhere in a preset JSON.
function checkNoCaptureOrPrivacyViolation(value, pathStr = '', depth = 0) {
  if (depth > 34) return 'The preset JSON is nested too deeply.';
  if (Array.isArray(value)) {
    if (value.length > 64 && value.every((x) => typeof x === 'number')) {
      return 'Refused: preset JSON contains a large numeric array (' + (pathStr || 'root') + '), which looks like capture weights or audio data.';
    }
    for (let i = 0; i < value.length; i++) {
      const err = checkNoCaptureOrPrivacyViolation(value[i], pathStr + '[' + i + ']', depth + 1);
      if (err) return err;
    }
    return '';
  }
  if (!value || typeof value !== 'object') return '';
  for (const [k, v] of Object.entries(value)) {
    const low = k.toLowerCase();
    const at = pathStr ? pathStr + '.' + k : k;
    if (FORBIDDEN_PAYLOAD_KEYS.has(low)) {
      return 'Refused: capture or audio payload field “' + at + '” cannot be stored in the preset library. Presets reference captures only.';
    }
    if (FORBIDDEN_PRIVACY_KEYS.has(low) && v !== null && v !== undefined && String(v).trim() !== '') {
      return 'Refused: private field “' + at + '” (serial number or pedal name) cannot be stored in a preset file.';
    }
    if (typeof v === 'string' && FORBIDDEN_CAPTURE_EXT.test(v.trim())) {
      return 'Refused: capture file reference “' + at + '” cannot be stored in the preset library.';
    }
    const err = checkNoCaptureOrPrivacyViolation(v, at, depth + 1);
    if (err) return err;
  }
  return '';
}

function stripRawFromPreset(doc) {
  const clone = structuredClone(doc);
  const p = clone && clone.preset;
  if (!p || typeof p !== 'object') return clone;
  const dropRaw = (obj) => {
    if (obj && typeof obj === 'object' && obj.value !== undefined && obj.value !== null && 'raw' in obj) {
      delete obj.raw;
    }
  };
  if (p.gate) dropRaw(p.gate.reduction);
  if (p.amp) for (const k of ['gain', 'bass', 'mid', 'treble', 'level']) dropRaw(p.amp[k]);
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
  // Note: expression.sweeps.*.heel.raw and .toe.raw are required by preset.schema.json and intentionally preserved.
  return clone;
}

function summarizePreset(doc) {
  const p = doc.preset;
  const effectSlots = {};
  const effects = [];
  for (const slot of SLOTS) {
    const fx = p.effects && p.effects[slot];
    const label = fx ? (fx.model || (fx.id ? 'Effect #' + fx.id : null)) : null;
    effectSlots[slot] = label;
    if (label) effects.push(label);
  }
  return {
    formatVersion: doc.formatVersion,
    tempoBpm: p.tempo && typeof p.tempo.value === 'number' ? p.tempo.value : null,
    captureName: (p.capture && p.capture.name) || null,
    captureSource: (p.capture && p.capture.source) || 'unknown',
    captureHash: (p.capture && p.capture.hash) || null,
    cabName: (p.cab && p.cab.name) || null,
    cabSource: (p.cab && p.cab.source) || 'unknown',
    cabMic: (p.cab && p.cab.mic) || null,
    effects,
    effectSlots,
  };
}

function sanitizeTags(rawTags) {
  if (rawTags === undefined || rawTags === null) return [];
  if (!Array.isArray(rawTags)) return null;
  const out = [];
  const seen = new Set();
  for (const t of rawTags) {
    if (typeof t !== 'string') return null;
    const clean = t.trim().replace(/\s+/g, ' ');
    if (!clean) continue;
    if ([...clean].length > 40) return null;
    const key = clean.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      out.push(clean);
    }
    if (out.length > 20) return null;
  }
  return out;
}

function sanitizeFolder(rawFolder) {
  if (rawFolder === undefined || rawFolder === null) return null;
  if (typeof rawFolder !== 'string') return undefined;
  const clean = rawFolder.trim().replace(/\s+/g, ' ');
  if (!clean) return null;
  if ([...clean].length > 64) return undefined;
  return clean;
}

function sanitizeNotes(rawNotes) {
  if (rawNotes === undefined || rawNotes === null) return '';
  if (typeof rawNotes !== 'string') return undefined;
  if ([...rawNotes].length > 2000) return undefined;
  return rawNotes;
}

async function checkSafeDir(dirPath, { allowMissing = false } = {}) {
  if (typeof dirPath !== 'string' || !dirPath || dirPath.includes('\0') || !path.isAbsolute(dirPath)) {
    return 'The library folder path is not valid.';
  }
  if (hasDotSegment(dirPath)) return 'Paths containing "." or ".." segments are not allowed.';
  const SYSTEM_LINKS = process.platform === 'darwin' ? new Set(['/var', '/tmp', '/etc']) : new Set();
  const root = path.parse(dirPath).root;
  const rel = path.relative(root, dirPath);
  let cur = root;
  for (const seg of rel ? rel.split(path.sep).filter(Boolean) : []) {
    cur = path.join(cur, seg);
    if (SYSTEM_LINKS.has(cur)) continue;
    let st;
    try { st = await fs.promises.lstat(cur); } catch (err) {
      if (allowMissing && err && err.code === 'ENOENT') return '';
      return 'Could not access folder: ' + err.message;
    }
    if (st.isSymbolicLink()) return 'Refused to use a symbolic link in the library path.';
    if (!st.isDirectory()) return 'A component of the library path is not a directory.';
  }
  return '';
}

async function readBoundedRegularFile(filePath, maxBytes) {
  const pathErr = await checkSafePath(filePath, { allowMissingTarget: false });
  if (pathErr) return { ok: false, error: pathErr };
  const flags = fs.constants.O_RDONLY | O_NOFOLLOW | O_NONBLOCK;
  let fh;
  try {
    fh = await fs.promises.open(filePath, flags);
  } catch (err) {
    if (err && (err.code === 'ELOOP' || err.code === 'EMLINK')) return { ok: false, error: 'Symbolic links are not allowed.' };
    if (err && err.code === 'ENOENT') return { ok: false, notFound: true, error: 'File not found.' };
    return { ok: false, error: 'Could not open file: ' + err.message };
  }
  try {
    const st = await fh.stat();
    if (!st.isFile()) return { ok: false, error: 'Only regular files are allowed.' };
    if (st.size > maxBytes) return { ok: false, tooLarge: true, error: 'The file exceeds the ' + Math.round(maxBytes / 1024) + ' KB limit.' };
    const chunks = [];
    let total = 0;
    const scratch = Buffer.allocUnsafe(READ_CHUNK_BYTES);
    for (;;) {
      const remaining = (maxBytes + 1) - total;
      const toRead = Math.min(scratch.length, remaining);
      const { bytesRead } = await fh.read(scratch, 0, toRead, null);
      if (bytesRead <= 0) break;
      total += bytesRead;
      if (total > maxBytes) return { ok: false, tooLarge: true, error: 'The file exceeds the ' + Math.round(maxBytes / 1024) + ' KB limit.' };
      chunks.push(Buffer.from(scratch.subarray(0, bytesRead)));
    }
    return { ok: true, bytes: Buffer.concat(chunks, total), mtimeMs: st.mtimeMs };
  } catch (err) {
    return { ok: false, error: 'Could not read file: ' + err.message };
  } finally {
    await fh.close().catch(() => {});
  }
}

async function writeAtomicFile(targetPath, buf, { noOverwrite = false } = {}) {
  const pathErr = await checkSafePath(targetPath, { allowMissingTarget: true });
  if (pathErr) return { ok: false, error: pathErr };
  if (noOverwrite) {
    try {
      await fs.promises.lstat(targetPath);
      return { ok: false, exists: true, error: 'Target preset file already exists.' };
    } catch (err) {
      if (!err || err.code !== 'ENOENT') return { ok: false, error: 'Could not inspect target file: ' + err.message };
    }
  }
  const dir = path.dirname(targetPath);
  const base = path.basename(targetPath);
  const tmpName = '.' + base + '.tmp-' + process.pid + '-' + crypto.randomBytes(6).toString('hex');
  const tmpPath = path.join(dir, tmpName);
  const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | O_NOFOLLOW;
  let fh;
  try {
    fh = await fs.promises.open(tmpPath, flags, 0o644);
  } catch (err) {
    return { ok: false, error: 'Could not create temporary file: ' + err.message };
  }
  try {
    const st = await fh.stat();
    if (!st.isFile()) throw new Error('Temporary path is not a regular file.');
    let offset = 0;
    while (offset < buf.length) {
      const { bytesWritten } = await fh.write(buf, offset, buf.length - offset, null);
      if (bytesWritten <= 0) throw new Error('Short write while saving file.');
      offset += bytesWritten;
    }
    await fh.sync().catch(() => {});
    await fh.close();
    fh = null;
    // Re-check target just before rename so a symlink swapped in cannot be followed or clobbered silently.
    const recheck = await checkSafePath(targetPath, { allowMissingTarget: true });
    if (recheck) throw new Error(recheck);
    if (noOverwrite) {
      try {
        await fs.promises.lstat(targetPath);
        throw new Error('Target preset file already exists.');
      } catch (err) {
        if (!err || err.code !== 'ENOENT') throw err;
      }
    }
    await fs.promises.rename(tmpPath, targetPath);
    const finalStat = await fs.promises.lstat(targetPath);
    return { ok: true, mtimeMs: finalStat.mtimeMs };
  } catch (err) {
    if (fh) await fh.close().catch(() => {});
    await fs.promises.unlink(tmpPath).catch(() => {});
    return { ok: false, error: 'Could not save file atomically: ' + err.message };
  }
}

function createPresetLibrary({ dir, getDir, formatDir, log = () => {} }) {
  let cachedFormat = null;
  let cachedChecker = null;
  let queue = Promise.resolve();

  function currentDir() {
    const d = typeof getDir === 'function' ? getDir() : dir;
    return typeof d === 'string' && d.trim() ? d.trim() : defaultLibraryDir();
  }

  function getFormat() {
    if (!cachedFormat) cachedFormat = loadFormat(formatDir);
    return cachedFormat;
  }

  function getChecker() {
    if (!cachedChecker) cachedChecker = NanoPresetFormat.createChecker(getFormat());
    return cachedChecker;
  }

  function serialized(fn) {
    const job = queue.then(fn, fn);
    queue = job.catch(() => {});
    return job;
  }

  async function ensureStructure(rootDir) {
    const dirErr = await checkSafeDir(rootDir, { allowMissing: true });
    if (dirErr) return { ok: false, error: dirErr };
    try {
      await fs.promises.mkdir(rootDir, { recursive: true });
      for (const sub of ['presets', 'backups', 'irs', '.trash']) {
        const subPath = path.join(rootDir, sub);
        const subErr = await checkSafeDir(subPath, { allowMissing: true });
        if (subErr) return { ok: false, error: subErr };
        await fs.promises.mkdir(subPath, { recursive: true });
      }
    } catch (err) {
      return { ok: false, error: 'Could not prepare library folders: ' + err.message };
    }
    return { ok: true };
  }

  function safePresetRelPath(rel) {
    if (typeof rel !== 'string' || !rel || rel.includes('\0') || rel.includes('\\')) return null;
    if (hasDotSegment(rel)) return null;
    const parts = rel.split('/');
    if (parts.length !== 2 || parts[0] !== 'presets') return null;
    if (!isAllowedLibraryFilename('preset', parts[1])) return null;
    return parts[1];
  }

  function newPresetId(existingEntries) {
    for (let i = 0; i < 64; i++) {
      const id = 'p_' + crypto.randomBytes(4).toString('hex');
      if (!existingEntries[id]) return id;
    }
    return 'p_' + crypto.randomBytes(8).toString('hex');
  }

  function idFromFilename(fileName, usedIds) {
    const m = /-([0-9a-f]{8})\.nano-preset\.json$/i.exec(fileName);
    if (m) {
      const candidate = 'p_' + m[1].toLowerCase();
      if (!usedIds.has(candidate)) return candidate;
    }
    for (let i = 0; i < 64; i++) {
      const id = 'p_' + crypto.randomBytes(4).toString('hex');
      if (!usedIds.has(id)) return id;
    }
    return 'p_' + crypto.randomBytes(8).toString('hex');
  }

  async function loadAndSyncIndex(rootDir) {
    const prep = await ensureStructure(rootDir);
    if (!prep.ok) return prep;

    const indexPath = path.join(rootDir, 'index.json');
    const presetsDir = path.join(rootDir, 'presets');
    let rawIndex = null;
    let indexCorruptOrMissing = false;

    try {
      const st = await fs.promises.lstat(indexPath);
      if (st.isSymbolicLink() || !st.isFile()) {
        return { ok: false, error: 'Library index.json must be a regular file (not a symbolic link).' };
      }
      const rd = await readBoundedRegularFile(indexPath, MAX_INDEX_BYTES);
      if (rd.ok) {
        try {
          const parsed = JSON.parse(rd.bytes.toString('utf8'));
          if (parsed && typeof parsed === 'object' && parsed.schemaVersion === INDEX_SCHEMA_VERSION && parsed.entries && typeof parsed.entries === 'object') {
            rawIndex = parsed;
          } else {
            indexCorruptOrMissing = true;
          }
        } catch {
          indexCorruptOrMissing = true;
        }
      } else {
        indexCorruptOrMissing = true;
      }
    } catch (err) {
      if (err && err.code === 'ENOENT') indexCorruptOrMissing = true;
      else return { ok: false, error: 'Could not inspect library index.json: ' + err.message };
    }

    const oldEntries = (rawIndex && rawIndex.entries) || {};
    const byFile = new Map();
    const bySha = new Map();
    for (const [id, entry] of Object.entries(oldEntries)) {
      if (!ID_RE.test(id) || !entry || typeof entry !== 'object') continue;
      const base = safePresetRelPath(entry.file);
      if (!base) continue;
      byFile.set('presets/' + base, { id, entry });
      if (typeof entry.sha256 === 'string' && entry.sha256) bySha.set(entry.sha256, { id, entry });
    }

    let dirItems;
    try {
      dirItems = await fs.promises.readdir(presetsDir);
    } catch (err) {
      return { ok: false, error: 'Could not read presets folder: ' + err.message };
    }

    const checker = getChecker();
    const nextEntries = {};
    const usedIds = new Set();
    let dirty = indexCorruptOrMissing;
    const nowIso = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
    const folderSet = new Set(Array.isArray(rawIndex && rawIndex.folders) ? rawIndex.folders.filter((f) => typeof f === 'string' && f.trim()).map((f) => f.trim()) : []);

    for (const fileName of dirItems.sort()) {
      if (fileName.startsWith('.')) continue;
      if (!isAllowedLibraryFilename('preset', fileName)) continue;
      const fullPath = path.join(presetsDir, fileName);
      let st;
      try { st = await fs.promises.lstat(fullPath); } catch { continue; }
      if (st.isSymbolicLink() || !st.isFile()) continue;

      const rel = 'presets/' + fileName;
      const prevByFile = byFile.get(rel);
      if (prevByFile && prevByFile.entry.mtimeMs === st.mtimeMs && prevByFile.entry.summary && !usedIds.has(prevByFile.id)) {
        nextEntries[prevByFile.id] = prevByFile.entry;
        usedIds.add(prevByFile.id);
        if (prevByFile.entry.folder) folderSet.add(prevByFile.entry.folder);
        continue;
      }

      const rd = await readBoundedRegularFile(fullPath, MAX_PRESET_BYTES);
      if (!rd.ok) continue;
      const checked = checker.check(rd.bytes);
      if (!checked.ok || checked.kind !== 'preset' || !checked.data) continue;
      if (checkNoCaptureOrPrivacyViolation(checked.data)) continue;

      const sha256 = crypto.createHash('sha256').update(rd.bytes).digest('hex');
      const prev = prevByFile || bySha.get(sha256) || null;
      const id = prev && !usedIds.has(prev.id) ? prev.id : idFromFilename(fileName, usedIds);
      usedIds.add(id);

      const meta = prev ? prev.entry : {};
      const folder = sanitizeFolder(meta.folder) || null;
      if (folder) folderSet.add(folder);
      nextEntries[id] = {
        file: rel,
        sha256,
        mtimeMs: rd.mtimeMs,
        name: checked.data.preset.name,
        tags: sanitizeTags(meta.tags) || [],
        folder,
        favorite: Boolean(meta.favorite),
        notes: typeof meta.notes === 'string' ? meta.notes.slice(0, 2000) : '',
        irMd5: typeof meta.irMd5 === 'string' && /^[0-9a-f]{32}$/i.test(meta.irMd5) ? meta.irMd5.toLowerCase() : null,
        addedAt: typeof meta.addedAt === 'string' && meta.addedAt ? meta.addedAt : nowIso,
        updatedAt: typeof meta.updatedAt === 'string' && meta.updatedAt ? meta.updatedAt : nowIso,
        summary: summarizePreset(checked.data),
      };
      dirty = true;
    }

    if (Object.keys(nextEntries).length !== Object.keys(oldEntries).length) dirty = true;

    const index = {
      schemaVersion: INDEX_SCHEMA_VERSION,
      updatedAt: dirty ? nowIso : ((rawIndex && rawIndex.updatedAt) || nowIso),
      folders: [...folderSet].sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' })),
      entries: nextEntries,
    };

    if (dirty) {
      const wr = await writeAtomicFile(indexPath, Buffer.from(JSON.stringify(index, null, 2) + '\n', 'utf8'));
      if (!wr.ok) return wr;
    }

    return { ok: true, index, rootDir };
  }

  function toListItem(id, entry) {
    const s = entry.summary || {};
    return {
      id,
      name: entry.name,
      tags: Array.isArray(entry.tags) ? [...entry.tags] : [],
      folder: entry.folder || null,
      favorite: Boolean(entry.favorite),
      tempo_bpm: s.tempoBpm !== undefined ? s.tempoBpm : null,
      capture_name: s.captureName || null,
      cab_name: s.cabName || null,
      effects: Array.isArray(s.effects) ? [...s.effects] : [],
      format_version: s.formatVersion || NanoPresetFormat.VERSION,
      updated_at: entry.updatedAt || entry.addedAt || null,
    };
  }

  function sortEntries(items, sort = 'updated') {
    const copy = [...items];
    if (sort === 'name') {
      copy.sort((a, b) => String(a.entry.name || '').localeCompare(String(b.entry.name || ''), undefined, { sensitivity: 'base' }) || a.id.localeCompare(b.id));
    } else if (sort === 'added') {
      copy.sort((a, b) => String(b.entry.addedAt || '').localeCompare(String(a.entry.addedAt || '')) || a.id.localeCompare(b.id));
    } else {
      copy.sort((a, b) => String(b.entry.updatedAt || '').localeCompare(String(a.entry.updatedAt || '')) || a.id.localeCompare(b.id));
    }
    return copy;
  }

  async function list(arg = {}) {
    return serialized(async () => {
      const loaded = await loadAndSyncIndex(currentDir());
      if (!loaded.ok) return loaded;
      const limit = Number.isInteger(arg.limit) ? Math.max(1, Math.min(200, arg.limit)) : 50;
      const offset = Number.isInteger(arg.offset) ? Math.max(0, arg.offset) : 0;
      const sort = arg.sort === 'name' || arg.sort === 'added' ? arg.sort : 'updated';
      const all = sortEntries(Object.entries(loaded.index.entries).map(([id, entry]) => ({ id, entry })), sort);
      const slice = all.slice(offset, offset + limit).map(({ id, entry }) => toListItem(id, entry));
      return { ok: true, total: all.length, offset, limit, library_ready: true, presets: slice };
    });
  }

  async function search(arg = {}) {
    return serialized(async () => {
      const loaded = await loadAndSyncIndex(currentDir());
      if (!loaded.ok) return loaded;
      const limit = Number.isInteger(arg.limit) ? Math.max(1, Math.min(100, arg.limit)) : 50;
      const offset = Number.isInteger(arg.offset) ? Math.max(0, arg.offset) : 0;
      const q = typeof arg.query === 'string' ? arg.query.trim().toLowerCase() : '';
      const tag = typeof arg.tag === 'string' ? arg.tag.trim().toLowerCase() : '';
      const folder = typeof arg.folder === 'string' ? arg.folder.trim().toLowerCase() : '';
      const cap = typeof arg.capture === 'string' ? arg.capture.trim().toLowerCase() : '';
      const cab = typeof arg.cab === 'string' ? arg.cab.trim().toLowerCase() : '';
      const fx = typeof arg.effect === 'string' ? arg.effect.trim().toLowerCase() : '';
      const src = typeof arg.source === 'string' ? arg.source.trim().toLowerCase() : '';
      const fav = typeof arg.favorite === 'boolean' ? arg.favorite : null;

      const matched = [];
      for (const [id, entry] of Object.entries(loaded.index.entries)) {
        const s = entry.summary || {};
        if (fav !== null && Boolean(entry.favorite) !== fav) continue;
        if (tag && !(Array.isArray(entry.tags) && entry.tags.some((t) => t.toLowerCase() === tag))) continue;
        if (folder && String(entry.folder || '').toLowerCase() !== folder) continue;
        if (cap && !String(s.captureName || '').toLowerCase().includes(cap)) continue;
        if (cab && !String(s.cabName || '').toLowerCase().includes(cab)) continue;
        if (fx && !(Array.isArray(s.effects) && s.effects.some((e) => e.toLowerCase().includes(fx)))) continue;
        if (src && String(s.captureSource || '').toLowerCase() !== src && String(s.cabSource || '').toLowerCase() !== src) continue;
        if (q) {
          const hay = [
            entry.name,
            entry.notes,
            entry.folder,
            ...(entry.tags || []),
            s.captureName,
            s.cabName,
            ...(s.effects || []),
          ].filter(Boolean).join(' ').toLowerCase();
          if (!hay.includes(q)) continue;
        }
        matched.push({ id, entry });
      }
      const sorted = sortEntries(matched, 'updated');
      const slice = sorted.slice(offset, offset + limit).map(({ id, entry }) => toListItem(id, entry));
      return { ok: true, total: sorted.length, offset, limit, library_ready: true, presets: slice };
    });
  }

  async function hasLocalIr(rootDir, irMd5) {
    if (!irMd5 || !/^[0-9a-f]{32}$/i.test(irMd5)) return false;
    const wavPath = path.join(rootDir, 'irs', irMd5.toLowerCase() + '.wav');
    const rd = await readBoundedRegularFile(wavPath, 16 * 1024 * 1024);
    return Boolean(rd.ok && isValidRiffWave(rd.bytes));
  }

  async function get(arg = {}) {
    return serialized(async () => {
      const id = typeof arg.library_id === 'string' ? arg.library_id.trim() : '';
      if (!ID_RE.test(id)) return { ok: false, error: 'library_id is not a valid local library preset id.' };
      const includeRaw = arg.include_raw !== false;
      const loaded = await loadAndSyncIndex(currentDir());
      if (!loaded.ok) return loaded;

      const entry = loaded.index.entries[id];
      if (!entry) return { ok: false, notFound: true, error: 'No preset with library_id “' + id + '” exists in the local library.' };
      const base = safePresetRelPath(entry.file);
      if (!base) return { ok: false, error: 'The library entry points to an invalid preset path.' };

      const fullPath = path.join(loaded.rootDir, 'presets', base);
      const rd = await readBoundedRegularFile(fullPath, MAX_PRESET_BYTES);
      if (!rd.ok) return rd;

      const checked = getChecker().check(rd.bytes);
      if (!checked.ok || checked.kind !== 'preset' || !checked.data) {
        return {
          ok: false,
          error: 'The stored preset file failed validation: ' + checked.errors.map((e) => (e.path ? e.path + ': ' : '') + e.message).join(' '),
        };
      }
      const preset = includeRaw ? checked.data : stripRawFromPreset(checked.data);
      const irReady = await hasLocalIr(loaded.rootDir, entry.irMd5);
      return {
        ok: true,
        id,
        name: entry.name,
        tags: Array.isArray(entry.tags) ? [...entry.tags] : [],
        folder: entry.folder || null,
        favorite: Boolean(entry.favorite),
        notes: entry.notes || '',
        added_at: entry.addedAt || null,
        updated_at: entry.updatedAt || null,
        has_local_ir: irReady,
        preset,
        warnings: checked.warnings.map((w) => ({ code: w.code, path: w.path, message: w.message })),
      };
    });
  }

  async function save(arg = {}) {
    return serialized(async () => {
      let doc;
      if (typeof arg.preset === 'string') {
        try { doc = JSON.parse(arg.preset); } catch (err) {
          return { ok: false, error: 'preset is not valid JSON: ' + err.message };
        }
      } else if (arg.preset && typeof arg.preset === 'object' && !Array.isArray(arg.preset)) {
        try { doc = structuredClone(arg.preset); } catch {
          return { ok: false, error: 'preset could not be cloned as plain JSON.' };
        }
      } else {
        return { ok: false, error: 'preset must be a nano-preset JSON object.' };
      }

      const guardErr = checkNoCaptureOrPrivacyViolation(doc);
      if (guardErr) return { ok: false, error: guardErr };

      // Strip any cab.wav reference when saving into the managed library (never leave dangling relative WAV links).
      let strippedWav = false;
      if (doc && doc.preset && doc.preset.cab && typeof doc.preset.cab === 'object' && 'wav' in doc.preset.cab) {
        delete doc.preset.cab.wav;
        strippedWav = true;
      }

      if (arg.name !== undefined && arg.name !== null) {
        if (typeof arg.name !== 'string' || !arg.name.trim()) return { ok: false, error: 'name must be non-empty text (1 to 64 bytes).' };
        if (doc && doc.preset && typeof doc.preset === 'object') doc.preset.name = arg.name.trim();
      }

      const tags = sanitizeTags(arg.tags);
      if (tags === null) return { ok: false, error: 'tags must be a list of up to 20 strings (each at most 40 characters).' };
      const folder = sanitizeFolder(arg.folder);
      if (folder === undefined) return { ok: false, error: 'folder must be text of at most 64 characters.' };
      const notes = sanitizeNotes(arg.notes);
      if (notes === undefined) return { ok: false, error: 'notes must be text of at most 2000 characters.' };
      const favorite = Boolean(arg.favorite);

      const json = JSON.stringify(doc, null, 2) + '\n';
      const buf = Buffer.from(json, 'utf8');
      if (buf.length > MAX_PRESET_BYTES) return { ok: false, error: 'The preset JSON exceeds the 256 KB limit.' };

      const checked = getChecker().check(buf);
      if (!checked.ok || checked.kind !== 'preset' || !checked.data) {
        const errs = checked.errors.length
          ? checked.errors.map((e) => (e.path ? e.path + ': ' : '') + e.message).join(' ')
          : 'This is not a valid nano-preset JSON document.';
        return { ok: false, error: 'Preset validation failed: ' + errs, errors: checked.errors };
      }

      const loaded = await loadAndSyncIndex(currentDir());
      if (!loaded.ok) return loaded;

      const id = newPresetId(loaded.index.entries);
      const short8 = id.slice(2, 10);
      const slug = slugifyName(checked.data.preset.name);
      const fileName = slug + '-' + short8 + PRESET_EXT;
      const rel = 'presets/' + fileName;
      const fullPath = path.join(loaded.rootDir, 'presets', fileName);

      const wr = await writeAtomicFile(fullPath, buf, { noOverwrite: true });
      if (!wr.ok) return wr;

      const nowIso = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
      const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
      loaded.index.entries[id] = {
        file: rel,
        sha256,
        mtimeMs: wr.mtimeMs,
        name: checked.data.preset.name,
        tags,
        folder,
        favorite,
        notes,
        irMd5: null,
        addedAt: nowIso,
        updatedAt: nowIso,
        summary: summarizePreset(checked.data),
      };
      if (folder && !loaded.index.folders.includes(folder)) {
        loaded.index.folders.push(folder);
        loaded.index.folders.sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));
      }
      loaded.index.updatedAt = nowIso;

      const indexWr = await writeAtomicFile(path.join(loaded.rootDir, 'index.json'), Buffer.from(JSON.stringify(loaded.index, null, 2) + '\n', 'utf8'));
      if (!indexWr.ok) {
        // Roll back the orphaned preset file if updating index.json failed.
        await fs.promises.unlink(fullPath).catch(() => {});
        return indexWr;
      }

      const warnings = checked.warnings.map((w) => (w.path ? w.path + ': ' : '') + w.message);
      if (strippedWav) warnings.push('Stripped cab.wav reference when saving into the local library.');
      log('Saved preset ' + id + ' “' + checked.data.preset.name + '” (' + fileName + ', ' + buf.length + ' bytes)');
      return {
        ok: true,
        saved: true,
        id,
        name: checked.data.preset.name,
        tags,
        folder,
        warnings,
      };
    });
  }

  function info() {
    const dirNow = currentDir();
    const defDir = defaultLibraryDir();
    return { ok: true, dir: dirNow, defaultDir: defDir, isCustom: path.resolve(dirNow) !== path.resolve(defDir) };
  }

  async function handle(op, arg = {}) {
    if (op === 'format') {
      try { return { ok: true, ...getFormat() }; }
      catch (err) { return { ok: false, error: 'Could not load the preset format definition: ' + err.message }; }
    }
    if (op === 'list') return list(arg);
    if (op === 'get') return get(arg);
    if (op === 'search') return search(arg);
    if (op === 'save') return save(arg);
    if (op === 'info') return info();
    return { ok: false, error: 'Unknown preset library operation.' };
  }

  return {
    handle,
    list,
    get,
    search,
    save,
    info,
    getFormat,
    currentDir,
  };
}

module.exports = {
  createPresetLibrary,
  defaultLibraryDir,
  slugifyName,
  isAllowedLibraryFilename,
  isValidRiffWave,
  checkNoCaptureOrPrivacyViolation,
  stripRawFromPreset,
  summarizePreset,
  LIBRARY_FOLDER_NAME,
  INDEX_SCHEMA_VERSION,
  ID_RE,
  MAX_PRESET_BYTES,
  MAX_INDEX_BYTES,
};
