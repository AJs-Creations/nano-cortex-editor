// Nano Cortex Editor — Phase C: Offline Local Preset Library UI.
// Renders a three-pane Library view inside #libraryView (pro/index.html) that works 100% offline
// without any pedal connected. All user-supplied text is rendered exclusively via DOM textContent
// (zero innerHTML), and all disk I/O runs through window.nanoLibrary IPCs using opaque IDs.
(() => {
  'use strict';

  const U = window.__nanoAgentUI;
  const C = window.NanoLibraryCore;
  if (!U || !C) return;

  const rootEl = document.getElementById('libraryView');
  if (!rootEl) return;

  const el = U.el;
  const libBridge = () => window.nanoLibrary || null;

  const uiState = {
    loaded: false,
    loading: false,
    loadError: '',
    presetsFailed: true,       // which list loadError is about: the other one still shows
    backupsFailed: true,
    presets: [],
    folders: [],
    backups: [],
    effectsTable: null,

    // Navigation & filters
    quickView: 'all',          // 'all' | 'favorites' | 'recent' | 'backups'
    selectedFolder: null,      // string | null
    selectedTags: [],          // string[] (lowercase keys, multi-tag AND)
    query: '',
    captureSource: '',
    cabSource: '',
    effectModel: '',
    sort: 'updated',           // 'updated' | 'name' | 'added' | 'tempo'
    layout: 'list',            // 'list' | 'grid'

    // Selection & inspector
    selectedPresetId: null,
    selectedPresetDetail: null,
    selectedBlock: 'capture',
    detailLoading: false,
    detailError: '',

    selectedBackupId: null,
    selectedBackupDetail: null,
    backupDetailLoading: false,
    backupDetailError: '',

    // Inline drop alert banner
    dropAlert: null,           // { tone: 'err' | 'warn' | 'ok', text: string } | null
    dragDepth: 0,
    metaSaveStatus: '',
  };

  let searchTimer = null;
  let detailReqSeq = 0;
  let backupReqSeq = 0;
  let metaMutationChain = Promise.resolve();
  let sendBtnRef = null;
  let backupStartBtnRef = null;

  function setDropAlert(tone, text) {
    uiState.dropAlert = text ? { tone, text } : null;
    renderDropAlert();
  }

  async function ensureEffectsTable() {
    if (uiState.effectsTable) return uiState.effectsTable;
    try {
      const fmt = await U.ensurePresetFormat();
      if (fmt && fmt.effects) uiState.effectsTable = fmt.effects;
    } catch { /* fallback to bridge format */ }
    if (!uiState.effectsTable && libBridge() && libBridge().format) {
      try {
        const res = await libBridge().format();
        if (res && res.ok && res.effects) uiState.effectsTable = res.effects;
      } catch { /* ignore */ }
    }
    return uiState.effectsTable;
  }

  async function refreshAll({ keepSelection = true } = {}) {
    const bridge = libBridge();
    if (!bridge) {
      uiState.loaded = true;
      uiState.loadError = 'The local preset library is only available in the desktop app.';
      renderLibrary();
      return;
    }
    uiState.loading = true;
    uiState.loadError = '';
    uiState.presetsFailed = true;
    uiState.backupsFailed = true;
    renderLibrary();
    try {
      await ensureEffectsTable();
      const [bRes, bkRes] = await Promise.all([
        bridge.browse ? bridge.browse() : Promise.resolve({ ok: false, error: 'Library browse unavailable.' }),
        (async () => (bridge.backupList ? bridge.backupList() : { ok: true, backups: [] }))()
          .catch((err) => ({ ok: false, error: err && err.message })),   // the presets still load
      ]);
      if (!bRes || !bRes.ok) {
        uiState.loadError = (bRes && bRes.error) || 'Could not load the local library.';
      } else {
        uiState.presets = Array.isArray(bRes.presets) ? bRes.presets : [];
        uiState.folders = Array.isArray(bRes.folders) ? bRes.folders : [];
        uiState.presetsFailed = false;
      }
      if (bkRes && bkRes.ok && Array.isArray(bkRes.backups)) {
        uiState.backups = bkRes.backups;
        uiState.backupsFailed = false;
      } else {
        uiState.backups = [];
        uiState.loadError = uiState.loadError || (bkRes && bkRes.error) || 'Could not load the pedal backups.';
      }
      if (uiState.selectedFolder && !uiState.folders.some((f) => f.toLowerCase() === uiState.selectedFolder.toLowerCase())) {
        uiState.selectedFolder = null;
      }
      if (!keepSelection || (uiState.selectedPresetId && !uiState.presets.some((p) => p.id === uiState.selectedPresetId))) {
        uiState.selectedPresetId = null;
        uiState.selectedPresetDetail = null;
      }
      if (uiState.selectedBackupId && !uiState.backups.some((b) => b.backupId === uiState.selectedBackupId)) {
        uiState.selectedBackupId = null;
        uiState.selectedBackupDetail = null;
      }
      uiState.loaded = true;
    } catch (err) {
      uiState.loadError = (err && err.message) || 'Could not load the local library.';
    } finally {
      uiState.loading = false;
      renderLibrary();
      if (uiState.selectedPresetId) void loadPresetDetail(uiState.selectedPresetId);
      if (uiState.quickView === 'backups' && uiState.selectedBackupId) void loadBackupDetail(uiState.selectedBackupId);
    }
  }

  async function loadPresetDetail(id) {
    const bridge = libBridge();
    if (!bridge || !id) return;
    const seq = ++detailReqSeq;
    uiState.selectedPresetId = id;
    uiState.detailLoading = true;
    uiState.detailError = '';
    uiState.metaSaveStatus = '';
    renderInspectorPane();
    try {
      await ensureEffectsTable();
      const res = await bridge.get({ library_id: id, include_raw: true });
      if (seq !== detailReqSeq) return;
      if (!res || !res.ok) {
        uiState.selectedPresetDetail = null;
        uiState.detailError = (res && res.error) || 'Could not load preset details.';
      } else {
        uiState.selectedPresetDetail = res;
      }
    } catch (err) {
      if (seq !== detailReqSeq) return;
      uiState.selectedPresetDetail = null;
      uiState.detailError = (err && err.message) || 'Could not load preset details.';
    } finally {
      if (seq === detailReqSeq) {
        uiState.detailLoading = false;
        renderInspectorPane();
      }
    }
  }

  async function loadBackupDetail(backupId) {
    const bridge = libBridge();
    if (!bridge || !backupId) return;
    const seq = ++backupReqSeq;
    uiState.selectedBackupId = backupId;
    uiState.backupDetailLoading = true;
    uiState.backupDetailError = '';
    renderInspectorPane();
    try {
      const res = await bridge.backupGet({ backupId });
      if (seq !== backupReqSeq) return;
      if (!res || !res.ok) {
        uiState.selectedBackupDetail = null;
        uiState.backupDetailError = (res && res.error) || 'Could not load backup details.';
      } else {
        uiState.selectedBackupDetail = res;
      }
    } catch (err) {
      if (seq !== backupReqSeq) return;
      uiState.selectedBackupDetail = null;
      uiState.backupDetailError = (err && err.message) || 'Could not load backup details.';
    } finally {
      if (seq === backupReqSeq) {
        uiState.backupDetailLoading = false;
        renderInspectorPane();
      }
    }
  }

  function filteredPresets() {
    return C.filterAndSortPresets(uiState.presets, {
      view: uiState.quickView === 'backups' ? 'all' : uiState.quickView,
      folder: uiState.selectedFolder,
      tags: uiState.selectedTags,
      query: uiState.query,
      captureSource: uiState.captureSource,
      cabSource: uiState.cabSource,
      effectModel: uiState.effectModel,
      sort: uiState.sort,
    });
  }

  function formatDateShort(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    if (!Number.isFinite(d.getTime())) return String(iso).slice(0, 10);
    return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
  }

  function formatDateTime(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    if (!Number.isFinite(d.getTime())) return String(iso);
    return d.toLocaleString(undefined, { month: 'short', day: 'numeric', year: 'numeric', hour: '2-digit', minute: '2-digit' });
  }

  function updateLocalEntry(updatedEntry, folders) {
    if (Array.isArray(folders)) uiState.folders = folders;
    if (updatedEntry && updatedEntry.id) {
      const idx = uiState.presets.findIndex((p) => p.id === updatedEntry.id);
      if (idx >= 0) uiState.presets[idx] = updatedEntry;
      if (uiState.selectedPresetDetail && uiState.selectedPresetDetail.id === updatedEntry.id) {
        uiState.selectedPresetDetail = {
          ...uiState.selectedPresetDetail,
          favorite: updatedEntry.favorite,
          folder: updatedEntry.folder,
          tags: [...updatedEntry.tags],
          notes: updatedEntry.notes,
          updated_at: updatedEntry.updatedAt,
        };
      }
    }
  }

  function queueMetaUpdate(id, buildPatch) {
    const job = metaMutationChain.then(async () => {
      const latest = uiState.presets.find((p) => p.id === id)
        || (uiState.selectedPresetDetail && uiState.selectedPresetDetail.id === id ? uiState.selectedPresetDetail : null);
      const patch = typeof buildPatch === 'function' ? buildPatch(latest) : buildPatch;
      if (!patch || typeof patch !== 'object') return false;
      return saveMetaPatch(id, patch);
    });
    metaMutationChain = job.catch(() => {});
    return job;
  }

  async function saveMetaPatch(id, patch) {
    const bridge = libBridge();
    if (!bridge || !bridge.updateMeta) return false;
    const res = await bridge.updateMeta({ library_id: id, ...patch });
    if (!res || !res.ok) {
      U.toast((res && res.error) || 'Could not update preset metadata.');
      return false;
    }
    updateLocalEntry(res.entry, res.folders);
    uiState.metaSaveStatus = 'Saved';
    renderSidebarPane();
    renderBrowserListOnly();
    renderInspectorPane();
    return true;
  }

  async function promptNewFolder() {
    const bridge = libBridge();
    if (!bridge || !bridge.folderCreate) return null;
    const input = el('input', {
      class: 'search',
      type: 'text',
      maxlength: '64',
      placeholder: 'Folder name (e.g. Live Set)',
      dataset: { fk: 'lib-folder-name-input' },
    });
    const choice = await U.modal({
      title: 'New Folder',
      content: el('div', {},
        el('p', { text: 'Folders organize presets locally in index.json without moving preset files.' }),
        input),
      buttons: [{ id: 'cancel', label: 'Cancel' }, { id: 'ok', label: 'Create', primary: true }],
    });
    if (choice !== 'ok') return null;
    const name = input.value.trim();
    if (!name) return null;
    const res = await bridge.folderCreate({ name });
    if (!res || !res.ok) {
      U.toast((res && res.error) || 'Could not create folder.');
      return null;
    }
    uiState.folders = res.folders || uiState.folders;
    renderSidebarPane();
    renderInspectorPane();
    return res.name;
  }

  async function promptRenameFolder(oldName) {
    const bridge = libBridge();
    if (!bridge || !bridge.folderRename) return;
    const input = el('input', {
      class: 'search',
      type: 'text',
      maxlength: '64',
      value: oldName,
      dataset: { fk: 'lib-folder-rename-input' },
    });
    const choice = await U.modal({
      title: 'Rename Folder',
      content: el('div', {},
        el('p', { text: 'Rename “' + oldName + '” and update all presets assigned to it.' }),
        input),
      buttons: [{ id: 'cancel', label: 'Cancel' }, { id: 'ok', label: 'Rename', primary: true }],
    });
    if (choice !== 'ok') return;
    const newName = input.value.trim();
    if (!newName || newName === oldName) return;
    const res = await bridge.folderRename({ oldName, newName });
    if (!res || !res.ok) {
      U.toast((res && res.error) || 'Could not rename folder.');
      return;
    }
    if (uiState.selectedFolder && uiState.selectedFolder.toLowerCase() === oldName.toLowerCase()) {
      uiState.selectedFolder = res.newName;
    }
    await refreshAll({ keepSelection: true });
    U.toast('Renamed folder to “' + res.newName + '”.');
  }

  async function promptDeleteFolder(name) {
    const bridge = libBridge();
    if (!bridge || !bridge.folderDelete) return;
    const choice = await U.modal({
      title: 'Delete Folder “' + name + '”?',
      body: 'The folder will be removed. All presets inside it stay safely in All Presets.',
      buttons: [{ id: 'cancel', label: 'Cancel' }, { id: 'ok', label: 'Delete Folder', primary: true }],
    });
    if (choice !== 'ok') return;
    const res = await bridge.folderDelete({ name });
    if (!res || !res.ok) {
      U.toast((res && res.error) || 'Could not delete folder.');
      return;
    }
    if (uiState.selectedFolder && uiState.selectedFolder.toLowerCase() === name.toLowerCase()) {
      uiState.selectedFolder = null;
    }
    await refreshAll({ keepSelection: true });
    U.toast('Deleted folder “' + name + '”. Presets kept in All Presets.');
  }

  async function handleExportPreset(detail) {
    const bridge = libBridge();
    if (!bridge || !bridge.exportPreset || !detail) return;
    const isCloudIr = Boolean(detail.preset && detail.preset.preset && detail.preset.preset.cab && detail.preset.preset.cab.source === 'cloud');
    const hasIr = Boolean(detail.has_local_ir && isCloudIr);
    const irCheckbox = el('input', {
      type: 'checkbox',
      checked: false,
      disabled: !hasIr,
      dataset: { fk: 'lib-export-include-ir' },
    });
    const content = el('div', { dataset: { fk: 'lib-export-modal' } },
      el('p', { text: 'Export “' + detail.name + '” as a portable .nano-preset.json file. Local tags, folder, notes, serial numbers, and capture audio are never included.' }),
      el('label', { class: 'preset-io-opt' + (hasIr ? '' : ' lib-opt-disabled') },
        irCheckbox,
        el('span', {
          text: hasIr
            ? 'Include saved IR WAV (off by default — copies the cached IR WAV into irs/ beside the exported JSON)'
            : 'Include saved IR WAV (unavailable: no local IR WAV is cached for this preset)',
        })));
    const choice = await U.modal({
      title: 'Export Preset JSON…',
      wide: true,
      content,
      buttons: [{ id: 'cancel', label: 'Cancel' }, { id: 'ok', label: 'Export…', primary: true }],
    });
    if (choice !== 'ok') return;
    const res = await bridge.exportPreset({ library_id: detail.id, includeIrWav: Boolean(hasIr && irCheckbox.checked) });
    if (!res || res.canceled) return;
    if (!res.ok) {
      await U.modal({ title: 'Could not export preset', body: res.error || 'Export failed.', buttons: [{ id: 'ok', label: 'OK', primary: true }] });
      return;
    }
    U.toast('Exported “' + detail.name + '” to ' + res.name + (res.includedIrWav ? ' (with ' + res.irWavFile + ')' : '') + '.');
  }

  async function handleDuplicatePreset(id) {
    const bridge = libBridge();
    if (!bridge || !bridge.duplicate) return;
    const res = await bridge.duplicate({ library_id: id });
    if (!res || !res.ok) {
      U.toast((res && res.error) || 'Could not duplicate preset.');
      return;
    }
    uiState.selectedPresetId = res.id;
    await refreshAll({ keepSelection: true });
    U.toast('Duplicated as “' + res.name + '”.');
  }

  async function handleDeletePreset(detail) {
    const bridge = libBridge();
    if (!bridge || !bridge.delete || !detail) return;
    const choice = await U.modal({
      title: 'Move “' + detail.name + '” to Trash?',
      body: 'This moves the preset file into your library’s .trash/ folder. Nothing on your pedal is changed.',
      buttons: [{ id: 'cancel', label: 'Cancel' }, { id: 'ok', label: 'Move to Trash', primary: true }],
    });
    if (choice !== 'ok') return;
    const res = await bridge.delete({ library_id: detail.id });
    if (!res || !res.ok) {
      U.toast((res && res.error) || 'Could not move preset to trash.');
      return;
    }
    uiState.selectedPresetId = null;
    uiState.selectedPresetDetail = null;
    await refreshAll({ keepSelection: false });
    U.toast('Moved “' + detail.name + '” to .trash/.');
  }

  async function handleSendToPedal(id) {
    const bridge = libBridge();
    if (!bridge || !id) return { ok: false, error: 'Library unavailable.' };
    // Pin link + preset synchronously inside sendLibraryPresetToPedal BEFORE awaiting bridge.get()!
    const cachedDetail = uiState.selectedPresetDetail && uiState.selectedPresetDetail.id === id ? uiState.selectedPresetDetail : null;
    if (cachedDetail) {
      return U.sendLibraryPresetToPedal(cachedDetail.preset, { warnings: cachedDetail.warnings || [] });
    }
    return U.sendLibraryPresetToPedal({
      loadPreset: () => bridge.get({ library_id: id, include_raw: true }),
    });
  }

  async function handleBackupChoiceModal(backupItem) {
    const bridge = libBridge();
    if (!bridge || !bridge.importBackup || !backupItem || !backupItem.backup) return;
    const count = backupItem.presetCount || 0;
    const content = el('div', { dataset: { fk: 'lib-backup-drop-modal' } },
      el('p', {
        text: '“' + backupItem.name + '” is a Nano Cortex whole-pedal backup containing ' + count + ' non-empty preset' + (count === 1 ? '' : 's') + '. Choose how to import it:',
      }));
    const choice = await U.modal({
      title: 'Import Pedal Backup?',
      wide: true,
      content,
      buttons: [
        { id: 'cancel', label: 'Cancel' },
        { id: 'add', label: 'Add to Backups' },
        ...(count > 0 ? [{ id: 'extract', label: 'Extract ' + count + ' Presets to Library', primary: true }] : []),
      ],
    });
    if (choice === 'add') {
      const res = await bridge.importBackup({ backup: backupItem.backup, mode: 'add-backup' });
      if (!res || !res.ok) {
        U.toast((res && res.error) || 'Could not add backup.');
        return;
      }
      await refreshAll({ keepSelection: true });
      U.toast('Added backup ' + res.backupId + ' to Pedal Backups.');
    } else if (choice === 'extract') {
      const folderName = 'Backup ' + String((backupItem.backup.origin && backupItem.backup.origin.exportedAt) || new Date().toISOString()).slice(0, 10);
      const res = await bridge.importBackup({ backup: backupItem.backup, mode: 'extract-presets', folder: folderName });
      if (!res || !res.ok) {
        U.toast((res && res.error) || 'Could not extract presets from backup.');
        return;
      }
      await refreshAll({ keepSelection: true });
      U.toast('Extracted ' + res.extractedCount + ' preset' + (res.extractedCount === 1 ? '' : 's') + ' into folder “' + folderName + '”.');
    }
  }

  async function showBatchSummaryModal(res) {
    const imported = (res.results || []).filter((r) => r.status === 'imported');
    const rejected = (res.results || []).filter((r) => r.status === 'rejected');
    const backups = (res.results || []).filter((r) => r.status === 'backup');
    const sections = [
      el('p', {
        text: 'Imported ' + imported.length + ' preset' + (imported.length === 1 ? '' : 's')
          + (backups.length ? ', found ' + backups.length + ' backup' + (backups.length === 1 ? '' : 's') : '')
          + (rejected.length ? ', rejected ' + rejected.length + ' file' + (rejected.length === 1 ? '' : 's') : '')
          + '. Nothing was sent to the pedal.',
      }),
    ];
    if (imported.length) {
      sections.push(el('div', { class: 'preset-io-section' },
        el('h4', { text: 'Imported (' + imported.length + ')' }),
        el('ul', { class: 'preset-io-list' }, ...imported.map((r) => el('li', {
          text: r.name + ' → ' + r.presetName + (r.hasLocalIr ? ' (+ cached IR WAV)' : '') + (r.warnings && r.warnings.length ? ' — ' + r.warnings.join(' ') : ''),
        })))));
    }
    if (rejected.length) {
      sections.push(el('div', { class: 'preset-io-section' },
        el('h4', { text: 'Rejected (' + rejected.length + ')' }),
        el('ul', { class: 'preset-io-list err' }, ...rejected.map((r) => el('li', { text: r.name + ': ' + r.error })))));
    }
    await U.modal({
      title: 'Import Summary',
      wide: true,
      content: el('div', { dataset: { fk: 'lib-batch-summary' } }, ...sections),
      buttons: [{ id: 'ok', label: 'OK', primary: true }],
    });
  }

  async function processImportResult(res) {
    if (!res || res.canceled) return res;
    if (!res.ok) {
      setDropAlert('err', res.error || 'Import failed.');
      return res;
    }
    const items = res.results || [];
    const capRejected = items.filter((r) => r.code === 'capture.forbidden');
    const backups = items.filter((r) => r.status === 'backup');
    const imported = items.filter((r) => r.status === 'imported');
    const rejected = items.filter((r) => r.status === 'rejected');

    if (capRejected.length && items.length === capRejected.length) {
      setDropAlert('err', C.CAPTURE_REJECT_MESSAGE);
      return res;
    }
    if (capRejected.length) {
      setDropAlert('err', C.CAPTURE_REJECT_MESSAGE);
    }

    if (items.length > 1) {
      if (imported.length) await refreshAll({ keepSelection: true });
      await showBatchSummaryModal(res);
      for (const bk of backups) await handleBackupChoiceModal(bk);
      return res;
    }

    // Single file result
    const only = items[0];
    if (!only) return res;
    if (only.status === 'backup') {
      await handleBackupChoiceModal(only);
      return res;
    }
    if (only.status === 'rejected') {
      setDropAlert('err', only.name + ': ' + only.error);
      return res;
    }
    if (only.status === 'imported') {
      uiState.selectedPresetId = only.id;
      uiState.quickView = 'all';
      await refreshAll({ keepSelection: true });
      if (only.warnings && only.warnings.length) {
        setDropAlert('warn', 'Imported “' + only.presetName + '” with note: ' + only.warnings[0]);
      } else {
        setDropAlert(null, '');
        U.toast('Imported “' + only.presetName + '” into Local Library.');
      }
    }
    return res;
  }

  async function handleImportDialog() {
    const bridge = libBridge();
    if (!bridge || !bridge.importDialog) return;
    const res = await bridge.importDialog();
    await processImportResult(res);
  }

  // Safely read dropped File / FileSystemEntry items (supports folders with JSON + irs/*.wav) with strict caps.
  const MAX_DROP_FILES = 200;
  const MAX_DROP_DEPTH = 4;
  const MAX_DROP_WAV_BYTES = 16 * 1024 * 1024;
  const MAX_DROP_TOTAL_WAV_BYTES = 32 * 1024 * 1024;
  const MAX_DROP_JSON_BYTES = 4 * 1024 * 1024;
  const MAX_DROP_TOTAL_JSON_BYTES = 32 * 1024 * 1024;

  function readFileEntry(entry) {
    return new Promise((resolve, reject) => entry.file(resolve, reject));
  }
  function readAllDirEntries(dirEntry) {
    return new Promise((resolve, reject) => {
      const reader = dirEntry.createReader();
      const all = [];
      const next = () => {
        reader.readEntries((batch) => {
          if (!batch.length) { resolve(all); return; }
          all.push(...batch);
          if (all.length > MAX_DROP_FILES * 2) { resolve(all); return; }
          next();
        }, reject);
      };
      next();
    });
  }

  async function collectDroppedPayloads(dataTransfer) {
    const collected = [];   // { name, relPath, file }
    const items = dataTransfer && dataTransfer.items ? [...dataTransfer.items] : [];
    const entries = items
      .map((it) => (typeof it.webkitGetAsEntry === 'function' ? it.webkitGetAsEntry() : null))
      .filter(Boolean);

    if (entries.length) {
      const walk = async (entry, prefix, depth) => {
        if (collected.length >= MAX_DROP_FILES || depth > MAX_DROP_DEPTH) return;
        if (entry.isFile) {
          try {
            const file = await readFileEntry(entry);
            collected.push({ name: file.name, relPath: prefix ? prefix + '/' + file.name : file.name, file });
          } catch { /* skip unreadable */ }
        } else if (entry.isDirectory) {
          try {
            const children = await readAllDirEntries(entry);
            for (const ch of children) {
              await walk(ch, prefix ? prefix + '/' + entry.name : entry.name, depth + 1);
            }
          } catch { /* skip unreadable dir */ }
        }
      };
      for (const entry of entries) await walk(entry, '', 0);
    } else if (dataTransfer && dataTransfer.files) {
      for (const file of [...dataTransfer.files].slice(0, MAX_DROP_FILES)) {
        const rel = file.webkitRelativePath || file.name;
        collected.push({ name: file.name, relPath: rel, file });
      }
    }

    // Group dropped .wav files by parent folder prefix so a dropped folder containing
    // `<dir>/foo.nano-preset.json` + `<dir>/irs/cab.wav` attaches sibling irs/*.wav cleanly!
    const wavsByDir = new Map();
    const nonWavs = [];
    for (const item of collected) {
      const normRel = String(item.relPath || item.name).replace(/\\/g, '/');
      if (/\.wav$/i.test(item.name)) {
        const parts = normRel.split('/');
        // Find nearest `irs/<file>.wav` folder anchor if present
        const irsIdx = parts.findIndex((p) => p.toLowerCase() === 'irs');
        if (irsIdx >= 0 && irsIdx === parts.length - 2) {
          const dirKey = parts.slice(0, irsIdx).join('/');
          const arr = wavsByDir.get(dirKey) || [];
          arr.push({ relPath: 'irs/' + parts[parts.length - 1], file: item.file });
          wavsByDir.set(dirKey, arr);
        } else {
          nonWavs.push(item);
        }
      } else {
        nonWavs.push(item);
      }
    }

    const payloads = [];
    const irAssets = {};
    const wavCache = new Map(); // cacheKey -> { assetKey } | { tooLarge, error }
    let nextAssetId = 0;
    let totalJsonBytes = 0;
    let totalWavBytes = 0;
    const utf8Dec = new TextDecoder('utf-8');
    for (const item of nonWavs) {
      const cls = C.classifyDroppedFilename(item.name);
      if (!cls.allowed) {
        // Do NOT read large binary capture files into memory — send empty buffer so main rejects cleanly too!
        payloads.push({ name: item.name, bytes: new Uint8Array(0) });
        continue;
      }
      if (item.file.size > MAX_DROP_JSON_BYTES || totalJsonBytes + item.file.size > MAX_DROP_TOTAL_JSON_BYTES) {
        payloads.push({ name: item.name, tooLarge: true, bytes: new Uint8Array(0) });
        continue;
      }
      totalJsonBytes += item.file.size;
      const bytes = new Uint8Array(await item.file.arrayBuffer());
      // Only read a sibling WAV if this preset JSON explicitly references it via preset.cab.wav.file,
      // deduplicating shared WAV files into irAssets and enforcing a 32 MiB cumulative WAV byte cap!
      let referencedWavRel = null;
      try {
        const parsed = JSON.parse(utf8Dec.decode(bytes));
        const rawRel = parsed && parsed.preset && parsed.preset.cab && parsed.preset.cab.wav && parsed.preset.cab.wav.file;
        if (typeof rawRel === 'string' && rawRel.trim() && !rawRel.includes('\\')) {
          referencedWavRel = rawRel.trim().replace(/^\.\//, '');
        }
      } catch { /* let backend report JSON syntax error */ }

      const irRefs = [];
      if (referencedWavRel) {
        const normRel = String(item.relPath || item.name).replace(/\\/g, '/');
        const dirKey = normRel.includes('/') ? normRel.slice(0, normRel.lastIndexOf('/')) : '';
        const siblingWavs = wavsByDir.get(dirKey) || [];
        const matched = siblingWavs.find((w) => w.relPath === referencedWavRel || w.relPath.toLowerCase() === referencedWavRel.toLowerCase());
        if (matched) {
          const cacheKey = dirKey + '\0' + matched.relPath.toLowerCase();
          if (wavCache.has(cacheKey)) {
            irRefs.push({ relPath: matched.relPath, ...wavCache.get(cacheKey) });
          } else if (matched.file.size > MAX_DROP_WAV_BYTES) {
            const entry = { tooLarge: true, error: 'IR WAV file exceeds the 16 MB limit.' };
            wavCache.set(cacheKey, entry);
            irRefs.push({ relPath: matched.relPath, ...entry });
          } else if (totalWavBytes + matched.file.size > MAX_DROP_TOTAL_WAV_BYTES) {
            const entry = { tooLarge: true, error: 'Total dropped IR WAV size exceeds the 32 MB batch limit.' };
            wavCache.set(cacheKey, entry);
            irRefs.push({ relPath: matched.relPath, ...entry });
          } else {
            totalWavBytes += matched.file.size;
            const assetKey = 'w' + (nextAssetId++);
            irAssets[assetKey] = new Uint8Array(await matched.file.arrayBuffer());
            const entry = { assetKey };
            wavCache.set(cacheKey, entry);
            irRefs.push({ relPath: matched.relPath, ...entry });
          }
        }
      }
      payloads.push({ name: item.name, bytes, irRefs });
    }

    // If user dropped ONLY irs/*.wav with no JSON files, surface standalone WAV rejection cleanly.
    if (!payloads.length && wavsByDir.size) {
      for (const arr of wavsByDir.values()) {
        for (const w of arr) payloads.push({ name: w.file.name, bytes: new Uint8Array(0) });
      }
    }
    return { files: payloads, irAssets };
  }

  async function handleDroppedPayloads(payloadsOrBatch) {
    const isBatch = payloadsOrBatch && !Array.isArray(payloadsOrBatch) && Array.isArray(payloadsOrBatch.files);
    const payloads = isBatch ? payloadsOrBatch.files : payloadsOrBatch;
    const irAssets = isBatch && payloadsOrBatch.irAssets ? payloadsOrBatch.irAssets : undefined;
    if (!Array.isArray(payloads) || !payloads.length) return { ok: false, error: 'No files dropped.' };
    // Fast client-side check for pure capture drops (gives instant clear inline message with zero pedal writes!)
    if (payloads.every((p) => C.classifyDroppedFilename(p && p.name).code === 'capture.forbidden')) {
      setDropAlert('err', C.CAPTURE_REJECT_MESSAGE);
      return { ok: true, importedCount: 0, backupCount: 0, rejectedCount: payloads.length, results: payloads.map((p) => ({ name: p.name, status: 'rejected', code: 'capture.forbidden', error: C.CAPTURE_REJECT_MESSAGE })) };
    }
    const bridge = libBridge();
    if (!bridge || !bridge.importPayloads) {
      setDropAlert('err', 'The local preset library is only available in the desktop app.');
      return { ok: false, error: 'unavailable' };
    }
    const res = await bridge.importPayloads({ files: payloads, ...(irAssets ? { irAssets } : {}), folder: uiState.selectedFolder || null });
    return processImportResult(res);
  }

  // ------------------------------------------------------------------ rendering panes
  let sidebarHost = null;
  let browserHost = null;
  let browserListHost = null;
  let dropAlertHost = null;
  let inspectorHost = null;
  let dropOverlayEl = null;

  function ensureShell() {
    if (sidebarHost) return;
    sidebarHost = el('aside', { class: 'lib-side', 'aria-label': 'Library navigation' });
    dropAlertHost = el('div', { class: 'lib-drop-alert-host' });
    browserHost = el('section', { class: 'lib-center', 'aria-label': 'Preset browser' });
    inspectorHost = el('aside', { class: 'lib-inspector', 'aria-label': 'Offline preset inspector' });
    dropOverlayEl = el('div', { class: 'lib-drop-overlay', dataset: { fk: 'lib-drop-overlay' }, hidden: true },
      el('div', { class: 'lib-drop-box' },
        el('strong', { text: 'Drop to import into Local Library' }),
        el('span', { text: 'Accepts .nano-preset.json, .nano-backup.json, or a preset folder with irs/*.wav. Capture files (.cns, .nam, .bin) are rejected.' })));

    rootEl.replaceChildren(sidebarHost, browserHost, inspectorHost, dropOverlayEl);

    // Drag-and-drop listeners on the whole Library view (never writes to the pedal!)
    rootEl.addEventListener('dragenter', (e) => {
      e.preventDefault();
      uiState.dragDepth++;
      dropOverlayEl.hidden = false;
    });
    rootEl.addEventListener('dragover', (e) => {
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
      dropOverlayEl.hidden = false;
    });
    rootEl.addEventListener('dragleave', (e) => {
      e.preventDefault();
      uiState.dragDepth = Math.max(0, uiState.dragDepth - 1);
      if (uiState.dragDepth === 0) dropOverlayEl.hidden = true;
    });
    rootEl.addEventListener('drop', async (e) => {
      e.preventDefault();
      uiState.dragDepth = 0;
      dropOverlayEl.hidden = true;
      const batch = await collectDroppedPayloads(e.dataTransfer);
      if (batch && batch.files && batch.files.length) await handleDroppedPayloads(batch);
    });
  }

  function renderDropAlert() {
    if (!dropAlertHost) return;
    if (!uiState.dropAlert) {
      dropAlertHost.replaceChildren();
      return;
    }
    const { tone, text } = uiState.dropAlert;
    dropAlertHost.replaceChildren(
      el('div', { class: 'lib-alert ' + tone, role: 'alert', dataset: { fk: 'lib-drop-alert' } },
        el('span', { class: 'txt', text }),
        el('button', {
          type: 'button',
          class: 'btn ghost small',
          dataset: { fk: 'lib-drop-alert-close' },
          onclick: () => setDropAlert(null, ''),
        }, 'Dismiss')));
  }

  function renderSidebarPane() {
    if (!sidebarHost) return;
    const totalCount = uiState.presets.length;
    const favCount = uiState.presets.filter((p) => p.favorite).length;
    const recentCount = C.filterAndSortPresets(uiState.presets, { view: 'recent' }).length;
    const backupCount = uiState.loadError && uiState.backupsFailed ? '–' : uiState.backups.length;

    const navItem = (id, label, count, active, onClick) => el('button', {
      type: 'button',
      class: 'lib-nav-item' + (active ? ' active' : ''),
      dataset: { fk: 'lib-view-' + id },
      onclick: onClick,
    }, el('span', { class: 'lbl', text: label }), el('span', { class: 'cnt', text: String(count) }));

    const quickList = el('div', { class: 'lib-side-group' },
      el('h3', { text: 'Library' }),
      navItem('all', 'All Presets', totalCount, uiState.quickView === 'all' && !uiState.selectedFolder, () => {
        uiState.quickView = 'all';
        uiState.selectedFolder = null;
        renderLibrary();
      }),
      navItem('favorites', 'Favorites', favCount, uiState.quickView === 'favorites' && !uiState.selectedFolder, () => {
        uiState.quickView = 'favorites';
        uiState.selectedFolder = null;
        renderLibrary();
      }),
      navItem('backups', 'Pedal Backups', backupCount, uiState.quickView === 'backups', () => {
        uiState.quickView = 'backups';
        uiState.selectedFolder = null;
        renderLibrary();
      }),
      navItem('recent', 'Recently Added', recentCount, uiState.quickView === 'recent' && !uiState.selectedFolder, () => {
        uiState.quickView = 'recent';
        uiState.selectedFolder = null;
        renderLibrary();
      }));

    // Folders
    const folderRows = uiState.folders.map((folderName) => {
      const cnt = uiState.presets.filter((p) => p.folder && p.folder.toLowerCase() === folderName.toLowerCase()).length;
      const isActive = uiState.quickView !== 'backups' && uiState.selectedFolder && uiState.selectedFolder.toLowerCase() === folderName.toLowerCase();
      return el('div', { class: 'lib-folder-row' + (isActive ? ' active' : ''), dataset: { fk: 'lib-folder-row', folder: folderName } },
        el('button', {
          type: 'button',
          class: 'lib-folder-btn',
          onclick: () => {
            uiState.quickView = 'all';
            uiState.selectedFolder = isActive ? null : folderName;
            renderLibrary();
          },
        }, el('span', { class: 'lbl', text: folderName }), el('span', { class: 'cnt', text: String(cnt) })),
        el('div', { class: 'lib-folder-acts' },
          el('button', {
            type: 'button',
            class: 'lib-icon-btn',
            title: 'Rename folder',
            'aria-label': 'Rename folder ' + folderName,
            dataset: { fk: 'lib-folder-rename', folder: folderName },
            onclick: (e) => { e.stopPropagation(); void promptRenameFolder(folderName); },
          }, '✎'),
          el('button', {
            type: 'button',
            class: 'lib-icon-btn danger',
            title: 'Delete folder (keeps presets)',
            'aria-label': 'Delete folder ' + folderName,
            dataset: { fk: 'lib-folder-delete', folder: folderName },
            onclick: (e) => { e.stopPropagation(); void promptDeleteFolder(folderName); },
          }, '×')));
    });

    const folderGroup = el('div', { class: 'lib-side-group' },
      el('div', { class: 'lib-side-head' },
        el('h3', { text: 'Folders' }),
        el('button', {
          type: 'button',
          class: 'btn ghost small',
          dataset: { fk: 'lib-folder-new' },
          onclick: () => void promptNewFolder(),
        }, '+ New')),
      folderRows.length
        ? el('div', { class: 'lib-folder-list' }, ...folderRows)
        : el('p', { class: 'lib-side-empty', text: 'No folders yet' }));

    // Tags (multi-tag AND chips)
    const tagCounts = C.extractTagCounts(uiState.presets);
    const tagChips = tagCounts.map((t) => {
      const on = uiState.selectedTags.includes(t.key);
      return el('button', {
        type: 'button',
        class: 'lib-tag-chip' + (on ? ' on' : ''),
        'aria-pressed': String(on),
        dataset: { fk: 'lib-tag-chip', tag: t.key },
        onclick: () => {
          uiState.quickView = uiState.quickView === 'backups' ? 'all' : uiState.quickView;
          if (on) uiState.selectedTags = uiState.selectedTags.filter((x) => x !== t.key);
          else uiState.selectedTags = [...uiState.selectedTags, t.key];
          renderLibrary();
        },
      }, el('span', { text: t.tag }), el('span', { class: 'cnt', text: String(t.count) }));
    });

    const tagGroup = el('div', { class: 'lib-side-group lib-tags-group' },
      el('div', { class: 'lib-side-head' },
        el('h3', { text: 'Tags' }),
        uiState.selectedTags.length
          ? el('button', {
            type: 'button',
            class: 'btn ghost small',
            dataset: { fk: 'lib-tags-clear' },
            onclick: () => { uiState.selectedTags = []; renderLibrary(); },
          }, 'Clear')
          : null),
      tagChips.length
        ? el('div', { class: 'lib-tag-cloud' }, ...tagChips)
        : el('p', { class: 'lib-side-empty', text: 'No tags yet' }));

    const isMac = window.nanoShell ? window.nanoShell.platform === 'darwin' : /Mac/i.test(navigator.platform || '');
    const footer = el('div', { class: 'lib-side-foot' },
      el('button', {
        type: 'button',
        class: 'btn primary small',
        dataset: { fk: 'lib-import-btn' },
        onclick: () => void handleImportDialog(),
      }, 'Import JSON…'),
      el('button', {
        type: 'button',
        class: 'btn ghost small',
        dataset: { fk: 'lib-open-folder-btn' },
        title: isMac ? 'Reveal in Finder' : 'Open library folder',
        onclick: async () => {
          const bridge = libBridge();
          if (!bridge || !bridge.reveal) return;
          const r = await bridge.reveal();
          if (r && !r.ok && r.error) U.toast(r.error);
        },
      }, 'Open Folder'));

    sidebarHost.replaceChildren(
      el('div', { class: 'lib-side-scroll' }, quickList, folderGroup, tagGroup),
      footer);
  }

  function renderBrowserPane() {
    if (!browserHost) return;
    if (uiState.quickView === 'backups') {
      const canBackup = U.canSendToPedal();
      const head = el('div', { class: 'lib-toolbar' },
        el('h2', { class: 'lib-bar-title', text: 'Pedal Backups' }),
        el('div', { class: 'grow' }),
        el('button', {
          type: 'button',
          class: 'btn small',
          dataset: { fk: 'lib-backup-import-btn' },
          onclick: () => void handleImportDialog(),
        }, 'Import Backup…'),
        backupStartBtnRef = el('button', {
          type: 'button',
          class: 'btn primary small',
          disabled: !canBackup.ok,
          title: canBackup.ok ? 'Back up all 64 presets from the connected pedal' : canBackup.reason,
          dataset: { fk: 'lib-backup-now-btn' },
          onclick: () => { if (U.doBackupPedal) void U.doBackupPedal(); },
        }, 'Back Up Pedal…'));
      browserListHost = el('div', { class: 'lib-content', dataset: { fk: 'lib-content' } });
      browserHost.replaceChildren(head, dropAlertHost, browserListHost);
      renderDropAlert();
      renderBackupsList();
      return;
    }

    backupStartBtnRef = null;
    const fxModels = C.extractEffectModels(uiState.presets);
    const searchInput = el('input', {
      type: 'search',
      class: 'search lib-search',
      placeholder: 'Search name, notes, tags, capture, cab, effects…',
      value: uiState.query,
      autocomplete: 'off',
      spellcheck: false,
      dataset: { fk: 'lib-search' },
      oninput: (e) => {
        const val = e.target.value;
        clearTimeout(searchTimer);
        searchTimer = setTimeout(() => {
          uiState.query = val;
          renderBrowserListOnly();
        }, 120);
      },
    });

    const sourceSelect = (fk, label, current, onChange) => el('select', {
      class: 'select lib-select',
      'aria-label': label,
      dataset: { fk },
      onchange: (e) => onChange(e.target.value),
    },
    el('option', { value: '', selected: current === '', text: label + ': Any' }),
    el('option', { value: 'factory', selected: current === 'factory', text: label + ': Factory' }),
    el('option', { value: 'cloud', selected: current === 'cloud', text: label + ': Cloud' }),
    el('option', { value: 'pedal', selected: current === 'pedal', text: label + ': Pedal' }),
    el('option', { value: 'unknown', selected: current === 'unknown', text: label + ': Unknown' }));

    const fxSelect = el('select', {
      class: 'select lib-select',
      'aria-label': 'Effect model',
      dataset: { fk: 'lib-filter-effect' },
      onchange: (e) => { uiState.effectModel = e.target.value; renderBrowserListOnly(); },
    },
    el('option', { value: '', selected: uiState.effectModel === '', text: 'Effect: Any' }),
    ...fxModels.map((m) => el('option', { value: m, selected: uiState.effectModel.toLowerCase() === m.toLowerCase(), text: m })));

    const sortSelect = el('select', {
      class: 'select lib-select',
      'aria-label': 'Sort presets',
      dataset: { fk: 'lib-sort' },
      onchange: (e) => { uiState.sort = e.target.value; renderBrowserListOnly(); },
    },
    el('option', { value: 'updated', selected: uiState.sort === 'updated', text: 'Sort: Updated' }),
    el('option', { value: 'name', selected: uiState.sort === 'name', text: 'Sort: Name' }),
    el('option', { value: 'added', selected: uiState.sort === 'added', text: 'Sort: Added' }),
    el('option', { value: 'tempo', selected: uiState.sort === 'tempo', text: 'Sort: Tempo' }));

    const viewToggle = el('div', { class: 'seg lib-layout-seg', role: 'group', 'aria-label': 'Layout view' },
      el('button', {
        type: 'button',
        class: uiState.layout === 'list' ? 'on' : '',
        'aria-pressed': String(uiState.layout === 'list'),
        dataset: { fk: 'lib-view-list' },
        onclick: () => { uiState.layout = 'list'; renderBrowserPane(); },
      }, 'List'),
      el('button', {
        type: 'button',
        class: uiState.layout === 'grid' ? 'on' : '',
        'aria-pressed': String(uiState.layout === 'grid'),
        dataset: { fk: 'lib-view-grid' },
        onclick: () => { uiState.layout = 'grid'; renderBrowserPane(); },
      }, 'Grid'));

    const toolbar = el('div', { class: 'lib-toolbar' },
      searchInput,
      el('div', { class: 'lib-filters' },
        sourceSelect('lib-filter-cap-source', 'Capture', uiState.captureSource, (v) => { uiState.captureSource = v; renderBrowserListOnly(); }),
        sourceSelect('lib-filter-cab-source', 'Cab', uiState.cabSource, (v) => { uiState.cabSource = v; renderBrowserListOnly(); }),
        fxSelect,
        sortSelect,
        viewToggle));

    browserListHost = el('div', { class: 'lib-content', dataset: { fk: 'lib-content' } });
    browserHost.replaceChildren(toolbar, dropAlertHost, browserListHost);
    renderDropAlert();
    renderBrowserListOnly();
  }

  function renderBackupsList() {
    if (!browserListHost) return;
    if (uiState.loadError && uiState.backupsFailed) {
      browserListHost.replaceChildren(el('div', { class: 'lib-empty err' }, el('p', { text: uiState.loadError })));
      return;
    }
    if (!uiState.backups.length) {
      browserListHost.replaceChildren(
        el('div', { class: 'lib-empty', dataset: { fk: 'lib-empty' } },
          el('h3', { text: 'No pedal backups yet' }),
          el('p', { text: 'Use File → Back Up Pedal… when connected, or drop a .nano-backup.json file anywhere here.' })));
      return;
    }
    const rows = uiState.backups.map((bk) => {
      const m = bk.manifest;
      const counts = m && m.counts ? m.counts : null;
      const used = counts ? (counts.ok + counts.partial) : null;
      const stateLabel = bk.manifestInvalid ? 'Invalid manifest'
        : m ? (m.state === 'complete' ? 'Complete' : m.state === 'partial' ? 'Partial' : m.state === 'interrupted' ? 'Interrupted' : m.state === 'cancelled' ? 'Cancelled' : m.state)
          : 'Unverified';
      const active = uiState.selectedBackupId === bk.backupId;
      return el('div', {
        class: 'lib-row lib-backup-row' + (active ? ' selected' : ''),
        role: 'button',
        tabindex: '0',
        dataset: { fk: 'lib-backup-row', backupId: bk.backupId },
        onclick: () => void loadBackupDetail(bk.backupId),
        onkeydown: (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); void loadBackupDetail(bk.backupId); } },
      },
      el('div', { class: 'lib-row-main' },
        el('div', { class: 'lib-row-top' },
          el('span', { class: 'lib-row-name', text: bk.backupId }),
          el('span', { class: 'lib-badge ' + (bk.manifestInvalid ? 'warn' : (m && m.state === 'complete' ? 'ok' : 'warn')), text: stateLabel })),
        el('div', { class: 'lib-row-sub' },
          el('span', { text: counts ? (used + ' used · ' + counts.empty + ' empty' + (counts.failed ? ' · ' + counts.failed + ' failed' : '')) : (bk.hasBackupFile ? Math.round(bk.backupBytes / 1024) + ' KB' : 'No backup file') }),
          m && m.firmware ? el('span', { class: 'lib-dim', text: ' · Firmware ' + m.firmware }) : null)));
    });
    browserListHost.replaceChildren(el('div', { class: 'lib-list', dataset: { fk: 'lib-backups-list' } }, ...rows));
  }

  function renderBrowserListOnly() {
    if (!browserListHost || uiState.quickView === 'backups') return;
    if (uiState.loadError && uiState.presetsFailed) {
      browserListHost.replaceChildren(el('div', { class: 'lib-empty err' }, el('p', { text: uiState.loadError })));
      return;
    }
    const items = filteredPresets();
    if (!items.length) {
      const hasFilters = Boolean(uiState.query || uiState.captureSource || uiState.cabSource || uiState.effectModel || uiState.selectedTags.length || uiState.selectedFolder || uiState.quickView !== 'all');
      browserListHost.replaceChildren(
        el('div', { class: 'lib-empty', dataset: { fk: 'lib-empty' } },
          el('h3', { text: hasFilters ? 'No presets match your filters' : 'Your Local Library is empty' }),
          el('p', {
            text: hasFilters
              ? 'Try clearing search terms, folder, or tag filters.'
              : 'Drop .nano-preset.json files, .nano-backup.json backups, or a preset folder (with irs/*.wav) anywhere here — or click Import JSON…',
          }),
          hasFilters
            ? el('button', {
              type: 'button',
              class: 'btn small',
              dataset: { fk: 'lib-reset-filters' },
              onclick: () => {
                uiState.quickView = 'all';
                uiState.selectedFolder = null;
                uiState.selectedTags = [];
                uiState.query = '';
                uiState.captureSource = '';
                uiState.cabSource = '';
                uiState.effectModel = '';
                renderLibrary();
              },
            }, 'Reset Filters')
            : el('button', {
              type: 'button',
              class: 'btn primary small',
              onclick: () => void handleImportDialog(),
            }, 'Import JSON…')));
      return;
    }

    const canSend = U.canSendToPedal();
    const effectsByName = new Map();
    for (const fx of (uiState.effectsTable && uiState.effectsTable.effects) || []) {
      effectsByName.set(String(fx.name || '').toLowerCase(), fx);
    }
    const colorOfFx = (name) => {
      const def = effectsByName.get(String(name || '').toLowerCase());
      return C.categoryColorFor(def && def.category);
    };

    if (uiState.layout === 'grid') {
      const cards = items.map((item) => {
        const s = item.summary || {};
        const selected = uiState.selectedPresetId === item.id;
        const slots = s.effectSlots || {};
        const miniDots = [
          { k: 'gate', on: true, c: C.categoryColorFor('gate') },
          { k: 'pre1', on: Boolean(slots.pre1), c: slots.pre1 ? colorOfFx(slots.pre1) : '' },
          { k: 'pre2', on: Boolean(slots.pre2), c: slots.pre2 ? colorOfFx(slots.pre2) : '' },
          { k: 'capture', on: Boolean(s.captureName), c: C.categoryColorFor('capture') },
          { k: 'cab', on: Boolean(s.cabName), c: C.categoryColorFor('cab') },
          { k: 'post1', on: Boolean(slots.post1), c: slots.post1 ? colorOfFx(slots.post1) : '' },
          { k: 'post2', on: Boolean(slots.post2), c: slots.post2 ? colorOfFx(slots.post2) : '' },
          { k: 'post3', on: Boolean(slots.post3), c: slots.post3 ? colorOfFx(slots.post3) : '' },
        ];
        return el('article', {
          class: 'lib-card' + (selected ? ' selected' : ''),
          tabindex: '0',
          dataset: { fk: 'lib-card', id: item.id },
          onclick: () => void loadPresetDetail(item.id),
          onkeydown: (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); void loadPresetDetail(item.id); } },
        },
        el('div', { class: 'lib-card-head' },
          el('span', { class: 'lib-card-name', text: item.name }),
          el('button', {
            type: 'button',
            class: 'lib-star' + (item.favorite ? ' on' : ''),
            'aria-label': item.favorite ? 'Unfavorite ' + item.name : 'Favorite ' + item.name,
            'aria-pressed': String(Boolean(item.favorite)),
            dataset: { fk: 'lib-row-fav', id: item.id },
            onclick: (e) => { e.stopPropagation(); void queueMetaUpdate(item.id, (latest) => ({ favorite: !(latest ? latest.favorite : item.favorite) })); },
          }, item.favorite ? '★' : '☆')),
        el('div', { class: 'lib-mini-strip', 'aria-hidden': 'true' },
          ...miniDots.map((d) => el('span', {
            class: 'lib-mini-dot' + (d.on ? ' on' : ''),
            style: d.on && d.c ? '--c:' + d.c : '',
          }))),
        el('div', { class: 'lib-card-meta' },
          el('div', { class: 'lib-card-line', text: s.captureName || 'No Capture' }),
          el('div', { class: 'lib-card-line dim', text: s.cabName || 'No Cab / IR' })),
        item.tags.length
          ? el('div', { class: 'lib-row-tags' }, ...item.tags.slice(0, 4).map((t) => el('span', { class: 'lib-pill', text: t })))
          : null,
        el('div', { class: 'lib-card-foot' },
          el('span', { class: 'lib-tempo', text: s.tempoBpm ? s.tempoBpm + ' BPM' : '' }),
          el('div', { class: 'lib-card-acts' },
            el('button', {
              type: 'button',
              class: 'btn ghost small',
              onclick: (e) => { e.stopPropagation(); void loadPresetDetail(item.id); },
            }, 'Inspect'),
            el('button', {
              type: 'button',
              class: 'btn primary small',
              disabled: !canSend.ok,
              title: canSend.ok ? 'Send to connected pedal as unsaved live edits' : canSend.reason,
              dataset: { fk: 'lib-card-send-btn', id: item.id },
              onclick: (e) => { e.stopPropagation(); void handleSendToPedal(item.id); },
            }, 'Send'))));
      });
      browserListHost.replaceChildren(el('div', { class: 'lib-grid', dataset: { fk: 'lib-grid' } }, ...cards));
      return;
    }

    // List view
    const rows = items.map((item) => {
      const s = item.summary || {};
      const selected = uiState.selectedPresetId === item.id;
      return el('div', {
        class: 'lib-row' + (selected ? ' selected' : ''),
        role: 'button',
        tabindex: '0',
        dataset: { fk: 'lib-row', id: item.id },
        onclick: () => void loadPresetDetail(item.id),
        onkeydown: (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); void loadPresetDetail(item.id); } },
      },
      el('button', {
        type: 'button',
        class: 'lib-star' + (item.favorite ? ' on' : ''),
        'aria-label': item.favorite ? 'Unfavorite ' + item.name : 'Favorite ' + item.name,
        'aria-pressed': String(Boolean(item.favorite)),
        dataset: { fk: 'lib-row-fav', id: item.id },
        onclick: (e) => { e.stopPropagation(); void queueMetaUpdate(item.id, (latest) => ({ favorite: !(latest ? latest.favorite : item.favorite) })); },
      }, item.favorite ? '★' : '☆'),
      el('div', { class: 'lib-row-main' },
        el('div', { class: 'lib-row-top' },
          el('span', { class: 'lib-row-name', text: item.name }),
          item.folder ? el('span', { class: 'lib-badge subtle', text: item.folder }) : null,
          item.hasLocalIr ? el('span', { class: 'lib-badge ir', title: 'Local IR WAV cached', text: 'IR WAV' }) : null,
          el('span', { class: 'lib-row-tempo', text: s.tempoBpm ? s.tempoBpm + ' BPM' : '' })),
        el('div', { class: 'lib-row-sub' },
          el('span', { class: 'lib-sub-cap', text: s.captureName || 'No Capture' }),
          s.captureSource && s.captureSource !== 'unknown'
            ? el('span', { class: 'lib-badge src', text: s.captureSource })
            : null,
          el('span', { class: 'lib-sep', text: '·' }),
          el('span', { class: 'lib-sub-cab', text: s.cabName || 'No Cab / IR' })),
        (s.effects && s.effects.length) || item.tags.length
          ? el('div', { class: 'lib-row-pills' },
            ...(s.effects || []).map((fx) => el('span', { class: 'lib-fx-pill', style: '--c:' + colorOfFx(fx), text: fx })),
            ...item.tags.slice(0, 5).map((t) => el('span', { class: 'lib-pill', text: '#' + t })))
          : null));
    });
    browserListHost.replaceChildren(el('div', { class: 'lib-list', dataset: { fk: 'lib-list' } }, ...rows));
  }

  function renderBackupInspector() {
    if (!inspectorHost) return;
    if (uiState.backupDetailLoading) {
      inspectorHost.replaceChildren(el('div', { class: 'lib-insp-empty' }, el('p', { text: 'Loading backup…' })));
      return;
    }
    if (uiState.backupDetailError) {
      inspectorHost.replaceChildren(el('div', { class: 'lib-insp-empty err' }, el('p', { text: uiState.backupDetailError })));
      return;
    }
    const detail = uiState.selectedBackupDetail;
    if (!detail || !detail.backup) {
      inspectorHost.replaceChildren(
        el('div', { class: 'lib-insp-empty', dataset: { fk: 'lib-insp-empty' } },
          el('h3', { text: 'Select a pedal backup' }),
          el('p', { text: 'Inspect backed-up presets, extract any preset to your library, or export backup JSON.' })));
      return;
    }

    const bk = detail.backup;
    const m = detail.manifest;
    const manifestBlocked = Boolean(detail.manifestInvalid || !m || !detail.digestVerified);
    const usedSlots = (bk.presets || []).filter((p) => p && p.preset);
    const fsMap = bk.pedal && bk.pedal.footswitches ? bk.pedal.footswitches : {};

    const bridge = libBridge();
    inspectorHost.replaceChildren(
      el('div', { class: 'lib-insp-body', dataset: { fk: 'lib-backup-inspector' } },
        el('div', { class: 'lib-insp-head' },
          el('h2', { text: 'Backup ' + detail.backupId }),
          el('span', { class: 'lib-badge ' + (manifestBlocked ? 'warn' : (bk.complete ? 'ok' : 'warn')), text: manifestBlocked ? 'Unverified' : (bk.complete ? 'Complete' : 'Partial') })),
        manifestBlocked
          ? el('div', { class: 'lib-insp-warn', dataset: { fk: 'lib-backup-manifest-warn' } },
            el('strong', { text: 'Manifest invalid or missing: ' }),
            (detail.manifestError || 'Backup integrity could not be verified.') + ' Extraction and export are blocked.')
          : null,
        el('div', { class: 'lib-kv-list' },
          el('div', { class: 'lib-kv' }, el('span', { class: 'k', text: 'Exported' }), el('span', { class: 'v', text: formatDateTime(bk.origin && bk.origin.exportedAt) })),
          el('div', { class: 'lib-kv' }, el('span', { class: 'k', text: 'Firmware' }), el('span', { class: 'v', text: (bk.origin && bk.origin.firmware) || '—' })),
          el('div', { class: 'lib-kv' }, el('span', { class: 'k', text: 'Presets' }), el('span', { class: 'v', text: usedSlots.length + ' used / ' + (64 - usedSlots.length) + ' empty' })),
          el('div', { class: 'lib-kv' }, el('span', { class: 'k', text: 'Footswitches' }), el('span', { class: 'v', text: ['IA', 'IB', 'IIA', 'IIB'].map((k) => k + ':' + (fsMap[k] || '—')).join('  ') }))),
        el('div', { class: 'lib-insp-actions' },
          el('button', {
            type: 'button',
            class: 'btn primary small',
            disabled: manifestBlocked,
            title: manifestBlocked ? 'Blocked because the backup manifest or SHA-256 digest is missing or invalid' : 'Restore full or selected presets from this backup (muted)',
            dataset: { fk: 'lib-backup-restore' },
            onclick: () => {
              if (manifestBlocked || !U.doRestoreFromBackup) return;
              void U.doRestoreFromBackup(detail.backupId);
            },
          }, 'Restore…'),
          usedSlots.length
            ? el('button', {
              type: 'button',
              class: 'btn small',
              disabled: manifestBlocked,
              title: manifestBlocked ? 'Blocked because the backup manifest is missing or invalid' : 'Extract all used presets into the local library',
              dataset: { fk: 'lib-backup-extract-all' },
              onclick: async () => {
                if (manifestBlocked || !bridge || !bridge.extractBackupAll) return;
                const folderName = 'Backup ' + detail.backupId.slice(0, 10);
                const r = await bridge.extractBackupAll({ backupId: detail.backupId, folder: folderName });
                if (!r || !r.ok) { U.toast((r && r.error) || 'Could not extract presets.'); return; }
                await refreshAll({ keepSelection: true });
                U.toast('Extracted ' + r.extractedCount + ' presets to folder “' + folderName + '”.');
              },
            }, 'Extract All (' + usedSlots.length + ')')
            : null,
          el('button', {
            type: 'button',
            class: 'btn small',
            disabled: manifestBlocked,
            title: manifestBlocked ? 'Blocked because the backup manifest is missing or invalid' : 'Export backup JSON',
            dataset: { fk: 'lib-backup-export' },
            onclick: async () => {
              if (manifestBlocked || !bridge || !bridge.exportBackup) return;
              const r = await bridge.exportBackup({ backupId: detail.backupId });
              if (!r || r.canceled) return;
              if (!r.ok) U.toast(r.error || 'Could not export backup.');
              else U.toast('Exported backup to ' + r.name + '.');
            },
          }, 'Export JSON…')),
        el('h3', { class: 'lib-sec-title', text: 'Presets in Backup' }),
        el('div', { class: 'lib-backup-presets' },
          ...usedSlots.map((slot) => el('div', { class: 'lib-bk-preset-row' },
            el('span', { class: 'n', text: '#' + slot.number }),
            el('span', { class: 't', text: slot.preset.name }),
            el('button', {
              type: 'button',
              class: 'btn ghost small',
              disabled: manifestBlocked,
              dataset: { fk: 'lib-backup-extract-one', slot: String(slot.number) },
              onclick: async () => {
                if (manifestBlocked || !bridge || !bridge.extractBackupPreset) return;
                const r = await bridge.extractBackupPreset({ backupId: detail.backupId, presetNumber: slot.number });
                if (!r || !r.ok) { U.toast((r && r.error) || 'Could not extract preset.'); return; }
                await refreshAll({ keepSelection: true });
                U.toast('Extracted “' + r.name + '” to Local Library.');
              },
            }, 'Extract'))))));
    void m;
  }

  function renderInspectorPane() {
    if (!inspectorHost) return;
    if (uiState.quickView === 'backups') {
      sendBtnRef = null;
      renderBackupInspector();
      return;
    }
    if (uiState.detailLoading) {
      sendBtnRef = null;
      inspectorHost.replaceChildren(el('div', { class: 'lib-insp-empty' }, el('p', { text: 'Loading preset…' })));
      return;
    }
    if (uiState.detailError) {
      sendBtnRef = null;
      inspectorHost.replaceChildren(el('div', { class: 'lib-insp-empty err' }, el('p', { text: uiState.detailError })));
      return;
    }
    const detail = uiState.selectedPresetDetail;
    if (!detail || !detail.preset || !detail.preset.preset) {
      sendBtnRef = null;
      inspectorHost.replaceChildren(
        el('div', { class: 'lib-insp-empty', dataset: { fk: 'lib-insp-empty' } },
          el('h3', { text: 'Offline Preset Preview' }),
          el('p', { text: 'Select any preset to inspect its full signal chain, exact block parameters, tags, and notes — completely offline.' })));
      return;
    }

    const doc = detail.preset;
    const preset = doc.preset;
    const chain = C.buildOfflineChain(doc, uiState.effectsTable);
    const blockInfo = C.inspectOfflineBlock(doc, uiState.selectedBlock, uiState.effectsTable);
    const expCounts = C.countExpression(preset);
    const cloudUuid = C.normalizedCloudUuid(preset.capture && preset.capture.cloudId);
    const canSend = U.canSendToPedal();
    const incompleteList = Array.isArray(preset.incomplete) ? preset.incomplete : [];
    const warningsList = Array.isArray(detail.warnings) ? detail.warnings : [];

    // Actions bar
    sendBtnRef = el('button', {
      type: 'button',
      class: 'btn primary',
      disabled: !canSend.ok,
      title: canSend.ok ? 'Send to connected pedal as unsaved live edits' : canSend.reason,
      dataset: { fk: 'lib-send-btn' },
      onclick: () => void handleSendToPedal(detail.id),
    }, 'Send to Pedal');

    const actionsBar = el('div', { class: 'lib-insp-actions' },
      sendBtnRef,
      el('button', {
        type: 'button',
        class: 'btn',
        dataset: { fk: 'lib-export-btn' },
        onclick: () => void handleExportPreset(detail),
      }, 'Export JSON…'),
      cloudUuid && U.hasCloudCaptureOpener()
        ? el('button', {
          type: 'button',
          class: 'btn ghost small',
          dataset: { fk: 'lib-open-cloud-btn' },
          onclick: () => { Promise.resolve(U.openCloudCapture(cloudUuid)).catch(() => {}); },
        }, 'Open Capture on Cortex Cloud')
        : null,
      el('button', {
        type: 'button',
        class: 'btn ghost small',
        dataset: { fk: 'lib-dup-btn' },
        onclick: () => void handleDuplicatePreset(detail.id),
      }, 'Duplicate'),
      el('button', {
        type: 'button',
        class: 'btn ghost small danger',
        dataset: { fk: 'lib-del-btn' },
        onclick: () => void handleDeletePreset(detail),
      }, 'Delete'));

    // Read-only signal chain strip
    const chainStrip = el('div', { class: 'lib-chain', role: 'toolbar', 'aria-label': 'Offline signal chain', dataset: { fk: 'lib-chain' } },
      ...chain.map((b) => el('button', {
        type: 'button',
        class: 'lib-chain-node' + (uiState.selectedBlock === b.key ? ' selected' : '') + (!b.on ? ' off' : '') + (b.empty ? ' empty' : ''),
        style: '--c:' + b.color,
        dataset: { fk: 'lib-chain-block-' + b.key },
        onclick: () => { uiState.selectedBlock = b.key; renderInspectorPane(); },
      },
      el('span', { class: 'led-dot' + (b.on ? ' on' : '') }),
      el('span', { class: 'stage', text: b.label }),
      el('span', { class: 'model', text: b.title }),
      b.sub ? el('span', { class: 'sub', text: b.sub }) : null)));

    // Selected block parameter table
    const blockCard = el('div', { class: 'lib-block-card', style: '--c:' + blockInfo.color, dataset: { fk: 'lib-block-details' } },
      el('div', { class: 'lib-block-head' },
        el('span', { class: 'lib-block-stage', text: blockInfo.label }),
        el('strong', { text: blockInfo.title })),
      el('div', { class: 'lib-kv-list' },
        ...blockInfo.rows.map((r) => el('div', { class: 'lib-kv' },
          el('span', { class: 'k', text: r.label }),
          el('span', { class: 'v' + (r.mono ? ' mono' : '') },
            el('span', { text: r.value }),
            r.raw !== null ? el('span', { class: 'lib-raw', text: 'raw ' + r.raw }) : null)))),
      ...(blockInfo.notes || []).map((n) => el('p', { class: 'lib-block-note', text: n })));

    // Preset overview strip (Tempo, Expression, Format, Meta)
    const overview = el('div', { class: 'lib-overview' },
      el('span', { class: 'lib-pill', text: (preset.tempo ? preset.tempo.value + ' BPM' : 'No tempo') }),
      el('span', { class: 'lib-pill', text: 'Expression: ' + expCounts.total + (expCounts.total ? ' (' + expCounts.sweeps + 's/' + expCounts.switches + 'sw)' : '') }),
      el('span', { class: 'lib-pill subtle', text: 'v' + (doc.formatVersion || '1.0-draft.1') }),
      detail.has_local_ir ? el('span', { class: 'lib-badge ir', text: 'Local IR WAV' }) : null,
      ...incompleteList.map((inc) => el('span', { class: 'lib-badge warn', title: 'Not exposed over BLE on current firmware', text: 'Incomplete: ' + inc })));

    const metaInfo = (doc.meta && (doc.meta.author || doc.meta.description))
      ? el('div', { class: 'lib-origin-meta' },
        doc.meta.author ? el('div', { class: 'lib-meta-author', text: 'By ' + doc.meta.author }) : null,
        doc.meta.description ? el('p', { class: 'lib-meta-desc', text: doc.meta.description }) : null)
      : null;

    const warnBox = warningsList.length
      ? el('div', { class: 'lib-insp-warn', dataset: { fk: 'lib-insp-warnings' } },
        el('strong', { text: 'Validation warnings:' }),
        el('ul', {}, ...warningsList.map((w) => el('li', { text: (w.path ? w.path + ': ' : '') + w.message }))))
      : null;

    // Local-only metadata editor (stored ONLY in index.json — never mutates original .nano-preset.json!)
    const allTagSuggestions = C.extractTagCounts(uiState.presets).map((t) => t.tag);
    const datalistId = 'libTagSuggestions';
    const tagInput = el('input', {
      type: 'text',
      class: 'search lib-tag-input',
      list: datalistId,
      placeholder: 'Add tag and press Enter…',
      maxlength: '40',
      dataset: { fk: 'lib-meta-tag-input' },
      onkeydown: (e) => {
        if (e.key === 'Enter' || e.key === ',') {
          e.preventDefault();
          const clean = tagInput.value.replace(/,/g, '').trim();
          if (!clean) return;
          tagInput.value = '';
          void queueMetaUpdate(detail.id, (latest) => {
            const cur = (latest && Array.isArray(latest.tags)) ? latest.tags : [];
            if (cur.some((x) => x.toLowerCase() === clean.toLowerCase())) return null;
            return { tags: [...cur, clean] };
          });
        }
      },
    });

    const folderSelect = el('select', {
      class: 'select lib-meta-select',
      'aria-label': 'Folder',
      dataset: { fk: 'lib-meta-folder' },
      onchange: (e) => {
        const val = e.target.value;
        void queueMetaUpdate(detail.id, () => ({ folder: val || null }));
      },
    },
    el('option', { value: '', selected: !detail.folder, text: 'None (All Presets)' }),
    ...uiState.folders.map((f) => el('option', {
      value: f,
      selected: Boolean(detail.folder && detail.folder.toLowerCase() === f.toLowerCase()),
      text: f,
    })));

    const notesArea = el('textarea', {
      class: 'lib-notes',
      rows: '3',
      maxlength: '2000',
      placeholder: 'Local notes (pickup position, song, amp tips…)',
      dataset: { fk: 'lib-meta-notes' },
      onblur: () => {
        if (notesArea.value !== (detail.notes || '')) {
          const nextNotes = notesArea.value;
          void queueMetaUpdate(detail.id, () => ({ notes: nextNotes }));
        }
      },
    });
    notesArea.value = detail.notes || '';

    const localMetaSection = el('div', { class: 'lib-meta-section', dataset: { fk: 'lib-meta-section' } },
      el('div', { class: 'lib-meta-head' },
        el('h3', { class: 'lib-sec-title', text: 'Local Metadata' }),
        uiState.metaSaveStatus ? el('span', { class: 'lib-meta-saved', text: uiState.metaSaveStatus }) : null),
      el('p', { class: 'lib-meta-hint', text: 'Stored only in index.json — never modifies the original .nano-preset.json file.' }),
      el('div', { class: 'lib-meta-row' },
        el('span', { class: 'k', text: 'Favorite' }),
        el('button', {
          type: 'button',
          class: 'btn small' + (detail.favorite ? ' on' : ''),
          'aria-pressed': String(Boolean(detail.favorite)),
          dataset: { fk: 'lib-meta-fav' },
          onclick: () => void queueMetaUpdate(detail.id, (latest) => ({ favorite: !(latest ? latest.favorite : detail.favorite) })),
        }, detail.favorite ? '★ Favorited' : '☆ Add to Favorites')),
      el('div', { class: 'lib-meta-row' },
        el('span', { class: 'k', text: 'Folder' }),
        folderSelect),
      el('div', { class: 'lib-meta-row col' },
        el('span', { class: 'k', text: 'Tags' }),
        el('div', { class: 'lib-meta-tags', dataset: { fk: 'lib-meta-tags' } },
          ...(detail.tags || []).map((t) => el('span', { class: 'lib-tag-edit-chip' },
            el('span', { text: t }),
            el('button', {
              type: 'button',
              'aria-label': 'Remove tag ' + t,
              onclick: () => {
                void queueMetaUpdate(detail.id, (latest) => {
                  const cur = (latest && Array.isArray(latest.tags)) ? latest.tags : [];
                  return { tags: cur.filter((x) => x !== t) };
                });
              },
            }, '×')))),
        tagInput,
        el('datalist', { id: datalistId }, ...allTagSuggestions.map((t) => el('option', { value: t })))),
      el('div', { class: 'lib-meta-row col' },
        el('span', { class: 'k', text: 'Notes' }),
        notesArea));

    inspectorHost.replaceChildren(
      el('div', { class: 'lib-insp-body', dataset: { fk: 'lib-preset-inspector' } },
        el('div', { class: 'lib-insp-head' },
          el('h2', { text: detail.name, dataset: { fk: 'lib-insp-name' } }),
          el('button', {
            type: 'button',
            class: 'lib-star' + (detail.favorite ? ' on' : ''),
            'aria-label': detail.favorite ? 'Unfavorite' : 'Favorite',
            'aria-pressed': String(Boolean(detail.favorite)),
            dataset: { fk: 'lib-insp-fav' },
            onclick: () => void queueMetaUpdate(detail.id, (latest) => ({ favorite: !(latest ? latest.favorite : detail.favorite) })),
          }, detail.favorite ? '★' : '☆')),
        overview,
        metaInfo,
        warnBox,
        actionsBar,
        el('h3', { class: 'lib-sec-title', text: 'Signal Chain (Offline Preview)' }),
        chainStrip,
        blockCard,
        localMetaSection,
        el('div', { class: 'lib-insp-foot' },
          el('span', { text: 'Added ' + formatDateShort(detail.added_at) + (detail.updated_at ? ' · Updated ' + formatDateShort(detail.updated_at) : '') }))));
  }

  function renderLibrary() {
    ensureShell();
    renderSidebarPane();
    renderBrowserPane();
    renderInspectorPane();
  }

  // Keep ALL Send to Pedal (inspector + grid cards) & Back Up Pedal buttons live-synced with connection/settled state!
  function syncPedalActionButtons() {
    if (U.getViewTab() !== 'library') return;
    const ready = U.canSendToPedal();
    for (const btn of rootEl.querySelectorAll('[data-fk="lib-send-btn"], [data-fk="lib-card-send-btn"]')) {
      btn.disabled = !ready.ok;
      btn.title = ready.ok ? 'Send to connected pedal as unsaved live edits' : ready.reason;
    }
    if (backupStartBtnRef && backupStartBtnRef.isConnected) {
      backupStartBtnRef.disabled = !ready.ok;
      backupStartBtnRef.title = ready.ok ? 'Back up all 64 presets from the connected pedal' : ready.reason;
    }
  }

  U.onRender(syncPedalActionButtons);

  window.addEventListener('nano-view-tab', (e) => {
    if (e && e.detail && e.detail.tab === 'library') {
      void refreshAll({ keepSelection: true });
    }
  });
  // A backup that ends while the Library is open (opening it reads the list anyway).
  window.addEventListener('nano-backup-ended', () => {
    if (U.getViewTab() === 'library') void refreshAll({ keepSelection: true });
  });

  // Settings → General → Local Library Folder
  U.addGeneralRows(() => {
    const bridge = libBridge();
    if (!bridge || !bridge.info) return [];
    const pathEl = el('span', { class: 'dev-val mono', dataset: { fk: 'lib-settings-dir' }, text: '…' });
    const resetBtn = el('button', {
      type: 'button',
      class: 'btn ghost small',
      dataset: { fk: 'lib-settings-reset' },
      hidden: true,
      onclick: async () => {
        if (!bridge.resetFolder) return;
        const r = await bridge.resetFolder();
        if (r && r.ok) {
          applyInfo(r);
          void refreshAll({ keepSelection: false });
          U.toast('Reset Local Library folder to default.');
        }
      },
    }, 'Reset');
    const applyInfo = (info) => {
      if (!info || !info.ok) return;
      pathEl.textContent = info.dir || '';
      pathEl.title = info.dir || '';
      resetBtn.hidden = !info.isCustom;
    };
    bridge.info().then(applyInfo).catch(() => {});

    const chooseBtn = el('button', {
      type: 'button',
      class: 'btn small',
      dataset: { fk: 'lib-settings-choose' },
      onclick: async () => {
        if (!bridge.chooseFolder) return;
        const r = await bridge.chooseFolder();
        if (r && r.ok) {
          applyInfo(r);
          void refreshAll({ keepSelection: false });
          U.toast('Updated Local Library folder.');
        } else if (r && !r.canceled && r.error) {
          U.toast(r.error);
        }
      },
    }, 'Choose…');

    const openBtn = el('button', {
      type: 'button',
      class: 'btn ghost small',
      dataset: { fk: 'lib-settings-open' },
      onclick: async () => {
        if (!bridge.reveal) return;
        const r = await bridge.reveal();
        if (r && !r.ok && r.error) U.toast(r.error);
      },
    }, 'Open Folder');

    return [
      U.setRow('Local Library', el('div', { class: 'set-ctl' }, pathEl, chooseBtn, openBtn, resetBtn)),
      U.setNote('Shared offline preset library and pedal backups folder (compatible with the native Mac edition).', 'lib-settings-note'),
    ];
  });

  window.__libraryUI = {
    open: () => U.setViewTab('library'),
    close: () => U.setViewTab('editor'),
    refresh: (opts) => refreshAll(opts),
    handleDroppedPayloads,
    collectDroppedPayloads,
    handleSendToPedal,
    queueMetaUpdate,
    state: uiState,
  };
})();
