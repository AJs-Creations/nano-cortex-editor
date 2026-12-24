// Nano Cortex Editor — pure offline local library logic (Phase C).
// Zero DOM, zero Electron: loaded in pro/index.html (window.NanoLibraryCore) and required directly in Node tests.
((root) => {
  'use strict';

  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const FORBIDDEN_CAPTURE_EXT = /\.(cns|nam|bin|aidata)$/i;
  const CAPTURE_REJECT_MESSAGE = 'Capture files can’t be stored in the preset library. Presets reference captures on Cortex Cloud or your pedal.';

  const CHAIN_KEYS = Object.freeze(['gate', 'pre1', 'pre2', 'capture', 'cab', 'post1', 'post2', 'post3']);
  const FX_SLOTS = Object.freeze(['pre1', 'pre2', 'post1', 'post2', 'post3']);
  const STAGE_LABELS = Object.freeze({
    gate: 'Gate',
    pre1: 'Pre 1',
    pre2: 'Pre 2',
    capture: 'Capture',
    cab: 'Cab / IR',
    post1: 'Post 1',
    post2: 'Post 2',
    post3: 'Post 3',
  });

  // Matches pro/ui.js stageColor() + READABLE + upstream FX_COLORS verbatim (and Mac Theme.category).
  const CATEGORY_COLORS = Object.freeze({
    gate: '#959595',
    capture: '#e44a5d',
    cab: '#ff7000',
    drive: '#f5a623',
    overdrive: '#f5a623',
    distortion: '#f5a623',
    fuzz: '#f5a623',
    compressor: '#4ecdc4',
    dynamics: '#4ecdc4',
    pitch: '#e056fd',
    wah: '#26de81',
    filter: '#26de81',
    modulation: '#8f78ff',
    chorus: '#8f78ff',
    flanger: '#8f78ff',
    phaser: '#8f78ff',
    tremolo: '#8f78ff',
    vibrato: '#8f78ff',
    equalizer: '#4a9eff',
    eq: '#4a9eff',
    delay: '#00d2d3',
    reverb: '#f570d6',
    utility: '#959595',
  });

  const DEFAULT_LOUDNESS_SAFETY = Object.freeze({
    ampLevelStep: 2.0,
    captureVolumeDbStep: 6.0,
    captureVolumeDbMax: 6.0,
    cabLevelDbStep: 6.0,
    cabLevelDbMax: 3.0,
  });

  const HTML_ESCAPE_MAP = Object.freeze({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
    '`': '&#96;',
  });

  function escapeHtml(value) {
    return String(value === undefined || value === null ? '' : value)
      .replace(/[&<>"'`]/g, (ch) => HTML_ESCAPE_MAP[ch]);
  }

  function isValidCloudUuid(value) {
    if (typeof value !== 'string') return false;
    const s = value.trim();
    return UUID_RE.test(s);
  }

  function normalizedCloudUuid(value) {
    return isValidCloudUuid(value) ? value.trim().toLowerCase() : null;
  }

  function categoryColorFor(category) {
    const key = String(category || '').trim().toLowerCase();
    return CATEGORY_COLORS[key] || CATEGORY_COLORS.utility;
  }

  function classifyDroppedFilename(filename) {
    const raw = String(filename || '').trim();
    const base = raw.split(/[\\/]/).pop() || '';
    if (!base) return { kind: 'invalid', allowed: false, code: 'file.empty', message: 'Unnamed file cannot be imported.' };
    if (FORBIDDEN_CAPTURE_EXT.test(base)) {
      return { kind: 'capture', allowed: false, code: 'capture.forbidden', message: CAPTURE_REJECT_MESSAGE };
    }
    if (/\.nano-backup\.json$/i.test(base)) {
      return { kind: 'backup', allowed: true, code: 'ok', message: '' };
    }
    if (/\.nano-preset\.json$/i.test(base)) {
      return { kind: 'preset', allowed: true, code: 'ok', message: '' };
    }
    if (/\.json$/i.test(base)) {
      return { kind: 'json', allowed: true, code: 'ok', message: '' };
    }
    if (/\.wav$/i.test(base)) {
      return {
        kind: 'wav',
        allowed: false,
        code: 'wav.standalone',
        message: 'Standalone .wav files can’t be imported as presets. Drop a preset folder containing both the .nano-preset.json and irs/*.wav.',
      };
    }
    return {
      kind: 'unsupported',
      allowed: false,
      code: 'file.unsupported',
      message: 'Unsupported file type. Drop .nano-preset.json or .nano-backup.json files.',
    };
  }

  function extractTagCounts(presets) {
    const counts = new Map();
    for (const p of Array.isArray(presets) ? presets : []) {
      const seenInPreset = new Set();
      for (const raw of (p && Array.isArray(p.tags) ? p.tags : [])) {
        const clean = String(raw || '').trim();
        if (!clean) continue;
        const key = clean.toLowerCase();
        if (seenInPreset.has(key)) continue;
        seenInPreset.add(key);
        const cur = counts.get(key);
        if (cur) cur.count++;
        else counts.set(key, { tag: clean, key, count: 1 });
      }
    }
    return [...counts.values()].sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag, undefined, { sensitivity: 'base' }));
  }

  function extractEffectModels(presets) {
    const map = new Map();
    for (const p of Array.isArray(presets) ? presets : []) {
      const effects = (p && p.summary && Array.isArray(p.summary.effects)) ? p.summary.effects : [];
      for (const name of effects) {
        const clean = String(name || '').trim();
        if (!clean) continue;
        const key = clean.toLowerCase();
        if (!map.has(key)) map.set(key, clean);
      }
    }
    return [...map.values()].sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));
  }

  function filterAndSortPresets(presets, opts = {}) {
    const list = Array.isArray(presets) ? presets : [];
    const view = opts.view || 'all';
    const folder = typeof opts.folder === 'string' && opts.folder.trim() ? opts.folder.trim().toLowerCase() : '';
    const activeTags = Array.isArray(opts.tags)
      ? opts.tags.map((t) => String(t || '').trim().toLowerCase()).filter(Boolean)
      : [];
    const query = typeof opts.query === 'string' ? opts.query.trim().toLowerCase() : '';
    const captureSource = typeof opts.captureSource === 'string' ? opts.captureSource.trim().toLowerCase() : '';
    const cabSource = typeof opts.cabSource === 'string' ? opts.cabSource.trim().toLowerCase() : '';
    const effectModel = typeof opts.effectModel === 'string' ? opts.effectModel.trim().toLowerCase() : '';
    const sort = opts.sort || 'updated';
    const nowMs = typeof opts.nowMs === 'number' && Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();
    const recentWindowMs = 14 * 24 * 60 * 60 * 1000;

    let out = list.filter((item) => {
      if (!item || typeof item !== 'object') return false;
      const s = item.summary || {};

      if (view === 'favorites' && !item.favorite) return false;
      if (folder && String(item.folder || '').trim().toLowerCase() !== folder) return false;

      // Multi-tag AND filter
      if (activeTags.length) {
        const itemTags = new Set((Array.isArray(item.tags) ? item.tags : []).map((t) => String(t || '').trim().toLowerCase()));
        for (const req of activeTags) {
          if (!itemTags.has(req)) return false;
        }
      }

      if (captureSource && String(s.captureSource || 'unknown').toLowerCase() !== captureSource) return false;
      if (cabSource && String(s.cabSource || 'unknown').toLowerCase() !== cabSource) return false;
      if (effectModel) {
        const fxList = Array.isArray(s.effects) ? s.effects : [];
        if (!fxList.some((e) => String(e || '').trim().toLowerCase() === effectModel)) return false;
      }

      if (query) {
        const hay = [
          item.name,
          item.notes,
          item.folder,
          ...(Array.isArray(item.tags) ? item.tags : []),
          s.captureName,
          s.cabName,
          s.cabMic,
          ...(Array.isArray(s.effects) ? s.effects : []),
        ].filter(Boolean).join(' ').toLowerCase();
        if (!hay.includes(query)) return false;
      }

      if (view === 'recent') {
        const ts = Date.parse(item.addedAt || item.updatedAt || '');
        if (Number.isFinite(ts) && nowMs - ts > recentWindowMs) return false;
      }

      return true;
    });

    out = [...out];
    if (sort === 'name') {
      out.sort((a, b) => String(a.name || '').localeCompare(String(b.name || ''), undefined, { sensitivity: 'base' }) || String(a.id || '').localeCompare(String(b.id || '')));
    } else if (sort === 'added') {
      out.sort((a, b) => String(b.addedAt || '').localeCompare(String(a.addedAt || '')) || String(a.id || '').localeCompare(String(b.id || '')));
    } else if (sort === 'tempo') {
      out.sort((a, b) => {
        const ta = a.summary && typeof a.summary.tempoBpm === 'number' ? a.summary.tempoBpm : Infinity;
        const tb = b.summary && typeof b.summary.tempoBpm === 'number' ? b.summary.tempoBpm : Infinity;
        if (ta !== tb) return ta - tb;
        return String(a.name || '').localeCompare(String(b.name || ''), undefined, { sensitivity: 'base' });
      });
    } else {
      out.sort((a, b) => String(b.updatedAt || b.addedAt || '').localeCompare(String(a.updatedAt || a.addedAt || '')) || String(a.id || '').localeCompare(String(b.id || '')));
    }

    return out;
  }

  function indexEffectsTable(effectsTable) {
    const byId = new Map();
    const byName = new Map();
    for (const e of (effectsTable && Array.isArray(effectsTable.effects) ? effectsTable.effects : [])) {
      byId.set(e.id, e);
      if (e.name) byName.set(String(e.name).toLowerCase(), e);
      for (const alias of e.aliases || []) byName.set(String(alias).toLowerCase(), e);
    }
    return { byId, byName };
  }

  function formatParamValue(entry) {
    if (!entry || typeof entry !== 'object') return '—';
    if (entry.value === null || entry.value === undefined) {
      return entry.raw !== undefined ? 'Raw ' + entry.raw : '—';
    }
    const base = typeof entry.value === 'number' ? String(entry.value) : String(entry.value);
    return entry.unit ? base + (entry.unit === '%' ? '%' : ' ' + entry.unit) : base;
  }

  function countExpression(preset) {
    const exp = preset && preset.expression;
    if (!exp || typeof exp !== 'object') return { sweeps: 0, switches: 0, total: 0 };
    const sweeps = exp.sweeps && typeof exp.sweeps === 'object' ? Object.keys(exp.sweeps).length : 0;
    const switches = exp.switches && typeof exp.switches === 'object' ? Object.keys(exp.switches).length : 0;
    return { sweeps, switches, total: sweeps + switches };
  }

  function buildOfflineChain(presetDoc, effectsTable) {
    const p = (presetDoc && presetDoc.preset) || presetDoc || {};
    const { byId, byName } = indexEffectsTable(effectsTable);
    const blocks = [];

    // Gate
    const g = p.gate || {};
    blocks.push({
      key: 'gate',
      label: STAGE_LABELS.gate,
      category: 'gate',
      color: categoryColorFor('gate'),
      on: Boolean(g.on),
      empty: false,
      unknown: false,
      unread: false,
      title: 'Noise Gate',
      sub: g.reduction ? formatParamValue(g.reduction) : '—',
    });

    const addFx = (slot) => {
      const fx = p.effects && p.effects[slot];
      if (!fx) {
        blocks.push({
          key: slot,
          label: STAGE_LABELS[slot],
          category: 'utility',
          color: categoryColorFor('utility'),
          on: false,
          empty: true,
          unknown: false,
          unread: false,
          title: 'Empty',
          sub: '',
        });
        return;
      }
      const def = (fx.model && byName.get(String(fx.model).toLowerCase())) || (fx.id && byId.get(fx.id)) || null;
      const cat = (def && def.category) || 'utility';
      const unknown = !def && !fx.model;
      blocks.push({
        key: slot,
        label: STAGE_LABELS[slot],
        category: cat,
        color: categoryColorFor(cat),
        on: Boolean(fx.on),
        empty: false,
        unknown,
        unread: Boolean(fx.unread),
        title: fx.model || (def && def.name) || (fx.id ? 'Unknown #' + fx.id : 'Unknown'),
        sub: fx.unread ? 'Unread' : (unknown ? 'Newer firmware?' : (fx.on ? 'On' : 'Bypassed')),
      });
    };

    addFx('pre1');
    addFx('pre2');

    // Capture
    const cap = p.capture || {};
    blocks.push({
      key: 'capture',
      label: STAGE_LABELS.capture,
      category: 'capture',
      color: categoryColorFor('capture'),
      on: Boolean(cap.on),
      empty: false,
      unknown: false,
      unread: false,
      title: cap.name || 'No Capture',
      sub: cap.source && cap.source !== 'unknown' ? cap.source : '',
    });

    // Cab / IR
    const cab = p.cab || {};
    blocks.push({
      key: 'cab',
      label: STAGE_LABELS.cab,
      category: 'cab',
      color: categoryColorFor('cab'),
      on: Boolean(cab.on),
      empty: false,
      unknown: false,
      unread: false,
      title: cab.name || 'No Cab / IR',
      sub: cab.mic ? cab.mic + (cab.position ? ' · Pos ' + cab.position : '') : (cab.source && cab.source !== 'unknown' ? cab.source : ''),
    });

    addFx('post1');
    addFx('post2');
    addFx('post3');

    return blocks;
  }

  function inspectOfflineBlock(presetDoc, blockKey, effectsTable) {
    const p = (presetDoc && presetDoc.preset) || presetDoc || {};
    const { byId, byName } = indexEffectsTable(effectsTable);
    const key = CHAIN_KEYS.includes(blockKey) ? blockKey : 'capture';

    if (key === 'gate') {
      const g = p.gate || {};
      const rows = [
        { label: 'State', value: g.on ? 'On' : 'Bypassed', raw: null },
        {
          label: 'Reduction',
          value: g.reduction ? formatParamValue(g.reduction) : '—',
          raw: g.reduction && g.reduction.raw !== undefined ? String(g.reduction.raw) : null,
        },
      ];
      return { key, label: STAGE_LABELS.gate, title: 'Noise Gate', color: categoryColorFor('gate'), on: Boolean(g.on), rows, notes: [] };
    }

    if (key === 'capture') {
      const cap = p.capture || {};
      const amp = p.amp || {};
      const cloudId = normalizedCloudUuid(cap.cloudId);
      const rows = [
        { label: 'State', value: cap.on ? 'On' : 'Bypassed', raw: null },
        { label: 'Capture', value: cap.name || '—', raw: null },
        { label: 'Source', value: cap.source || 'unknown', raw: null },
        ...(cap.author ? [{ label: 'Author', value: cap.author, raw: null }] : []),
        ...(cap.slotHint ? [{ label: 'Slot hint', value: 'Slot ' + cap.slotHint, raw: null }] : []),
        ...(cloudId ? [{ label: 'Cortex Cloud ID', value: cloudId, raw: null, mono: true }] : []),
        ...(cap.hash ? [{ label: 'Hash', value: cap.hash, raw: null, mono: true }] : []),
        {
          label: 'Volume',
          value: cap.volume ? formatParamValue(cap.volume) : '—',
          raw: cap.volume && cap.volume.raw !== undefined ? String(cap.volume.raw) : null,
        },
      ];
      for (const [k, lbl] of [['gain', 'Gain'], ['bass', 'Bass'], ['mid', 'Mid'], ['treble', 'Treble'], ['level', 'Level']]) {
        const entry = amp[k];
        rows.push({
          label: 'Amp ' + lbl,
          value: entry ? formatParamValue(entry) : '—',
          raw: entry && entry.raw !== undefined ? String(entry.raw) : null,
        });
      }
      return { key, label: STAGE_LABELS.capture, title: cap.name || 'Capture & Amp', color: categoryColorFor('capture'), on: Boolean(cap.on), cloudId, rows, notes: [] };
    }

    if (key === 'cab') {
      const cab = p.cab || {};
      const toneUnread = cab['x-toneUnread'] === true;   // its level and filters are placeholders
      const rows = [
        { label: 'State', value: cab.on ? 'On' : 'Bypassed', raw: null },
        { label: 'Cab / IR', value: cab.name || '—', raw: null },
        { label: 'Source', value: cab.source || 'unknown', raw: null },
        ...(cab.mic ? [{ label: 'Microphone', value: cab.mic, raw: null }] : []),
        ...(cab.position ? [{ label: 'Mic Position', value: String(cab.position), raw: null }] : []),
        ...(cab.slotHint ? [{ label: 'Slot hint', value: 'Slot ' + cab.slotHint, raw: null }] : []),
        {
          label: 'Level',
          value: toneUnread ? 'Unread' : cab.level ? formatParamValue(cab.level) : '—',
          raw: !toneUnread && cab.level && cab.level.raw !== undefined ? String(cab.level.raw) : null,
        },
        {
          label: 'High Pass',
          value: toneUnread ? 'Unread' : cab.highPass ? formatParamValue(cab.highPass) : '—',
          raw: !toneUnread && cab.highPass && cab.highPass.raw !== undefined ? String(cab.highPass.raw) : null,
        },
        {
          label: 'Low Pass',
          value: toneUnread ? 'Unread' : cab.lowPass ? formatParamValue(cab.lowPass) : '—',
          raw: !toneUnread && cab.lowPass && cab.lowPass.raw !== undefined ? String(cab.lowPass.raw) : null,
        },
      ];
      return { key, label: STAGE_LABELS.cab, title: cab.name || 'Cab / IR', color: categoryColorFor('cab'), on: Boolean(cab.on), rows, notes: toneUnread ? ['The pedal did not report the level and filters when this was saved; importing keeps the pedal’s own values.'] : [] };
    }

    // FX slot
    const fx = p.effects && p.effects[key];
    if (!fx) {
      return {
        key,
        label: STAGE_LABELS[key],
        title: 'Empty Slot',
        color: categoryColorFor('utility'),
        on: false,
        empty: true,
        rows: [{ label: 'State', value: 'No effect assigned', raw: null }],
        notes: [],
      };
    }
    const def = (fx.model && byName.get(String(fx.model).toLowerCase())) || (fx.id && byId.get(fx.id)) || null;
    const cat = (def && def.category) || 'utility';
    const title = fx.model || (def && def.name) || (fx.id ? 'Unknown Effect #' + fx.id : 'Unknown Effect');
    const rows = [
      { label: 'State', value: fx.on ? 'On' : 'Bypassed', raw: null },
      ...(def && def.category ? [{ label: 'Category', value: def.category, raw: null }] : []),
      ...(fx.id !== undefined && fx.id !== null ? [{ label: 'Model ID', value: String(fx.id), raw: null }] : []),
    ];
    const notes = [];
    if (!def && !fx.model) {
      notes.push('This effect ID is from a newer firmware and is unknown to this editor version.');
    }
    if (fx.unread) {
      notes.push('Parameters were not read when exported (switched-off effects are never queried on the pedal).');
    } else if (fx.params && typeof fx.params === 'object') {
      const orderedNames = def && Array.isArray(def.params) ? def.params.map((pr) => pr.name) : [];
      const seen = new Set();
      for (const name of [...orderedNames, ...Object.keys(fx.params)]) {
        if (seen.has(name) || !Object.prototype.hasOwnProperty.call(fx.params, name)) continue;
        seen.add(name);
        const entry = fx.params[name];
        rows.push({
          label: name,
          value: formatParamValue(entry),
          raw: entry && entry.raw !== undefined ? String(entry.raw) : null,
        });
      }
    }
    return { key, label: STAGE_LABELS[key], title, color: categoryColorFor(cat), on: Boolean(fx.on), unread: Boolean(fx.unread), unknown: !def && !fx.model, rows, notes };
  }

  function computeLoudnessNotices({
    plan,
    currentAmpLevelRaw = 0,
    currentCaptureVolumeDb = 0,
    currentCabLevelDb = 0,
    cabLevelKnown = false,
    safety = DEFAULT_LOUDNESS_SAFETY,
  }) {
    if (!plan || !plan.amp || !plan.capture || !plan.cab) return [];
    const S = { ...DEFAULT_LOUDNESS_SAFETY, ...(safety || {}) };
    const EPS = 1e-6;
    const round1 = (n) => Math.round(Number(n) * 10) / 10;
    const fmtDb = (n) => (n > 0 ? '+' : '') + Number(n).toFixed(1) + ' dB';
    const notices = [];

    const curLevel = round1((Number(currentAmpLevelRaw) || 0) / 25.5);
    const nextLevel = round1((Number(plan.amp.level) || 0) / 25.5);
    if (nextLevel > curLevel + S.ampLevelStep + EPS) {
      notices.push('Amp Level rises from ' + curLevel.toFixed(1) + ' to ' + nextLevel.toFixed(1) + '.');
    }

    const curVol = round1(currentCaptureVolumeDb || 0);
    const nextVol = round1(plan.capture.volumeDb || 0);
    if (nextVol > curVol + S.captureVolumeDbStep + EPS || (nextVol > S.captureVolumeDbMax + EPS && nextVol > curVol + EPS)) {
      notices.push('Capture volume rises from ' + fmtDb(curVol) + ' to ' + fmtDb(nextVol) + '.');
    }

    if (cabLevelKnown && plan.cab.tone) {
      const curCab = round1(currentCabLevelDb || 0);
      const nextCab = round1(plan.cab.tone.levelDb || 0);
      if (nextCab > curCab + S.cabLevelDbStep + EPS || (nextCab > S.cabLevelDbMax + EPS && nextCab > curCab + EPS)) {
        notices.push('Cab level rises from ' + fmtDb(curCab) + ' to ' + fmtDb(nextCab) + '.');
      }
    }

    return notices;
  }

  const api = Object.freeze({
    CHAIN_KEYS,
    FX_SLOTS,
    STAGE_LABELS,
    CATEGORY_COLORS,
    DEFAULT_LOUDNESS_SAFETY,
    FORBIDDEN_CAPTURE_EXT,
    CAPTURE_REJECT_MESSAGE,
    escapeHtml,
    isValidCloudUuid,
    normalizedCloudUuid,
    categoryColorFor,
    classifyDroppedFilename,
    extractTagCounts,
    extractEffectModels,
    filterAndSortPresets,
    countExpression,
    buildOfflineChain,
    inspectOfflineBlock,
    computeLoudnessNotices,
  });

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.NanoLibraryCore = api;
})(typeof window !== 'undefined' ? window : globalThis);
