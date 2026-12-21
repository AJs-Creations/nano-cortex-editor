// Single-preset JSON export and import (format/FORMAT.md), the shell's side. No Electron here: main.js passes the
// format folder and the native Save / Open dialogs, and tests pass temporary folders and stub dialogs.
//
// Security & I/O invariants:
//   - The page never passes a file path; main owns native dialogs and disk I/O.
//   - Dot-segments ('.' / '..') and symlinks are refused on both open and export.
//   - Files are opened with O_NOFOLLOW (and O_NONBLOCK on POSIX so FIFOs never block), verified via fstat() on the
//     open file descriptor to be regular files, and read in strictly bounded chunks up to MAX_READ_BYTES + 1 bytes
//     so a growing or nonregular file can never exhaust memory or bypass size caps.
'use strict';

const fs = require('fs');
const path = require('path');

const PRESET_EXT = '.nano-preset.json';
const MAX_PRESET_BYTES = 256 * 1024;
const MAX_READ_BYTES = 4 * 1024 * 1024;   // backup cap: lets NanoPresetFormat report file.tooLarge for anything over 256 KB
const READ_CHUNK_BYTES = 64 * 1024;
const FILTERS = [{ name: 'Nano Cortex Preset', extensions: ['json'] }];
const RESERVED_WIN = /^(con|prn|aux|nul|conin\$|conout\$|clock\$|com[0-9¹²³]|lpt[0-9¹²³])$/i;
const O_NOFOLLOW = fs.constants.O_NOFOLLOW || 0;
const O_NONBLOCK = fs.constants.O_NONBLOCK || 0;

function sanitizePresetFilename(name) {
  let base = String(name || '')
    .trim()
    .replace(/\.nano-preset\.json$/i, '')
    .replace(/\.json$/i, '')
    .replace(/[\u0000-\u001f\u007f\\/:*?"<>|]+/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[. ]+|[. ]+$/g, '');
  if (!base || RESERVED_WIN.test(base)) base = base ? base + '-preset' : 'preset';
  if (base.length > 100) base = base.slice(0, 100).replace(/[. ]+$/g, '') || 'preset';
  return base + PRESET_EXT;
}

function hasDotSegment(filePath) {
  return String(filePath || '').split(/[\\/]+/).some((seg) => seg === '.' || seg === '..');
}

// Reject relative paths, NUL bytes, dot-segments, and symbolic links (target or parent directory).
async function checkSafePath(filePath, { allowMissingTarget = false } = {}) {
  if (typeof filePath !== 'string' || !filePath || filePath.includes('\0') || !path.isAbsolute(filePath)) {
    return 'The chosen file path is not valid.';
  }
  if (hasDotSegment(filePath)) {
    return 'Paths containing "." or ".." segments are not allowed.';
  }
  // Check parent directory itself is not a symlink (and check existing ancestors under the OS root, skipping
  // macOS system root links like /var -> private/var and /tmp -> private/tmp).
  const dir = path.dirname(filePath);
  const SYSTEM_LINKS = process.platform === 'darwin' ? new Set(['/var', '/tmp', '/etc']) : new Set();
  const root = path.parse(filePath).root;
  const relDir = path.relative(root, dir);
  let cur = root;
  for (const seg of relDir ? relDir.split(path.sep).filter(Boolean) : []) {
    cur = path.join(cur, seg);
    if (SYSTEM_LINKS.has(cur)) continue;
    let st;
    try { st = await fs.promises.lstat(cur); } catch (err) {
      if (allowMissingTarget && err && err.code === 'ENOENT') break;
      return 'Could not access folder: ' + err.message;
    }
    if (st.isSymbolicLink()) return 'Refused to use a symbolic link in the folder path.';
    if (!st.isDirectory()) return 'The parent path is not a directory.';
  }
  try {
    const st = await fs.promises.lstat(filePath);
    if (st.isSymbolicLink()) return 'Symbolic links are not allowed.';
    if (!st.isFile()) return 'Only regular files are allowed.';
  } catch (err) {
    if (!(allowMissingTarget && err && err.code === 'ENOENT')) {
      return 'Could not inspect file: ' + err.message;
    }
  }
  return '';
}

async function readBoundedFile(filePath, maxBytes) {
  const flags = fs.constants.O_RDONLY | O_NOFOLLOW | O_NONBLOCK;
  let fh;
  try {
    fh = await fs.promises.open(filePath, flags);
  } catch (err) {
    if (err && (err.code === 'ELOOP' || err.code === 'EMLINK')) return { ok: false, error: 'Symbolic links are not allowed.' };
    return { ok: false, error: 'Could not open file: ' + err.message };
  }
  try {
    const st = await fh.stat();
    if (!st.isFile()) return { ok: false, error: 'Only regular files are allowed.' };
    if (st.size > maxBytes) return { ok: true, tooLarge: true, size: st.size };
    const chunks = [];
    let total = 0;
    const scratch = Buffer.allocUnsafe(READ_CHUNK_BYTES);
    for (;;) {
      const remaining = (maxBytes + 1) - total;
      const toRead = Math.min(scratch.length, remaining);
      const { bytesRead } = await fh.read(scratch, 0, toRead, null);
      if (bytesRead <= 0) break;
      total += bytesRead;
      if (total > maxBytes) return { ok: true, tooLarge: true, size: total };
      chunks.push(Buffer.from(scratch.subarray(0, bytesRead)));
    }
    return { ok: true, bytes: Buffer.concat(chunks, total) };
  } catch (err) {
    return { ok: false, error: 'Could not read file: ' + err.message };
  } finally {
    await fh.close().catch(() => {});
  }
}

async function writeSafeFile(filePath, buf) {
  const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | O_NOFOLLOW;
  let fh;
  try {
    fh = await fs.promises.open(filePath, flags, 0o644);
  } catch (err) {
    if (err && (err.code === 'ELOOP' || err.code === 'EMLINK')) return { ok: false, error: 'Symbolic links are not allowed.' };
    return { ok: false, error: 'Could not open file for writing: ' + err.message };
  }
  try {
    const st = await fh.stat();
    if (!st.isFile()) return { ok: false, error: 'Refused to write to a non-regular file.' };
    let offset = 0;
    while (offset < buf.length) {
      const { bytesWritten } = await fh.write(buf, offset, buf.length - offset, null);
      if (bytesWritten <= 0) return { ok: false, error: 'Short write while saving file.' };
      offset += bytesWritten;
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: 'Could not write the file: ' + err.message };
  } finally {
    await fh.close().catch(() => {});
  }
}

function loadFormat(formatDir) {
  const read = (file) => JSON.parse(fs.readFileSync(path.join(formatDir, file), 'utf8'));
  return {
    presetSchema: read('preset.schema.json'),
    backupSchema: read('backup.schema.json'),
    effects: read('effects.json'),
  };
}

// formatDir: path to format/.
// chooseSave({ title, defaultName, filters }): resolves to file path or null when cancelled.
// chooseOpen({ title, filters }): resolves to file path or null when cancelled.
function createPresetFiles({ formatDir, chooseSave, chooseOpen, log = () => {} }) {
  let cachedFormat = null;
  function getFormat() {
    if (!cachedFormat) cachedFormat = loadFormat(formatDir);
    return cachedFormat;
  }

  async function save(arg) {
    const json = arg && typeof arg.json === 'string' ? arg.json : null;
    if (json === null) return { ok: false, error: 'Nothing to export.' };
    const buf = Buffer.from(json, 'utf8');
    if (buf.length > MAX_PRESET_BYTES) return { ok: false, error: 'The preset file is larger than 256 KB.' };
    const defaultName = sanitizePresetFilename(arg.suggestedName);
    const file = await chooseSave({ title: 'Export Preset', defaultName, filters: FILTERS });
    if (!file) return { canceled: true };
    const pathErr = await checkSafePath(file, { allowMissingTarget: true });
    if (pathErr) {
      log('Refused export path: ' + pathErr);
      return { ok: false, error: pathErr };
    }
    try {
      await fs.promises.mkdir(path.dirname(file), { recursive: true });
    } catch (err) {
      return { ok: false, error: 'Could not create target folder: ' + err.message };
    }
    const wr = await writeSafeFile(file, buf);
    if (!wr.ok) {
      log('Could not export preset: ' + wr.error);
      return wr;
    }
    const name = path.basename(file);
    log('Exported preset to ' + name + ' (' + buf.length + ' bytes)');
    return { ok: true, name };
  }

  async function open() {
    const file = await chooseOpen({ title: 'Import Preset', filters: FILTERS });
    if (!file) return { canceled: true };
    const name = path.basename(file);
    const pathErr = await checkSafePath(file, { allowMissingTarget: false });
    if (pathErr) {
      log('Refused import path ' + name + ': ' + pathErr);
      return { ok: false, error: pathErr };
    }
    const rd = await readBoundedFile(file, MAX_READ_BYTES);
    if (!rd.ok) return rd;
    if (rd.tooLarge) return { ok: true, name, tooLarge: true, size: rd.size };
    log('Opened preset file ' + name + ' (' + rd.bytes.length + ' bytes)');
    return { ok: true, name, bytes: rd.bytes };
  }

  async function handle(op, arg = {}) {
    if (op === 'format') {
      try { return { ok: true, ...getFormat() }; }
      catch (err) { return { ok: false, error: 'Could not load the preset format definition: ' + err.message }; }
    }
    if (op === 'export') return save(arg);
    if (op === 'open') return open();
    return { ok: false, error: 'Unknown preset file operation.' };
  }

  return { handle, getFormat };
}

module.exports = { createPresetFiles, sanitizePresetFilename, hasDotSegment, checkSafePath, loadFormat, PRESET_EXT, MAX_PRESET_BYTES, MAX_READ_BYTES, FILTERS };
