// Bridge between the shell and the pro editor page. The editor receives capture bundles and can reach a few
// settings in the main process here; it never gets access to Node or the Cloud session.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('nanoCloud', {
  onCapture: (fn) => ipcRenderer.on('capture-bundle', (_e, bundle) => fn(bundle)),
  onPreview: (fn) => ipcRenderer.on('preview-bundle', (_e, bundle) => fn(bundle)),
  onImpulseResponse: (fn) => ipcRenderer.on('cloud-ir-bundle', (_e, bundle) => fn(bundle)),
  completeImpulseResponse: (transferId, result) => ipcRenderer.send('cloud-ir-transfer-complete', String(transferId || ''), result || {}),
  impulseResponseStatus: (transferId, phase) => ipcRenderer.send('cloud-ir-transfer-status', String(transferId || ''), String(phase || '')),
});

contextBridge.exposeInMainWorld('nanoShell', {
  platform: process.platform,   // shortcut labels: ⌘ on macOS, Ctrl on Windows and Linux
  getSettings: () => ipcRenderer.invoke('settings-get'),
  setAccent: (hex, followDock) => ipcRenderer.invoke('set-accent', String(hex), typeof followDock === 'boolean' ? followDock : undefined),
  forgetPedal: () => ipcRenderer.invoke('forget-pedal'),
  setDevTools: (on) => ipcRenderer.invoke('set-dev-tools', !!on),
  revealRecordings: () => ipcRenderer.invoke('reveal-recordings'),
  saveRecording: (name, json) => ipcRenderer.invoke('save-recording', String(name), String(json)),
  autoConnect: () => ipcRenderer.invoke('auto-connect'),
  previewState: (state) => ipcRenderer.send('preview-state', state),
  // Whether anything is auditioned on the pedal (a Live Preview or a library IR): the shell then holds a quit until
  // the page has stopped it (src/quit-guard.js).
  auditionState: (active) => ipcRenderer.send('audition-state', !!active),
  // Capture Info → "Open in Cortex Cloud": the shell loads that capture's page in the Cloud tab. Only a Cloud product
  // ID (a UUID) is accepted.
  openCloudCapture: (id) => ipcRenderer.invoke('open-cloud-capture', String(id)),
  cabIRState: (state) => ipcRenderer.send('cab-ir-state', state),
  openExternal: (url) => ipcRenderer.invoke('open-external', String(url)),
  showTab: (tab) => ipcRenderer.send('show-tab', String(tab || 'editor')),
  onViewTab: (fn) => ipcRenderer.on('view-tab', (_e, tab) => fn(String(tab || 'editor'))),
  onOpenSettings: (fn) => ipcRenderer.on('open-settings', () => fn()),
  // Bluetooth picker (src/bt-picker.js): announce a requestDevice() (sync, returns the scan mode 'nano' or 'all'),
  // answer the chooser, and say how connecting went ('ok' remembers the device).
  bluetoothRequest: (opts) => ipcRenderer.sendSync('bt-request', {
    want: opts && (opts.want === 'all' || opts.want === 'nano') ? opts.want : null,
    auto: !!(opts && opts.auto), choose: !!(opts && opts.choose), notice: opts && opts.notice === 'not-nano' ? 'not-nano' : '',
  }),
  bluetoothChoose: (choice) => ipcRenderer.invoke('bt-choose', String(choice)),
  bluetoothResult: (kind) => ipcRenderer.invoke('bt-result', String(kind)),
  onBluetoothChooser: (fn) => ipcRenderer.on('bt-chooser', (_e, view) => fn(view)),
  // Updates (src/updates.js): events for the modal, its answers, and Settings → Check for updates automatically.
  onUpdate: (fn) => ipcRenderer.on('update-event', (_e, ev) => fn(ev)),
  updateAction: (what, version) => ipcRenderer.invoke('update-action', String(what), String(version || '')),
  setAutoUpdate: (on) => ipcRenderer.invoke('set-auto-update', !!on),
  // Custom metronome samples (src/metro-samples.js): op is pick | save | load | reset | discard, role accent | main | sub.
  // The shell shows the file dialog and answers with that role's bytes; the page never passes a path.
  metroSample: (op, role) => ipcRenderer.invoke('metro-sample', String(op), String(role)),
  // Single-preset JSON export/import (src/preset-files.js): op is format | export | open. The shell owns the native
  // file dialogs and disk I/O; the page never names a path.
  presetFile: (op, arg) => ipcRenderer.invoke('preset-file', String(op), arg && typeof arg === 'object' ? arg : {}),
  onPresetAction: (fn) => ipcRenderer.on('preset-action', (_e, action) => fn(String(action || ''))),
});

// <nanoAgent> AI assistants (src/mcp-shell.js, mcp/PROTOCOL.md). The UX test loads exactly this block as its preload.
// Calls arrive as data and are answered as data; the page never names a path or a URL here.
contextBridge.exposeInMainWorld('nanoAgent', {
  contract: () => ipcRenderer.invoke('agent-contract'),
  status: () => ipcRenderer.invoke('agent-status'),
  setEnabled: (on) => ipcRenderer.invoke('agent-set', !!on),
  onStatus: (fn) => ipcRenderer.on('agent-status', (_e, status) => fn(status)),
  onConnected: (fn) => ipcRenderer.on('agent-connected', (_e, label) => fn(String(label || ''))),
  onArrived: (fn) => ipcRenderer.on('agent-arrived', (_e, n) => fn(Number(n))),
  onCall: (fn) => ipcRenderer.on('agent-call', (_e, call) => fn(call)),
  reply: (id, answer) => ipcRenderer.send('agent-reply', Number(id), answer),
  onCancel: (fn) => ipcRenderer.on('agent-cancel', (_e, id) => fn(Number(id))),
  front: () => ipcRenderer.send('agent-front'),
  cloud: (op, args) => ipcRenderer.invoke('agent-cloud', String(op), args && typeof args === 'object' ? args : {}),
  addToClaudeDesktop: () => ipcRenderer.invoke('agent-desktop'),
  addToChatGPT: () => ipcRenderer.invoke('agent-chatgpt'),
});
// </nanoAgent>

// <nanoLibrary> Shared local preset library (src/preset-library.js). The shell owns the managed folder and disk I/O;
// the page never passes a filesystem path, only opaque preset IDs and structured JSON data.
contextBridge.exposeInMainWorld('nanoLibrary', {
  format: () => ipcRenderer.invoke('preset-library', 'format', {}),
  list: (args) => ipcRenderer.invoke('preset-library', 'list', args && typeof args === 'object' ? args : {}),
  browse: () => ipcRenderer.invoke('preset-library', 'browse', {}),
  get: (args) => ipcRenderer.invoke('preset-library', 'get', args && typeof args === 'object' ? args : {}),
  search: (args) => ipcRenderer.invoke('preset-library', 'search', args && typeof args === 'object' ? args : {}),
  save: (args) => ipcRenderer.invoke('preset-library', 'save', args && typeof args === 'object' ? args : {}),
  updateMeta: (args) => ipcRenderer.invoke('preset-library', 'update-meta', args && typeof args === 'object' ? args : {}),
  folderCreate: (args) => ipcRenderer.invoke('preset-library', 'folder-create', args && typeof args === 'object' ? args : {}),
  folderRename: (args) => ipcRenderer.invoke('preset-library', 'folder-rename', args && typeof args === 'object' ? args : {}),
  folderDelete: (args) => ipcRenderer.invoke('preset-library', 'folder-delete', args && typeof args === 'object' ? args : {}),
  duplicate: (args) => ipcRenderer.invoke('preset-library', 'duplicate', args && typeof args === 'object' ? args : {}),
  delete: (args) => ipcRenderer.invoke('preset-library', 'delete', args && typeof args === 'object' ? args : {}),
  importPayloads: (args) => ipcRenderer.invoke('preset-library', 'import-payloads', args && typeof args === 'object' ? args : {}),
  importBackup: (args) => ipcRenderer.invoke('preset-library', 'import-backup', args && typeof args === 'object' ? args : {}),
  extractBackupPreset: (args) => ipcRenderer.invoke('preset-library', 'extract-backup-preset', args && typeof args === 'object' ? args : {}),
  extractBackupAll: (args) => ipcRenderer.invoke('preset-library', 'extract-backup-all', args && typeof args === 'object' ? args : {}),
  exportPreset: (args) => ipcRenderer.invoke('preset-library', 'export-preset', args && typeof args === 'object' ? args : {}),
  exportBackup: (args) => ipcRenderer.invoke('preset-library', 'export-backup', args && typeof args === 'object' ? args : {}),
  importDialog: () => ipcRenderer.invoke('preset-library', 'import-dialog', {}),
  reveal: () => ipcRenderer.invoke('preset-library', 'reveal', {}),
  chooseFolder: () => ipcRenderer.invoke('preset-library', 'choose-folder', {}),
  resetFolder: () => ipcRenderer.invoke('preset-library', 'reset-folder', {}),
  info: () => ipcRenderer.invoke('preset-library', 'info', {}),
  backupCreate: (args) => ipcRenderer.invoke('preset-library', 'backup-create', args && typeof args === 'object' ? args : {}),
  backupSave: (args) => ipcRenderer.invoke('preset-library', 'backup-save', args && typeof args === 'object' ? args : {}),
  backupList: () => ipcRenderer.invoke('preset-library', 'backup-list', {}),
  backupGet: (args) => ipcRenderer.invoke('preset-library', 'backup-get', args && typeof args === 'object' ? args : {}),
  backupInterrupted: () => ipcRenderer.invoke('preset-library', 'backup-interrupted', {}),
  backupClearInterrupted: (args) => ipcRenderer.invoke('preset-library', 'backup-clear-interrupted', args && typeof args === 'object' ? args : {}),
  restoreJournalGet: (args) => ipcRenderer.invoke('preset-library', 'restore-journal-get', args && typeof args === 'object' ? args : {}),
  restoreJournalWrite: (args) => ipcRenderer.invoke('preset-library', 'restore-journal-write', args && typeof args === 'object' ? args : {}),
  restoreJournalClear: (args) => ipcRenderer.invoke('preset-library', 'restore-journal-clear', args && typeof args === 'object' ? args : {}),
  restoreJournalVerify: (args) => ipcRenderer.invoke('preset-library', 'restore-journal-verify', args && typeof args === 'object' ? args : {}),
  irFindLocal: (args) => ipcRenderer.invoke('preset-library', 'ir-find-local', args && typeof args === 'object' ? args : {}),
  irReadVerified: (args) => ipcRenderer.invoke('preset-library', 'ir-read-verified', args && typeof args === 'object' ? args : {}),
  exportRestoreReport: (args) => ipcRenderer.invoke('preset-library', 'export-restore-report', args && typeof args === 'object' ? args : {}),
});
// </nanoLibrary>
