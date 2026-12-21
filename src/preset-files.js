// Single-preset JSON export and import (format/FORMAT.md), the shell's side. No Electron here: main.js passes the
// format folder and the native Save / Open dialogs, and tests pass temporary folders and stub dialogs.
//
// The page never passes a file path: it sends sanitized preset JSON for export and receives the file name + bytes
// back on import. Export refuses payloads past MAX_PRESET_BYTES; import checks file size before reading so a huge
// file never fills memory.
'use strict';

const fs = require('fs');
const path = require('path');

const PRESET_EXT = '.nano-preset.json';
const MAX_PRESET_BYTES = 256 * 1024;
const MAX_READ_BYTES = 4 * 1024 * 1024;   // backup cap: lets NanoPresetFormat report file.tooLarge for anything over 256 KB
const FILTERS = [{ name: 'Nano Cortex Preset', extensions: ['json'] }];
const RESERVED_WIN = /^(con|prn|aux|nul|conin\$|conout\$|clock\$|com[0-9¹²³]|lpt[0-9¹²³])$/i;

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
    const bytes = Buffer.byteLength(json, 'utf8');
    if (bytes > MAX_PRESET_BYTES) return { ok: false, error: 'The preset file is larger than 256 KB.' };
    const defaultName = sanitizePresetFilename(arg.suggestedName);
    const file = await chooseSave({ title: 'Export Preset', defaultName, filters: FILTERS });
    if (!file) return { canceled: true };
    try {
      await fs.promises.mkdir(path.dirname(file), { recursive: true });
      await fs.promises.writeFile(file, json, 'utf8');
      const name = path.basename(file);
      log('Exported preset to ' + name + ' (' + bytes + ' bytes)');
      return { ok: true, name };
    } catch (err) {
      log('Could not export preset: ' + err.message);
      return { ok: false, error: 'Could not write the file: ' + err.message };
    }
  }

  async function open() {
    const file = await chooseOpen({ title: 'Import Preset', filters: FILTERS });
    if (!file) return { canceled: true };
    const name = path.basename(file);
    let stat;
    try { stat = await fs.promises.stat(file); } catch (err) {
      return { ok: false, error: 'Could not read ' + name + ': ' + err.message };
    }
    if (stat.size > MAX_READ_BYTES) {
      return { ok: true, name, tooLarge: true, size: stat.size };
    }
    try {
      const bytes = await fs.promises.readFile(file);
      log('Opened preset file ' + name + ' (' + bytes.length + ' bytes)');
      return { ok: true, name, bytes };
    } catch (err) {
      return { ok: false, error: 'Could not read ' + name + ': ' + err.message };
    }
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

module.exports = { createPresetFiles, sanitizePresetFilename, loadFormat, PRESET_EXT, MAX_PRESET_BYTES, MAX_READ_BYTES, FILTERS };
